import { Plugin } from "@opencode/plugin/tui"
import { RewindRpc } from "./rpc.ts"

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatDate(ts: number): string {
  if (!ts) return "unknown"
  const d = new Date(ts)
  const yyyy = d.getFullYear()
  const mm = String(d.getMonth() + 1).padStart(2, "0")
  const dd = String(d.getDate()).padStart(2, "0")
  const hh = String(d.getHours()).padStart(2, "0")
  const mi = String(d.getMinutes()).padStart(2, "0")
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message
  if (err && typeof err === "object") {
    const record = err as { message?: unknown; type?: unknown; data?: { detail?: unknown } }
    const msg = typeof record.message === "string" && record.message.trim() ? record.message : ""
    const detail =
      record.data && typeof record.data.detail === "string" && record.data.detail.trim() ? record.data.detail : ""
    if (msg && detail && detail !== msg) return `${msg}: ${detail}`
    if (msg) return msg
    if (typeof record.type === "string" && record.type) return record.type
    try {
      return JSON.stringify(err)
    } catch {
      // fall through
    }
  }
  return String(err)
}

function isRpcUnavailable(err: unknown): boolean {
  if (!err || typeof err !== "object") return false
  return (err as { type?: unknown }).type === "rpc.unavailable"
}

export default Plugin.define({
  id: "rewind.tui",
  setup(context) {
    let stopped = false
    const getLocation = () => context.location ?? context.data.location.default()

    async function callRpc<T>(
      invoke: (
        client: ReturnType<typeof context.client.rpc<typeof RewindRpc>>,
        opts: { location: ReturnType<typeof getLocation> },
      ) => Promise<T>,
    ): Promise<T> {
      const opts = { location: getLocation() }
      let lastErr: unknown
      for (let attempt = 0; attempt < 8; attempt++) {
        if (stopped) throw new Error("Rewind plugin stopped")
        try {
          // Read context.client per call: OpenCode replaces it after reconnecting or reloading.
          const client = context.client.rpc(RewindRpc)
          return await invoke(client, opts)
        } catch (err) {
          lastErr = err
          if (!isRpcUnavailable(err) || attempt === 7) throw err
          await new Promise((resolve) => setTimeout(resolve, 200))
        }
      }
      throw lastErr
    }

    const rpc = {
      status: (input: Record<string, never> = {}) => callRpc((c, o) => c.status(input, o)),
      setDbPath: (input: { dbPath: string | null; migrate?: boolean }) => callRpc((c, o) => c.setDbPath(input, o)),
      syncNow: (input: { sessionID?: string } = {}) => callRpc((c, o) => c.syncNow(input, o)),
      listSessions: (input: {
        query?: string
        directory?: string
        includeDeleted?: boolean
        limit?: number
        offset?: number
      }) => callRpc((c, o) => c.listSessions(input, o)),
      getSession: (input: { sessionID: string }) => callRpc((c, o) => c.getSession(input, o)),
      prepareRestore: (input: {
        sessionID: string
        asNew?: boolean
        uptoSeq?: number
        targetDirectory?: string
      }) => callRpc((c, o) => c.prepareRestore(input, o)),
      restoreSession: (input: {
        sessionID: string
        asNew?: boolean
        uptoSeq?: number
        targetDirectory?: string
      }) => callRpc((c, o) => c.restoreSession(input, o)),
      exportSession: (input: { sessionID: string; format: "json" | "markdown"; outputPath?: string }) =>
        callRpc((c, o) => c.exportSession(input, o)),
    }

    const performRestore = async (sessionID: string, uptoSeq?: number) => {
      try {
        const clientAny = context.client as unknown as {
          session?: {
            import?: (body: unknown) => Promise<{ data?: { id?: string } } | { id?: string }>
          }
          experimental?: {
            session?: {
              import?: (body: unknown) => Promise<{ data?: { id?: string } } | { id?: string }>
            }
          }
        }
        const importFn =
          typeof clientAny.session?.import === "function"
            ? clientAny.session.import.bind(clientAny.session)
            : typeof clientAny.experimental?.session?.import === "function"
              ? clientAny.experimental.session.import.bind(clientAny.experimental.session)
              : null

        if (importFn) {
          const prepared = await rpc.prepareRestore({ sessionID, asNew: true, uptoSeq })
          const transfer = JSON.parse(prepared.transferJson) as {
            info: Record<string, unknown>
            messages: unknown[]
            location?: { directory?: string }
          }
          const currentLocation = getLocation()
          let imported: { data?: { id?: string } } | { id?: string }
          try {
            imported = await importFn({
              info: transfer.info,
              messages: transfer.messages,
              location: transfer.location ?? currentLocation ?? null,
            })
          } catch {
            // Original directory may no longer exist (e.g., deleted worktree); retry in current workspace
            if (!currentLocation) throw new Error("Import failed")
            imported = await importFn({
              info: { ...transfer.info, location: currentLocation },
              messages: transfer.messages,
              location: currentLocation,
            })
          }
          const importedID =
            (imported as { data?: { id?: string } })?.data?.id ??
            (imported as { id?: string })?.id ??
            prepared.targetSessionID

          context.ui.toast.show({
            title: "Rewind Restored",
            message: `Restored ${prepared.messageCount} messages -> ${importedID}`,
            variant: "success",
            duration: 3500,
          })
          context.ui.router.navigate({ type: "session", sessionID: importedID })
          return
        }
      } catch {
        // Fall through to server-side CLI/synthetic restore
      }

      const res = await rpc.restoreSession({ sessionID, asNew: true, uptoSeq })
      context.ui.toast.show({
        title: "Rewind Restored",
        message: `Restored (${res.method}) ${res.messageCount} messages -> ${res.sessionID}`,
        variant: "success",
        duration: 3500,
      })
      context.ui.router.navigate({ type: "session", sessionID: res.sessionID })
    }

    const configureDbPath = async (directPath?: string) => {
      try {
        const trimmed = directPath?.trim()
        if (trimmed) {
          const nextPath = trimmed === "default" || trimmed === "reset" ? null : trimmed
          const migrate = await context.ui.dialog.confirm({
            title: "Migrate existing Rewind data?",
            message: `Copy current sessions & context snapshots to ${nextPath ?? "default path"} if it doesn't exist yet?`,
            label: { confirm: "Copy & Switch", cancel: "Switch Only" },
          })
          const res = await rpc.setDbPath({ dbPath: nextPath, migrate: Boolean(migrate) })
          context.ui.toast.show({
            title: "Rewind SQLite Path Updated",
            message: `${res.dbPath} (${res.sessions} sessions${res.migrated ? ", migrated" : ""})`,
            variant: "success",
            duration: 4000,
          })
          return
        }

        const st = await rpc.status({})
        const action = await context.ui.dialog.select({
          title: `Rewind Config · ${st.sessions} sessions (${formatBytes(st.dbBytes)})`,
          options: [
            {
              title: "Set custom SQLite DB path...",
              value: "set",
              description: `Current: ${context.ui.format.path(st.dbPath)}`,
            },
            {
              title: "Reset to default DB path",
              value: "reset",
              disabled: !st.isCustomPath,
              description: context.ui.format.path(st.defaultDbPath),
            },
            {
              title: "Sync current workspace sessions now",
              value: "sync",
              description: "Backfill/refresh sessions in this directory into SQLite",
            },
            {
              title: "View database & token statistics",
              value: "stats",
              description: `${st.activeSessions} active · ${st.deletedSessions} deleted in OpenCode · $${st.totalCost.toFixed(2)}`,
            },
          ],
        })

        if (!action) return

        if (action === "stats") {
          await context.ui.dialog.alert({
            title: "Rewind SQLite Database Status",
            message: [
              `DB Path: ${st.dbPath}`,
              `Default Path: ${st.defaultDbPath}`,
              `File Size: ${formatBytes(st.dbBytes)}`,
              `Archived Sessions: ${st.sessions} (${st.activeSessions} active, ${st.deletedSessions} deleted in OpenCode)`,
              `Messages Stored: ${st.messages}`,
              `LLM Context Snapshots: ${st.contextSnapshots}`,
              `Total Cost Tracked: $${st.totalCost.toFixed(4)}`,
              `Tokens: ${st.totalInputTokens.toLocaleString()} in / ${st.totalOutputTokens.toLocaleString()} out`,
            ].join("\n"),
          })
          return
        }

        if (action === "sync") {
          const synced = await rpc.syncNow({})
          context.ui.toast.show({
            title: "Rewind Sync Complete",
            message: `Synced ${synced.syncedSessions} sessions (${synced.syncedMessages} messages)`,
            variant: "success",
          })
          return
        }

        if (action === "reset") {
          const migrate = await context.ui.dialog.confirm({
            title: "Reset to default path?",
            message: `Switch DB back to ${st.defaultDbPath}? Copy existing data if missing?`,
            label: { confirm: "Copy & Reset", cancel: "Switch Without Copy" },
          })
          const res = await rpc.setDbPath({ dbPath: null, migrate: Boolean(migrate) })
          context.ui.toast.show({
            title: "Rewind Path Reset",
            message: `${res.dbPath} (${res.sessions} sessions)`,
            variant: "success",
          })
          return
        }

        if (action === "set") {
          const entered = await context.ui.dialog.prompt({
            title: "SQLite3 Database File Path",
            placeholder: st.dbPath,
          })
          if (!entered || !entered.trim()) return
          const migrate = await context.ui.dialog.confirm({
            title: "Migrate existing archive?",
            message: `Copy existing Rewind SQLite database to "${entered.trim()}" if that file does not exist yet?`,
            label: { confirm: "Copy & Switch", cancel: "Open/Create Fresh" },
          })
          const res = await rpc.setDbPath({ dbPath: entered.trim(), migrate: Boolean(migrate) })
          context.ui.toast.show({
            title: "Rewind SQLite Path Updated",
            message: `${res.dbPath} (${res.sessions} sessions${res.migrated ? ", migrated" : ""})`,
            variant: "success",
            duration: 4500,
          })
        }
      } catch (err) {
        if (!stopped) {
          context.ui.toast.show({
            title: "Rewind Config Error",
            message: formatError(err),
            variant: "error",
          })
        }
      }
    }

    const openSessionActions = async (sessionID: string) => {
      const detail = await rpc.getSession({ sessionID })
      const s = detail.session
      const statusTag = s.deletedInOpenCode ? "Deleted in OpenCode" : s.archivedAt ? "Archived" : "Active"

      const action = await context.ui.dialog.select({
        title: `${s.title} (${s.messageCount} msgs · $${s.cost.toFixed(3)})`,
        options: [
          {
            title: "Restore & open as new session",
            value: "restore",
            description: `Import full transcript (${s.messageCount} messages) into a new OpenCode session`,
          },
          {
            title: "Rewind to a specific turn...",
            value: "rewind_turn",
            disabled: detail.messages.length === 0,
            description: "Pick an earlier message/turn and restore history only up to that point",
          },
          {
            title: "Inspect session & context snapshots",
            value: "inspect",
            description: `${detail.snapshots.length} LLM context snapshots captured · Status: ${statusTag}`,
          },
          {
            title: "Export transcript to Markdown",
            value: "export_md",
            description: "Save readable Markdown + context summary to /tmp/opencode/",
          },
          {
            title: "Export full archive to JSON",
            value: "export_json",
            description: "Save import-ready JSON + full context snapshots to /tmp/opencode/",
          },
        ],
      })

      if (!action) return

      if (action === "restore") {
        await performRestore(sessionID)
        return
      }

      if (action === "rewind_turn") {
        const turnOptions = detail.messages
          .filter((m) => m.type === "user" || m.type === "assistant")
          .map((m) => ({
            title: `#${m.seq + 1} [${m.role.toUpperCase()}] ${m.preview.replace(/\s+/g, " ").slice(0, 72) || "(empty)"}`,
            value: m.seq,
            description: `${formatDate(m.createdAt)}${m.toolNames ? ` · tools: ${m.toolNames}` : ""}`,
          }))

        if (turnOptions.length === 0) {
          context.ui.toast.show({ message: "No user/assistant turns found in this session.", variant: "warning" })
          return
        }

        const chosenSeq = await context.ui.dialog.select({
          title: `Rewind "${s.title}" to turn...`,
          options: turnOptions,
        })
        if (chosenSeq === undefined) return
        await performRestore(sessionID, chosenSeq)
        return
      }

      if (action === "inspect") {
        const latestSnap = detail.snapshots[0]
        const snapLines = detail.snapshots
          .slice(0, 6)
          .map(
            (sn) =>
              `  #${sn.id} (${sn.hookKind}) ${formatDate(sn.capturedAt)} · ${sn.messageCount} msgs · ${sn.systemChars} sys chars · ${sn.toolCount} tools · ${sn.model || "-"}`,
          )
        await context.ui.dialog.alert({
          title: `Rewind Inspect · ${s.id}`,
          message: [
            `Title: ${s.title}`,
            `Directory: ${s.directory || "(none)"}`,
            `Status: ${statusTag}`,
            `Model: ${s.modelProvider}/${s.modelId} (agent: ${s.agent || "-"})`,
            `Created: ${formatDate(s.createdAt)} | Updated: ${formatDate(s.updatedAt)}`,
            `Messages: ${s.messageCount} | Cost: $${s.cost.toFixed(4)}`,
            `Tokens: ${s.tokensInput.toLocaleString()} in / ${s.tokensOutput.toLocaleString()} out`,
            "",
            `Captured Context Snapshots (${detail.snapshots.length} total):`,
            ...(latestSnap ? snapLines : ["  (none captured yet for this session)"]),
          ].join("\n"),
        })
        return
      }

      if (action === "export_md" || action === "export_json") {
        const format = action === "export_md" ? "markdown" : "json"
        const exported = await rpc.exportSession({ sessionID, format })
        context.ui.toast.show({
          title: "Rewind Exported",
          message: `Saved ${formatBytes(exported.bytes)} to ${exported.path}`,
          variant: "success",
          duration: 5000,
        })
      }
    }

    const openRewindPicker = async (input?: string) => {
      try {
        const arg = input?.trim()
        if (arg === "config" || arg === "db") {
          await configureDbPath()
          return
        }
        if (arg === "sync") {
          const synced = await rpc.syncNow({})
          context.ui.toast.show({
            title: "Rewind Sync",
            message: `Synced ${synced.syncedSessions} sessions (${synced.syncedMessages} messages)`,
            variant: "success",
          })
          return
        }

        const query = arg || undefined
        const [st, res] = await Promise.all([
          rpc.status({}),
          rpc.listSessions({ query, includeDeleted: true, limit: 150 }),
        ])

        let nextAction: "search" | "sync" | "config" | null = null

        const options = res.items.map((s) => {
          const badge = s.deletedInOpenCode ? "[DELETED] " : s.archivedAt ? "[ARCHIVED] " : ""
          const dir = s.directory ? context.ui.format.path(s.directory) : "-"
          const snip = s.snippet ? ` · "${s.snippet.replace(/\s+/g, " ")}"` : ""
          return {
            title: `${badge}${s.title}`,
            value: s.id,
            category: s.deletedInOpenCode ? "Deleted in OpenCode (Preserved)" : "Archived / Active",
            description: `${formatDate(s.updatedAt)} · ${s.messageCount} msgs · ${s.snapshotCount} ctx · $${s.cost.toFixed(2)} · ${dir}${snip}`,
          }
        })

        if (options.length === 0) {
          const confirmCfg = await context.ui.dialog.confirm({
            title: query ? `No matches for "${query}"` : "No sessions archived yet",
            message: `DB: ${st.dbPath}\nSync current workspace sessions now?`,
            label: { confirm: "Sync Now", cancel: "Close" },
          })
          if (confirmCfg) {
            await rpc.syncNow({})
            await openRewindPicker()
          }
          return
        }

        const chosenID = await context.ui.dialog.select({
          title: `Rewind (${res.total} sessions · ${context.ui.format.path(st.dbPath)})${query ? ` · filter: "${query}"` : ""}`,
          options,
          actions: [
            {
              bind: "ctrl+f",
              title: "FTS Search",
              selection: "none",
              onTrigger: () => {
                nextAction = "search"
                context.ui.dialog.clear()
              },
            },
            {
              bind: "ctrl+s",
              title: "Sync",
              selection: "none",
              onTrigger: () => {
                nextAction = "sync"
                context.ui.dialog.clear()
              },
            },
            {
              bind: "ctrl+d",
              title: "DB Path",
              side: "right",
              selection: "none",
              onTrigger: () => {
                nextAction = "config"
                context.ui.dialog.clear()
              },
            },
          ],
        })

        if (nextAction === "search") {
          const q = await context.ui.dialog.prompt({
            title: "Full-Text Search Archived Transcripts",
            placeholder: "keywords, file path, error message, tool name...",
          })
          if (q !== undefined) await openRewindPicker(q)
          return
        }
        if (nextAction === "sync") {
          const synced = await rpc.syncNow({})
          context.ui.toast.show({
            title: "Rewind Sync",
            message: `Synced ${synced.syncedSessions} sessions (${synced.syncedMessages} messages)`,
            variant: "success",
          })
          await openRewindPicker(query)
          return
        }
        if (nextAction === "config") {
          await configureDbPath()
          return
        }

        if (!chosenID) return
        await openSessionActions(chosenID)
      } catch (err) {
        if (!stopped) {
          context.ui.toast.show({
            title: "Rewind Error",
            message: formatError(err),
            variant: "error",
          })
        }
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "rewind.open",
          title: "Rewind: Browse & restore archived sessions",
          group: "Rewind",
          palette: true,
          slash: { name: "rewind", aliases: ["rw"], arguments: true },
          run: openRewindPicker,
        },
        {
          id: "rewind.config",
          title: "Rewind: Configure SQLite DB path",
          group: "Rewind",
          palette: true,
          slash: { name: "rewind-config", arguments: true },
          run: configureDbPath,
        },
        {
          id: "rewind.sync",
          title: "Rewind: Sync sessions to SQLite",
          group: "Rewind",
          palette: true,
          slash: { name: "rewind-sync" },
          run: async () => {
            try {
              const synced = await rpc.syncNow({})
              context.ui.toast.show({
                title: "Rewind Sync",
                message: `Synced ${synced.syncedSessions} sessions (${synced.syncedMessages} messages)`,
                variant: "success",
              })
            } catch (err) {
              if (!stopped) {
                context.ui.toast.show({
                  title: "Rewind Sync Error",
                  message: formatError(err),
                  variant: "error",
                })
              }
            }
          },
        },
      ],
    }))

    return () => {
      stopped = true
    }
  },
})
