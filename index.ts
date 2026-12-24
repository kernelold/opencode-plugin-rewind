import { Plugin } from "@opencode/plugin"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DEFAULT_DB_PATH, RewindDatabase, expandPath, writeConfigPointer } from "./db.ts"
import { RewindRpc } from "./rpc.ts"

const TRACKED_SESSION_EVENTS = [
  "session.created",
  "session.renamed",
  "session.archived",
  "session.unarchived",
  "session.deleted",
  "session.forked",
  "session.moved",
  "session.agent.selected",
  "session.model.selected",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.compaction.ended",
  "session.usage.updated",
] as const

export default Plugin.define({
  id: "rewind",
  async setup(ctx) {
    const storedPath = await ctx.storage.get("dbPath")
    const optionPath = typeof ctx.options?.dbPath === "string" && ctx.options.dbPath.trim() ? ctx.options.dbPath : null
    const initialPath =
      typeof storedPath === "string" && storedPath.trim()
        ? storedPath
        : storedPath &&
            typeof storedPath === "object" &&
            "path" in storedPath &&
            typeof storedPath.path === "string" &&
            storedPath.path.trim()
          ? storedPath.path
          : optionPath ?? DEFAULT_DB_PATH

    let db = new RewindDatabase(initialPath)
    writeConfigPointer(db.dbPath)

    const syncTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const inFlightSync = new Map<string, Promise<number>>()

    async function syncSession(sessionID: string): Promise<number> {
      if (!sessionID) return 0
      const existing = inFlightSync.get(sessionID)
      if (existing) return existing

      const task = (async () => {
        try {
          const [info, messages] = await Promise.all([
            ctx.session.get({ sessionID }),
            ctx.session.context({ sessionID }),
          ])
          const count = db.syncSession(
            info as unknown as Record<string, unknown>,
            (messages ?? []) as unknown as Record<string, unknown>[],
          )
          await rpcRegistration.events.emit("synced", { sessionID, messageCount: count }).catch(() => {})
          return count
        } catch {
          return 0
        } finally {
          inFlightSync.delete(sessionID)
        }
      })()

      inFlightSync.set(sessionID, task)
      return task
    }

    function scheduleSync(sessionID: string, delayMs = 350): void {
      if (!sessionID) return
      const prev = syncTimers.get(sessionID)
      if (prev) clearTimeout(prev)
      const timer = setTimeout(() => {
        syncTimers.delete(sessionID)
        void syncSession(sessionID)
      }, delayMs)
      syncTimers.set(sessionID, timer)
    }

    async function syncAllInLocation(limitTotal = 200): Promise<{ syncedSessions: number; syncedMessages: number }> {
      let syncedSessions = 0
      let syncedMessages = 0
      let cursor: string | undefined

      try {
        while (syncedSessions < limitTotal) {
          const sessionApi = ctx.session as unknown as {
            list?: (input?: {
              directory?: string
              cursor?: string
              limit?: number
            }) => Promise<{ data?: Array<{ id: string }>; cursor?: { next?: string } }>
          }
          if (typeof sessionApi.list !== "function") break
          const page = await sessionApi.list({
            directory: ctx.location.directory,
            ...(cursor ? { cursor } : {}),
            limit: 50,
          })
          const items = page?.data ?? []
          for (const item of items) {
            if (!item?.id) continue
            const msgCount = await syncSession(item.id)
            syncedSessions++
            syncedMessages += msgCount
            if (syncedSessions >= limitTotal) break
          }
          cursor = page?.cursor?.next
          if (!cursor || items.length === 0) break
        }
      } catch {
        // Non-fatal: individual live events still sync sessions
      }

      return { syncedSessions, syncedMessages }
    }

    async function restoreViaCliOrFallback(
      sessionID: string,
      opts: { asNew?: boolean; uptoSeq?: number; targetDirectory?: string },
    ): Promise<{ sessionID: string; method: string; messageCount: number }> {
      const prepared = db.prepareTransferPayload(sessionID, opts)
      if (!prepared) {
        throw new Error(`Session '${sessionID}' was not found in Rewind SQLite store.`)
      }

      const tmpDir = fs.existsSync("/tmp/opencode") ? "/tmp/opencode" : os.tmpdir()
      fs.mkdirSync(tmpDir, { recursive: true })
      const tmpFile = path.join(tmpDir, `rewind-import-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`)

      try {
        const importDir =
          prepared.directory && fs.existsSync(prepared.directory) ? prepared.directory : ctx.location.directory
        const transferInfo = importDir
          ? { ...prepared.transfer.info, location: { directory: importDir } }
          : prepared.transfer.info
        fs.writeFileSync(tmpFile, JSON.stringify({ info: transferInfo, messages: prepared.transfer.messages }), "utf8")
        const args = ["session", "import", tmpFile]
        if (importDir) {
          args.push("--directory", importDir)
        }
        const opencodeBin =
          Bun.which("opencode") ??
          (path.basename(process.execPath).startsWith("opencode") ? process.execPath : "opencode")
        const proc = Bun.spawn([opencodeBin, ...args], {
          stdout: "pipe",
          stderr: "pipe",
        })
        const exitCode = await proc.exited
        if (exitCode === 0) {
          return {
            sessionID: prepared.targetSessionID,
            method: "import",
            messageCount: prepared.messageCount,
          }
        }
      } catch {
        // Fall through to synthetic session creation
      } finally {
        try {
          fs.unlinkSync(tmpFile)
        } catch {
          // ignore
        }
      }

      // Fallback: create a fresh session in current location and seed it with the saved transcript
      const detail = db.getSessionDetail(sessionID)
      const created = await ctx.session.create({ title: prepared.title })
      const transcript = db.getMarkdownTranscript(sessionID, opts.uptoSeq) ?? ""
      const truncated = transcript.length > 60_000 ? `${transcript.slice(0, 60_000)}\n\n... (truncated; full transcript in Rewind DB)` : transcript
      await ctx.session.synthetic({
        sessionID: created.id,
        text: `[Rewind restored context from session ${sessionID}${detail?.session.deletedInOpenCode ? " (deleted in OpenCode)" : ""}]\n\n${truncated}`,
      })
      return {
        sessionID: created.id,
        method: "synthetic",
        messageCount: prepared.messageCount,
      }
    }

    const rpcRegistration = await ctx.rpc.register(RewindRpc, {
      status: async (_input, context) => {
        try {
          return db.getStatus()
        } catch (err) {
          return context.error("db_error", err instanceof Error ? err.message : String(err), {
            detail: err instanceof Error ? err.message : String(err),
          })
        }
      },

      setDbPath: async (input, context) => {
        try {
          const { dbPath: requestedPath, migrate } = input as { dbPath: string | null; migrate?: boolean }
          const nextPath = requestedPath && requestedPath.trim() ? expandPath(requestedPath) : DEFAULT_DB_PATH
          const result = db.switchPath(nextPath, migrate !== false)
          if (result.dbPath === DEFAULT_DB_PATH) {
            await ctx.storage.remove("dbPath")
          } else {
            await ctx.storage.set("dbPath", { path: result.dbPath })
          }
          await rpcRegistration.events.emit("configChanged", { dbPath: result.dbPath }).catch(() => {})
          const status = db.getStatus()
          return {
            dbPath: result.dbPath,
            migrated: result.migrated,
            sessions: status.sessions,
          }
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err)
          return context.error("db_error", detail, { detail })
        }
      },

      syncNow: async (input, context) => {
        try {
          const { sessionID } = (input ?? {}) as { sessionID?: string }
          if (sessionID) {
            const count = await syncSession(sessionID)
            return { syncedSessions: count > 0 || db.getSessionDetail(sessionID) ? 1 : 0, syncedMessages: count }
          }
          return await syncAllInLocation(200)
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err)
          return context.error("sync_error", detail, { detail })
        }
      },

      listSessions: async (input, context) => {
        try {
          const opts = (input ?? {}) as {
            query?: string
            directory?: string
            includeDeleted?: boolean
            limit?: number
            offset?: number
          }
          return db.listSessions(opts)
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err)
          return context.error("db_error", detail, { detail })
        }
      },

      getSession: async (input, context) => {
        const { sessionID } = input as { sessionID: string }
        const detail = db.getSessionDetail(sessionID)
        if (!detail) {
          return context.error("not_found", `Session '${sessionID}' not found in Rewind DB`, { sessionID })
        }
        return {
          session: detail.session,
          messages: detail.messages,
          snapshots: detail.snapshots,
        }
      },

      prepareRestore: async (input, context) => {
        const opts = input as { sessionID: string; asNew?: boolean; uptoSeq?: number; targetDirectory?: string }
        const prepared = db.prepareTransferPayload(opts.sessionID, opts)
        if (!prepared) {
          return context.error("not_found", `Session '${opts.sessionID}' not found in Rewind DB`, {
            sessionID: opts.sessionID,
          })
        }
        return {
          transferJson: JSON.stringify(prepared.transfer),
          targetSessionID: prepared.targetSessionID,
          title: prepared.title,
          directory: prepared.directory,
          messageCount: prepared.messageCount,
        }
      },

      restoreSession: async (input, context) => {
        const opts = input as { sessionID: string; asNew?: boolean; uptoSeq?: number; targetDirectory?: string }
        if (!db.getSessionDetail(opts.sessionID)) {
          return context.error("not_found", `Session '${opts.sessionID}' not found in Rewind DB`, {
            sessionID: opts.sessionID,
          })
        }
        try {
          return await restoreViaCliOrFallback(opts.sessionID, opts)
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err)
          return context.error("restore_failed", detail, { detail })
        }
      },

      exportSession: async (input, context) => {
        const { sessionID, format, outputPath } = input as {
          sessionID: string
          format: "json" | "markdown"
          outputPath?: string
        }
        const detail = db.getSessionDetail(sessionID)
        if (!detail) {
          return context.error("not_found", `Session '${sessionID}' not found in Rewind DB`, { sessionID })
        }
        try {
          const defaultDir = fs.existsSync("/tmp/opencode") ? "/tmp/opencode" : os.tmpdir()
          fs.mkdirSync(defaultDir, { recursive: true })
          const ext = format === "json" ? "json" : "md"
          const target = outputPath?.trim()
            ? expandPath(outputPath)
            : path.join(defaultDir, `rewind-${sessionID}.${ext}`)
          fs.mkdirSync(path.dirname(target), { recursive: true })

          let content = ""
          if (format === "json") {
            const prepared = db.prepareTransferPayload(sessionID, { asNew: false })
            content = JSON.stringify(
              {
                info: prepared?.transfer.info ?? JSON.parse(detail.infoJson),
                messages: prepared?.transfer.messages ?? [],
                contextSnapshots: detail.snapshots.map((s) => db.getSnapshotDetail(s.id)),
              },
              null,
              2,
            )
          } else {
            content = db.getMarkdownTranscript(sessionID) ?? ""
          }
          fs.writeFileSync(target, content, "utf8")
          return { path: target, bytes: Buffer.byteLength(content, "utf8") }
        } catch (err) {
          const detailMsg = err instanceof Error ? err.message : String(err)
          return context.error("export_failed", detailMsg, { detail: detailMsg })
        }
      },
    })

    // Capture exact assembled LLM context for every turn & compaction
    const contextHookReg = await ctx.session.hook("context", (event) => {
      try {
        db.recordContextSnapshot({
          sessionID: event.sessionID,
          hookKind: "context",
          agent: event.agent,
          modelProvider: event.model?.providerID,
          modelId: event.model?.id,
          modelVariant: event.model?.variant,
          system: event.system ?? [],
          tools: event.tools ?? {},
          messages: event.messages ?? [],
          options: event.options ?? {},
        })
      } catch {
        // Never disrupt live LLM requests
      }
    })

    const compactionHookReg = await ctx.session.hook("compaction", (event) => {
      try {
        db.recordContextSnapshot({
          sessionID: event.sessionID,
          hookKind: "compaction",
          agent: event.agent,
          modelProvider: event.model?.providerID,
          modelId: event.model?.id,
          modelVariant: event.model?.variant,
          system: event.system ?? [],
          tools: event.tools ?? {},
          messages: event.messages ?? [],
          options: event.options ?? {},
        })
      } catch {
        // Never disrupt compaction
      }
    })

    // Register AI-callable analysis & rewind tools
    const toolReg = await ctx.tool.transform((editor) => {
      editor.add({
        name: "rewind_search",
        description:
          "Full-text search across independently archived OpenCode sessions (including closed or deleted sessions), messages, tool calls, and captured LLM system/context prompts.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            query: { type: "string", description: "Keywords to search; omit to list the most recent archived sessions" },
            directory: { type: "string", description: "Optional project directory filter" },
            includeDeleted: {
              type: "boolean",
              description: "Include sessions deleted in OpenCode (default true)",
            },
            searchContext: {
              type: "boolean",
              description: "Search inside captured LLM context snapshots (system instructions + prompts) instead of message transcripts",
            },
            limit: { type: "number", description: "Max results (default 20)" },
          },
          additionalProperties: false,
        },
        execute: async (input) => {
          const opts = (input ?? {}) as {
            query?: string
            directory?: string
            includeDeleted?: boolean
            searchContext?: boolean
            limit?: number
          }
          const res = db.listSessions({
            query: opts.query,
            directory: opts.directory,
            includeDeleted: opts.includeDeleted ?? true,
            searchContext: opts.searchContext ?? false,
            limit: opts.limit ?? 20,
          })
          return { content: JSON.stringify(res, null, 2) }
        },
      })

      editor.add({
        name: "rewind_get_session",
        description:
          "Inspect an archived session from the independent Rewind SQLite3 database: metadata, ordered messages, tool calls, token/cost usage, and captured context snapshot IDs.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            sessionID: { type: "string", description: "The session ID (e.g., ses_...)" },
            maxMessages: { type: "number", description: "Optional cap on returned message previews (default 100)" },
            fromSeq: { type: "number", description: "Optional starting sequence number (0-based)" },
          },
          required: ["sessionID"],
          additionalProperties: false,
        },
        execute: async (input) => {
          const { sessionID, maxMessages = 100, fromSeq = 0 } = input as {
            sessionID: string
            maxMessages?: number
            fromSeq?: number
          }
          const detail = db.getSessionDetail(sessionID)
          if (!detail) {
            return { content: `Session '${sessionID}' not found in Rewind DB (${db.dbPath}).` }
          }
          const sliced = detail.messages.filter((m) => m.seq >= fromSeq).slice(0, maxMessages)
          return {
            content: JSON.stringify(
              {
                dbPath: db.dbPath,
                session: detail.session,
                totalMessages: detail.messages.length,
                returnedMessages: sliced,
                contextSnapshots: detail.snapshots,
              },
              null,
              2,
            ),
          }
        },
      })

      editor.add({
        name: "rewind_inspect_context",
        description:
          "Inspect a captured LLM context snapshot (system instructions, instruction sources, available tool names, model options, and messages) for a past session turn.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            snapshotID: { type: "number", description: "Snapshot ID from rewind_get_session" },
            includeToolSchemas: {
              type: "boolean",
              description: "Include full tool input JSON schemas (default false, returns tool names + descriptions)",
            },
            includeMessages: {
              type: "boolean",
              description: "Include raw messages array sent to the model (default false, returns summary)",
            },
          },
          required: ["snapshotID"],
          additionalProperties: false,
        },
        execute: async (input) => {
          const { snapshotID, includeToolSchemas = false, includeMessages = false } = input as {
            snapshotID: number
            includeToolSchemas?: boolean
            includeMessages?: boolean
          }
          const snap = db.getSnapshotDetail(snapshotID)
          if (!snap) {
            return { content: `Context snapshot #${snapshotID} not found.` }
          }
          const toolsFormatted = includeToolSchemas
            ? snap.tools
            : (snap.tools as Array<{ name?: string; description?: string }>).map((t) => ({
                name: t.name,
                description: (t.description ?? "").slice(0, 160),
              }))
          return {
            content: JSON.stringify(
              {
                id: snap.id,
                sessionID: snap.sessionID,
                capturedAt: new Date(snap.capturedAt).toISOString(),
                hookKind: snap.hookKind,
                agent: snap.agent,
                model: snap.model,
                systemChars: snap.systemChars,
                toolCount: snap.toolCount,
                messageCount: snap.messageCount,
                options: snap.options,
                system: snap.system,
                tools: toolsFormatted,
                ...(includeMessages ? { messages: snap.messages } : {}),
              },
              null,
              2,
            ),
          }
        },
      })

      editor.add({
        name: "rewind_stats",
        description:
          "Get aggregate analytics across archived sessions (cost, tokens, models, directories, top tools) or run a read-only SQLite SELECT query against the independent Rewind DB.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            directory: { type: "string", description: "Optional project directory filter for summary analytics" },
            sql: {
              type: "string",
              description:
                "Optional read-only SELECT/WITH/PRAGMA SQL query against tables: sessions, messages, context_snapshots, context_blobs, session_events, messages_fts, context_fts",
            },
          },
          additionalProperties: false,
        },
        execute: async (input) => {
          const { directory, sql } = (input ?? {}) as { directory?: string; sql?: string }
          if (sql && sql.trim()) {
            const rows = db.runReadOnlyQuery(sql)
            return { content: JSON.stringify({ dbPath: db.dbPath, rowCount: rows.length, rows }, null, 2) }
          }
          const status = db.getStatus()
          const analytics = db.getAnalytics(directory)
          return { content: JSON.stringify({ status, ...analytics }, null, 2) }
        },
      })

      editor.add({
        name: "rewind_restore",
        description:
          "Restore or rewind an archived/deleted session from the Rewind SQLite3 database back into OpenCode as a runnable session (optionally rewinding to a specific message seq).",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            sessionID: { type: "string", description: "Archived session ID to restore" },
            uptoSeq: {
              type: "number",
              description: "Optional 0-based message seq cutoff to rewind to an earlier point in the session",
            },
            targetDirectory: {
              type: "string",
              description: "Optional directory override for the restored session",
            },
          },
          required: ["sessionID"],
          additionalProperties: false,
        },
        execute: async (input) => {
          const { sessionID, uptoSeq, targetDirectory } = input as {
            sessionID: string
            uptoSeq?: number
            targetDirectory?: string
          }
          const result = await restoreViaCliOrFallback(sessionID, {
            asNew: true,
            uptoSeq,
            targetDirectory,
          })
          return { content: JSON.stringify(result, null, 2) }
        },
      })
    })

    // Background event stream listener
    const eventAbort = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [...TRACKED_SESSION_EVENTS],
          signal: eventAbort.signal,
        })) {
          try {
            const data = (event as { data?: { sessionID?: string } }).data
            const sessionID = typeof data?.sessionID === "string" ? data.sessionID : null
            const dir = (event as { location?: { directory?: string } }).location?.directory ?? ""
            db.recordEvent(sessionID, event.type, dir, data ?? {})

            if (!sessionID) continue

            if (event.type === "session.deleted") {
              const pending = syncTimers.get(sessionID)
              if (pending) {
                clearTimeout(pending)
                syncTimers.delete(sessionID)
              }
              db.markDeletedInOpenCode(sessionID)
              continue
            }

            if (
              event.type === "session.execution.succeeded" ||
              event.type === "session.execution.failed" ||
              event.type === "session.execution.interrupted" ||
              event.type === "session.compaction.ended" ||
              event.type === "session.renamed" ||
              event.type === "session.archived" ||
              event.type === "session.unarchived" ||
              event.type === "session.forked"
            ) {
              scheduleSync(sessionID, 250)
            } else if (
              event.type === "session.created" ||
              event.type === "session.usage.updated" ||
              event.type === "session.agent.selected" ||
              event.type === "session.model.selected" ||
              event.type === "session.moved"
            ) {
              scheduleSync(sessionID, 1200)
            }
          } catch {
            // Keep stream alive even if a single event fails
          }
        }
      } catch {
        // Expected on abort / plugin unload
      }
    })()

    // Non-blocking initial backfill for current location
    void syncAllInLocation(100)

    return async () => {
      eventAbort.abort()
      for (const timer of syncTimers.values()) clearTimeout(timer)
      syncTimers.clear()
      await Promise.allSettled([
        rpcRegistration.dispose(),
        contextHookReg.dispose(),
        compactionHookReg.dispose(),
        toolReg.dispose(),
      ])
      db.close()
    }
  },
})
