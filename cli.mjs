#!/usr/bin/env node
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import zlib from "node:zlib"

const HAS_ZSTD = typeof zlib.zstdDecompressSync === "function"

function decodeBlob(codec, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (codec === "zstd") {
    if (!HAS_ZSTD) {
      throw new Error("This Node.js runtime lacks zstd decompression (requires Node 22.15+ / 24+).")
    }
    return zlib.zstdDecompressSync(buf).toString("utf8")
  }
  if (codec === "deflate") {
    return zlib.inflateRawSync(buf).toString("utf8")
  }
  return buf.toString("utf8")
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

function loadBlobJson(db, hasBlobs, blobId, fallbackJson, defaultJson) {
  if (hasBlobs && typeof blobId === "number" && Number.isFinite(blobId)) {
    const row = db.prepare("SELECT codec, data FROM context_blobs WHERE id = ?").get(blobId)
    if (row) return decodeBlob(row.codec, row.data)
  }
  if (typeof fallbackJson === "string" && fallbackJson.length > 0) return fallbackJson
  return defaultJson
}

function loadBlobMessages(db, hasBlobs, blobIdsJson, fallbackJson) {
  if (hasBlobs && typeof blobIdsJson === "string" && blobIdsJson.length > 0) {
    const ids = JSON.parse(blobIdsJson)
    if (ids.length === 0) return []
    const uniqueIds = Array.from(new Set(ids))
    const decoded = new Map()
    const chunkSize = 500
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize)
      const placeholders = chunk.map(() => "?").join(",")
      const rows = db
        .prepare(`SELECT id, codec, data FROM context_blobs WHERE id IN (${placeholders})`)
        .all(...chunk)
      for (const row of rows) {
        decoded.set(Number(row.id), JSON.parse(decodeBlob(row.codec, row.data)))
      }
    }
    return ids.map((id) => decoded.get(id) ?? null)
  }
  if (typeof fallbackJson === "string" && fallbackJson.length > 0) {
    return JSON.parse(fallbackJson)
  }
  return []
}

const DEFAULT_DB_PATH = path.join(os.homedir(), ".local", "share", "opencode-rewind", "rewind.db")
const CONFIG_POINTER_PATH = path.join(os.homedir(), ".local", "share", "opencode-rewind", "config.json")

function expandPath(rawPath) {
  const trimmed = rawPath.trim()
  if (trimmed === "~") return os.homedir()
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2))
  if (trimmed.startsWith("$HOME/")) return path.join(os.homedir(), trimmed.slice(6))
  return path.resolve(trimmed)
}

function resolveDbPath(explicitDb) {
  if (explicitDb) return expandPath(explicitDb)
  if (process.env.REWIND_DB && process.env.REWIND_DB.trim()) {
    return expandPath(process.env.REWIND_DB)
  }
  try {
    if (fs.existsSync(CONFIG_POINTER_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_POINTER_PATH, "utf8"))
      if (parsed && typeof parsed.dbPath === "string" && parsed.dbPath.trim()) {
        return expandPath(parsed.dbPath)
      }
    }
  } catch {
    // ignore
  }
  return DEFAULT_DB_PATH
}

function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith("--")) {
      const eq = a.indexOf("=")
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1)
      } else {
        const key = a.slice(2)
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next
          i++
        } else {
          flags[key] = true
        }
      }
    } else {
      positional.push(a)
    }
  }
  return { positional, flags }
}

function sanitizeFtsQuery(query) {
  const tokens = String(query)
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["`*():^~]/g, ""))
    .filter(Boolean)
  if (tokens.length === 0) return ""
  return tokens.map((t) => `"${t}"`).join(" AND ")
}

function fmtDate(ts) {
  if (!ts) return "-"
  return new Date(Number(ts)).toISOString().replace("T", " ").slice(0, 19)
}

function fmtBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function openReadOnly(dbPath) {
  if (!fs.existsSync(dbPath)) {
    console.error(`Rewind SQLite database not found at: ${dbPath}`)
    console.error("Run OpenCode with the rewind plugin enabled (or pass --db <path>) first.")
    process.exit(1)
  }
  return new DatabaseSync(dbPath, { readOnly: true })
}

function printHelp() {
  console.log(`opencode-rewind CLI (Node.js + node:sqlite)

Usage:
  cli.mjs [--db <path>] <command> [args...]

Commands:
  status                                    Show DB path, size, and archive counts
  list [--dir <path>] [--deleted] [--limit N]
                                            List archived sessions (newest first)
  search <query> [--context] [--limit N]    Full-text search messages (or --context snapshots)
  show <sessionID> [--full] [--json]        Print session metadata and transcript
  context <sessionID> [--snapshot N] [--system] [--tools] [--messages]
                                            Inspect captured LLM context snapshots
  stats [--dir <path>] [--json]             Usage, cost, model, and top tool analytics
  sql "<SELECT ...>" [--json]               Run a read-only SQL query against rewind.db
  export <sessionID> [--format md|json] [--out <file>]
                                            Export session transcript or JSON archive

Environment:
  REWIND_DB   Override SQLite database path (default reads TUI-configured path)`)
}

const { positional, flags } = parseArgs(process.argv.slice(2))
const cmd = positional[0]

if (!cmd || cmd === "help" || flags.help) {
  printHelp()
  process.exit(0)
}

const dbPath = resolveDbPath(typeof flags.db === "string" ? flags.db : undefined)
const db = openReadOnly(dbPath)

try {
  if (cmd === "status") {
    const stat = fs.statSync(dbPath)
    const row = db
      .prepare(
        `SELECT
          COUNT(*) AS sessions,
          SUM(CASE WHEN deleted_in_opencode = 0 THEN 1 ELSE 0 END) AS activeSessions,
          SUM(CASE WHEN deleted_in_opencode = 1 THEN 1 ELSE 0 END) AS deletedSessions,
          COALESCE(SUM(cost), 0) AS totalCost,
          COALESCE(SUM(tokens_input), 0) AS totalIn,
          COALESCE(SUM(tokens_output), 0) AS totalOut
        FROM sessions`,
      )
      .get()
    const msgs = db.prepare("SELECT COUNT(*) AS c FROM messages").get().c
    const snaps = db.prepare("SELECT COUNT(*) AS c FROM context_snapshots").get().c
    const out = {
      dbPath,
      size: fmtBytes(stat.size),
      sessions: row.sessions,
      activeSessions: row.activeSessions,
      deletedSessions: row.deletedSessions,
      messages: msgs,
      contextSnapshots: snaps,
      totalCostUSD: Number(row.totalCost || 0).toFixed(4),
      tokensInput: row.totalIn,
      tokensOutput: row.totalOut,
    }
    if (tableExists(db, "context_blobs")) {
      const bs = db
        .prepare("SELECT COUNT(*) AS c, COALESCE(SUM(raw_bytes), 0) AS raw, COALESCE(SUM(stored_bytes), 0) AS stored FROM context_blobs")
        .get()
      out.contextBlobs = bs.c
      out.contextRawSize = fmtBytes(bs.raw)
      out.contextStoredSize = fmtBytes(bs.stored)
    }
    console.log(JSON.stringify(out, null, 2))
  } else if (cmd === "list") {
    const limit = Number(flags.limit || 30)
    const conds = []
    const params = []
    if (typeof flags.dir === "string") {
      conds.push("directory = ?")
      params.push(flags.dir)
    }
    if (flags.deleted) {
      conds.push("deleted_in_opencode = 1")
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : ""
    const rows = db
      .prepare(
        `SELECT s.id, s.title, s.directory, s.model_provider || '/' || s.model_id AS model,
                s.message_count, s.cost, s.updated_at, s.deleted_in_opencode,
                (SELECT COUNT(*) FROM context_snapshots cs WHERE cs.session_id = s.id) AS snapshots
         FROM sessions s ${where}
         ORDER BY s.updated_at DESC LIMIT ?`,
      )
      .all(...params, limit)
    if (flags.json) {
      console.log(JSON.stringify(rows, null, 2))
    } else if (rows.length === 0) {
      console.log("No archived sessions found.")
    } else {
      for (const r of rows) {
        const tag = r.deleted_in_opencode ? " [DELETED]" : ""
        console.log(
          `${r.id}  ${fmtDate(r.updated_at)}  msgs=${r.message_count}  ctx=${r.snapshots}  $${Number(r.cost || 0).toFixed(3)}${tag}`,
        )
        console.log(`  ${r.title}  (${r.model || "-"})  dir=${r.directory || "-"}`)
      }
    }
  } else if (cmd === "search") {
    const rawQuery = positional.slice(1).join(" ")
    const ftsQuery = sanitizeFtsQuery(rawQuery)
    if (!ftsQuery) {
      console.error("Usage: cli.mjs search <query> [--context] [--limit N]")
      process.exit(1)
    }
    const limit = Number(flags.limit || 20)
    const ftsTable = flags.context ? "context_fts" : "messages_fts"
    const rows = db
      .prepare(
        `SELECT s.id, s.title, s.directory, s.updated_at, s.deleted_in_opencode,
                COALESCE(NULLIF(snippet(${ftsTable}, 3, '[', ']', '...', 18), ''), snippet(${ftsTable}, 2, '[', ']', '...', 18)) AS hit
         FROM sessions s
         JOIN (
           SELECT session_id, MIN(rowid) AS first_rowid
           FROM ${ftsTable}
           WHERE ${ftsTable} MATCH ?
           GROUP BY session_id
         ) hits ON hits.session_id = s.id
         JOIN ${ftsTable} ON ${ftsTable}.rowid = hits.first_rowid
         ORDER BY s.updated_at DESC
         LIMIT ?`,
      )
      .all(ftsQuery, limit)

    if (flags.json) {
      console.log(JSON.stringify(rows, null, 2))
    } else if (rows.length === 0) {
      console.log(`No hits for "${rawQuery}".`)
    } else {
      for (const r of rows) {
        console.log(`${r.id}  ${fmtDate(r.updated_at)}${r.deleted_in_opencode ? " [DELETED]" : ""}  ${r.title}`)
        console.log(`  ${String(r.hit || "").replace(/\s+/g, " ")}`)
      }
    }
  } else if (cmd === "show") {
    const sessionID = positional[1]
    if (!sessionID) {
      console.error("Usage: cli.mjs show <sessionID>")
      process.exit(1)
    }
    const session = db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionID)
    if (!session) {
      console.error(`Session not found: ${sessionID}`)
      process.exit(1)
    }
    const msgs = db.prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC").all(sessionID)
    if (flags.json) {
      console.log(JSON.stringify({ session, messages: msgs }, null, 2))
    } else {
      console.log(`=== ${session.title} (${session.id}) ===`)
      console.log(
        `Dir: ${session.directory} | Model: ${session.model_provider}/${session.model_id} | Cost: $${Number(session.cost || 0).toFixed(4)} | Deleted: ${session.deleted_in_opencode ? "yes" : "no"}`,
      )
      console.log("")
      for (const m of msgs) {
        console.log(`--- #${m.seq + 1} [${m.type}/${m.role}] ${fmtDate(m.created_at)} ${m.tool_names ? `(tools: ${m.tool_names})` : ""} ---`)
        const text = String(m.text_content || "")
        console.log(flags.full ? text : text.slice(0, 1200))
        if (!flags.full && text.length > 1200) console.log("... (use --full to print entire message)")
        console.log("")
      }
    }
  } else if (cmd === "context") {
    const sessionID = positional[1]
    if (!sessionID) {
      console.error("Usage: cli.mjs context <sessionID> [--snapshot N] [--system] [--tools] [--messages]")
      process.exit(1)
    }
    const snaps = db
      .prepare(
        `SELECT id, session_id, captured_at, hook_kind, agent, model_provider, model_id,
                message_count, system_chars, tool_count
         FROM context_snapshots WHERE session_id = ? ORDER BY id DESC`,
      )
      .all(sessionID)
    if (snaps.length === 0) {
      console.log(`No context snapshots captured for session ${sessionID}.`)
      process.exit(0)
    }
    const targetId = flags.snapshot ? Number(flags.snapshot) : snaps[0].id
    const snap = snaps.find((s) => Number(s.id) === targetId) || snaps[0]

    if (!flags.snapshot && !flags.system && !flags.tools && !flags.messages) {
      console.log(`Captured context snapshots for ${sessionID} (${snaps.length} total):`)
      for (const s of snaps) {
        console.log(
          `  #${s.id}  ${fmtDate(s.captured_at)}  kind=${s.hook_kind}  agent=${s.agent}  model=${s.model_provider}/${s.model_id}  msgs=${s.message_count}  sysChars=${s.system_chars}  tools=${s.tool_count}`,
        )
      }
      console.log("\nPass --snapshot <id> --system --tools --messages to inspect contents.")
    } else {
      const fullSnap = db.prepare("SELECT * FROM context_snapshots WHERE id = ?").get(snap.id)
      const hasBlobs = tableExists(db, "context_blobs")
      const out = {
        id: fullSnap.id,
        sessionID: fullSnap.session_id,
        capturedAt: fmtDate(fullSnap.captured_at),
        hookKind: fullSnap.hook_kind,
        agent: fullSnap.agent,
        model: `${fullSnap.model_provider}/${fullSnap.model_id}`,
        systemChars: fullSnap.system_chars,
        toolCount: fullSnap.tool_count,
        messageCount: fullSnap.message_count,
        options: JSON.parse(loadBlobJson(db, hasBlobs, fullSnap.options_blob_id, fullSnap.options_json, "{}")),
      }
      if (flags.system) out.system = JSON.parse(loadBlobJson(db, hasBlobs, fullSnap.system_blob_id, fullSnap.system_json, "[]"))
      if (flags.tools) out.tools = JSON.parse(loadBlobJson(db, hasBlobs, fullSnap.tools_blob_id, fullSnap.tools_json, "[]"))
      if (flags.messages) out.messages = loadBlobMessages(db, hasBlobs, fullSnap.message_blob_ids_json, fullSnap.messages_json)
      console.log(JSON.stringify(out, null, 2))
    }
  } else if (cmd === "stats") {
    const dir = typeof flags.dir === "string" ? flags.dir : null
    const where = dir ? "WHERE directory = ?" : ""
    const params = dir ? [dir] : []
    const summary = db
      .prepare(
        `SELECT COUNT(*) AS sessions,
                SUM(CASE WHEN deleted_in_opencode = 1 THEN 1 ELSE 0 END) AS deleted_sessions,
                COALESCE(SUM(message_count), 0) AS messages,
                ROUND(COALESCE(SUM(cost), 0), 4) AS cost_usd,
                COALESCE(SUM(tokens_input), 0) AS tokens_in,
                COALESCE(SUM(tokens_output), 0) AS tokens_out
         FROM sessions ${where}`,
      )
      .get(...params)
    const byModel = db
      .prepare(
        `SELECT model_provider || '/' || model_id AS model,
                COUNT(*) AS sessions,
                ROUND(COALESCE(SUM(cost), 0), 4) AS cost_usd
         FROM sessions ${where}
         GROUP BY model_provider, model_id
         ORDER BY cost_usd DESC, sessions DESC LIMIT 15`,
      )
      .all(...params)
    const byDir = db
      .prepare(
        `SELECT directory, COUNT(*) AS sessions, ROUND(COALESCE(SUM(cost), 0), 4) AS cost_usd
         FROM sessions GROUP BY directory ORDER BY sessions DESC LIMIT 15`,
      )
      .all()
    console.log(JSON.stringify({ dbPath, summary, byModel, byDir }, null, 2))
  } else if (cmd === "sql") {
    const query = positional.slice(1).join(" ").trim().replace(/;+\s*$/, "")
    if (!query || !/^(SELECT|WITH|EXPLAIN|PRAGMA)\b/i.test(query)) {
      console.error("Only read-only SELECT, WITH, EXPLAIN, or PRAGMA queries are allowed.")
      process.exit(1)
    }
    const rows = db.prepare(query).all()
    console.log(JSON.stringify(rows, null, 2))
  } else if (cmd === "export") {
    const sessionID = positional[1]
    if (!sessionID) {
      console.error("Usage: cli.mjs export <sessionID> [--format md|json] [--out <file>]")
      process.exit(1)
    }
    const session = db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionID)
    if (!session) {
      console.error(`Session not found: ${sessionID}`)
      process.exit(1)
    }
    const msgs = db.prepare("SELECT seq, raw_json FROM messages WHERE session_id = ? ORDER BY seq ASC").all(sessionID)
    const format = flags.format === "json" ? "json" : "md"
    let content = ""
    if (format === "json") {
      const hasBlobs = tableExists(db, "context_blobs")
      const snaps = db
        .prepare("SELECT * FROM context_snapshots WHERE session_id = ? ORDER BY id DESC")
        .all(sessionID)
        .map((snap) => ({
          id: snap.id,
          sessionID: snap.session_id,
          capturedAt: snap.captured_at,
          hookKind: snap.hook_kind,
          agent: snap.agent,
          modelProvider: snap.model_provider,
          modelId: snap.model_id,
          modelVariant: snap.model_variant,
          messageCount: snap.message_count,
          systemChars: snap.system_chars,
          toolCount: snap.tool_count,
          options: JSON.parse(loadBlobJson(db, hasBlobs, snap.options_blob_id, snap.options_json, "{}")),
          system: JSON.parse(loadBlobJson(db, hasBlobs, snap.system_blob_id, snap.system_json, "[]")),
          tools: JSON.parse(loadBlobJson(db, hasBlobs, snap.tools_blob_id, snap.tools_json, "[]")),
          messages: loadBlobMessages(db, hasBlobs, snap.message_blob_ids_json, snap.messages_json),
        }))
      content = JSON.stringify(
        {
          info: JSON.parse(session.info_json || "{}"),
          messages: msgs.map((m) => JSON.parse(m.raw_json)),
          contextSnapshots: snaps,
        },
        null,
        2,
      )
    } else {
      const lines = [
        `# ${session.title}`,
        `- Session: ${session.id}`,
        `- Directory: ${session.directory}`,
        `- Model: ${session.model_provider}/${session.model_id}`,
        `- Cost: $${Number(session.cost || 0).toFixed(4)}`,
        "",
      ]
      const msgRows = db.prepare("SELECT seq, type, role, text_content, created_at FROM messages WHERE session_id = ? ORDER BY seq ASC").all(sessionID)
      for (const m of msgRows) {
        lines.push(`## #${m.seq + 1} · ${String(m.type || m.role).toUpperCase()} (${fmtDate(m.created_at)})`)
        lines.push("", m.text_content || "_(empty)_", "")
      }
      content = lines.join("\n")
    }
    if (typeof flags.out === "string") {
      const outPath = expandPath(flags.out)
      fs.mkdirSync(path.dirname(outPath), { recursive: true })
      fs.writeFileSync(outPath, content, "utf8")
      console.log(`Exported to ${outPath}`)
    } else {
      console.log(content)
    }
  } else {
    printHelp()
    process.exit(1)
  }
} finally {
  db.close()
}
