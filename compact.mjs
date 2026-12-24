#!/usr/bin/env node
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import zlib from "node:zlib"

const DEFAULT_DB_PATH = path.join(os.homedir(), ".local", "share", "opencode-rewind", "rewind.db")
const CONFIG_POINTER_PATH = path.join(os.homedir(), ".local", "share", "opencode-rewind", "config.json")

const ZSTD_LEVEL = 3
const MIN_COMPRESS_BYTES = 256
const HAS_ZSTD = typeof zlib.zstdCompressSync === "function" && typeof zlib.zstdDecompressSync === "function"

function expandPath(rawPath) {
  const trimmed = rawPath.trim()
  if (trimmed === "~") return os.homedir()
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2))
  if (trimmed.startsWith("$HOME/")) return path.join(os.homedir(), trimmed.slice(6))
  return path.resolve(trimmed)
}

function resolveDbPath(explicitDb) {
  if (explicitDb) return expandPath(explicitDb)
  if (process.env.REWIND_DB && process.env.REWIND_DB.trim()) return expandPath(process.env.REWIND_DB)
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
    }
  }
  return flags
}

function fmtBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex")
}

function safeJson(value) {
  try {
    return JSON.stringify(value ?? null)
  } catch {
    return "null"
  }
}

function encodeBlob(raw, level) {
  const rawBuf = Buffer.from(raw, "utf8")
  if (rawBuf.length >= MIN_COMPRESS_BYTES) {
    if (HAS_ZSTD) {
      const compressed = zlib.zstdCompressSync(rawBuf, {
        params: { [zlib.constants.ZSTD_c_compressionLevel]: level },
      })
      if (compressed.length < rawBuf.length) {
        return { codec: "zstd", rawBytes: rawBuf.length, storedBytes: compressed.length, data: compressed }
      }
    } else {
      const compressed = zlib.deflateRawSync(rawBuf, { level: 3 })
      if (compressed.length < rawBuf.length) {
        return { codec: "deflate", rawBytes: rawBuf.length, storedBytes: compressed.length, data: compressed }
      }
    }
  }
  return { codec: "raw", rawBytes: rawBuf.length, storedBytes: rawBuf.length, data: rawBuf }
}

function decodeBlob(codec, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (codec === "zstd") return zlib.zstdDecompressSync(buf).toString("utf8")
  if (codec === "deflate") return zlib.inflateRawSync(buf).toString("utf8")
  return buf.toString("utf8")
}

function extractContextMessageText(m) {
  if (!m || typeof m !== "object") return String(m ?? "")
  if (typeof m.text === "string") return m.text
  if (typeof m.content === "string") return m.content
  return safeJson(m).slice(0, 1000)
}

function extractSystemText(system) {
  if (!Array.isArray(system)) return safeJson(system)
  return system
    .map((part) => {
      if (typeof part === "string") return part
      if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
        return part.text
      }
      return safeJson(part)
    })
    .join("\n\n")
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

function createSchema(dst) {
  dst.exec(`
    CREATE TABLE meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL DEFAULT '',
      parent_id TEXT,
      title TEXT NOT NULL DEFAULT 'Untitled session',
      directory TEXT NOT NULL DEFAULT '',
      agent TEXT NOT NULL DEFAULT '',
      model_provider TEXT NOT NULL DEFAULT '',
      model_id TEXT NOT NULL DEFAULT '',
      model_variant TEXT NOT NULL DEFAULT '',
      outcome TEXT NOT NULL DEFAULT '',
      cost REAL NOT NULL DEFAULT 0,
      tokens_input INTEGER NOT NULL DEFAULT 0,
      tokens_output INTEGER NOT NULL DEFAULT 0,
      tokens_reasoning INTEGER NOT NULL DEFAULT 0,
      tokens_cache_read INTEGER NOT NULL DEFAULT 0,
      tokens_cache_write INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      archived_at INTEGER,
      deleted_in_opencode INTEGER NOT NULL DEFAULT 0,
      last_synced_at INTEGER NOT NULL DEFAULT 0,
      info_json TEXT NOT NULL
    );

    CREATE INDEX idx_sessions_updated ON sessions(updated_at DESC);
    CREATE INDEX idx_sessions_directory ON sessions(directory);
    CREATE INDEX idx_sessions_deleted ON sessions(deleted_in_opencode);

    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      role TEXT NOT NULL,
      agent TEXT NOT NULL DEFAULT '',
      model_provider TEXT NOT NULL DEFAULT '',
      model_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT 0,
      completed_at INTEGER,
      cost REAL NOT NULL DEFAULT 0,
      tokens_json TEXT,
      text_content TEXT NOT NULL DEFAULT '',
      tool_names TEXT NOT NULL DEFAULT '',
      raw_json TEXT NOT NULL,
      FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE INDEX idx_messages_session_seq ON messages(session_id, seq);

    CREATE TABLE context_blobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      codec TEXT NOT NULL,
      raw_bytes INTEGER NOT NULL,
      stored_bytes INTEGER NOT NULL,
      data BLOB NOT NULL
    );

    CREATE TABLE context_fts_indexed (
      session_id TEXT NOT NULL,
      blob_id INTEGER NOT NULL,
      PRIMARY KEY (session_id, blob_id)
    ) WITHOUT ROWID;

    CREATE TABLE context_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      captured_at INTEGER NOT NULL,
      hook_kind TEXT NOT NULL,
      agent TEXT NOT NULL DEFAULT '',
      model_provider TEXT NOT NULL DEFAULT '',
      model_id TEXT NOT NULL DEFAULT '',
      model_variant TEXT NOT NULL DEFAULT '',
      message_count INTEGER NOT NULL DEFAULT 0,
      system_chars INTEGER NOT NULL DEFAULT 0,
      tool_count INTEGER NOT NULL DEFAULT 0,
      content_hash TEXT NOT NULL,
      system_json TEXT NOT NULL DEFAULT '',
      tools_json TEXT NOT NULL DEFAULT '',
      messages_json TEXT NOT NULL DEFAULT '',
      options_json TEXT,
      system_blob_id INTEGER,
      tools_blob_id INTEGER,
      message_blob_ids_json TEXT,
      options_blob_id INTEGER,
      FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE INDEX idx_snapshots_session_time ON context_snapshots(session_id, captured_at DESC);

    CREATE TABLE session_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      event_type TEXT NOT NULL,
      directory TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE INDEX idx_events_session ON session_events(session_id, created_at DESC);

    CREATE VIRTUAL TABLE messages_fts USING fts5(
      session_id UNINDEXED,
      message_id UNINDEXED,
      title,
      text_content,
      tool_names
    );

    CREATE VIRTUAL TABLE context_fts USING fts5(
      session_id UNINDEXED,
      snapshot_id UNINDEXED,
      system_text,
      messages_text
    );
  `)
}

function main() {
  const flags = parseArgs(process.argv.slice(2))
  if (flags.help) {
    console.log(`Usage: node compact.mjs [--src <rewind.db>] [--out <rewind.db.compact>] [--level N] [--force]`)
    process.exit(0)
  }

  const srcPath = resolveDbPath(typeof flags.src === "string" ? flags.src : undefined)
  const outPath = typeof flags.out === "string" ? expandPath(flags.out) : `${srcPath}.compact`
  const level = flags.level ? Number(flags.level) : ZSTD_LEVEL

  if (path.resolve(srcPath) === path.resolve(outPath)) {
    console.error("Refusing to overwrite source DB in place. Pass a different --out path.")
    process.exit(1)
  }
  if (!fs.existsSync(srcPath)) {
    console.error(`Source DB not found: ${srcPath}`)
    process.exit(1)
  }
  if (fs.existsSync(outPath)) {
    if (!flags.force) {
      console.error(`Output file already exists: ${outPath} (pass --force to replace it)`)
      process.exit(1)
    }
    for (const suffix of ["", "-wal", "-shm"]) {
      if (fs.existsSync(outPath + suffix)) fs.unlinkSync(outPath + suffix)
    }
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  const tStart = performance.now()
  const srcSize = fs.statSync(srcPath).size

  console.log(`Source DB: ${srcPath} (${fmtBytes(srcSize)})`)
  console.log(`Output DB: ${outPath}`)
  console.log(`Codec:     ${HAS_ZSTD ? `zstd (level ${level})` : "deflate (fallback; zstd unavailable)"}`)

  const src = new DatabaseSync(srcPath, { readOnly: true })
  const dst = new DatabaseSync(outPath)

  try {
    // Hold a single read-only WAL snapshot so row counts & spot-checks stay consistent
    // even if OpenCode is actively writing to the source DB.
    src.exec("BEGIN")
    dst.exec(`
      PRAGMA journal_mode = OFF;
      PRAGMA synchronous = OFF;
      PRAGMA foreign_keys = OFF;
      PRAGMA cache_size = -131072;
      PRAGMA temp_store = MEMORY;
    `)
    createSchema(dst)

    const srcHasBlobs = tableExists(src, "context_blobs")
    const srcLoadBlob = srcHasBlobs ? src.prepare("SELECT codec, data FROM context_blobs WHERE id = ?") : null

    function readSrcJson(blobId, fallbackJson, defaultJson) {
      if (srcLoadBlob && typeof blobId === "number" && Number.isFinite(blobId)) {
        const b = srcLoadBlob.get(blobId)
        if (b) return decodeBlob(b.codec, b.data)
      }
      if (typeof fallbackJson === "string" && fallbackJson.length > 0) return fallbackJson
      return defaultJson
    }

    function readSrcMessages(blobIdsJson, fallbackJson) {
      if (srcLoadBlob && typeof blobIdsJson === "string" && blobIdsJson.length > 0) {
        const ids = JSON.parse(blobIdsJson)
        return ids.map((id) => {
          const b = srcLoadBlob.get(id)
          return b ? JSON.parse(decodeBlob(b.codec, b.data)) : null
        })
      }
      if (typeof fallbackJson === "string" && fallbackJson.length > 0) {
        return JSON.parse(fallbackJson)
      }
      return []
    }

    // 1. Copy meta
    dst.exec("BEGIN")
    const insertMeta = dst.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
    for (const r of src.prepare("SELECT key, value FROM meta").all()) {
      insertMeta.run(r.key, r.value)
    }
    insertMeta.run("schema_version", "2")
    insertMeta.run("compacted_at", String(Date.now()))
    dst.exec("COMMIT")

    // 2. Copy sessions
    const tSess = performance.now()
    dst.exec("BEGIN")
    const insertSession = dst.prepare(`
      INSERT INTO sessions (
        id, project_id, parent_id, title, directory, agent,
        model_provider, model_id, model_variant, outcome, cost,
        tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
        message_count, created_at, updated_at, archived_at, deleted_in_opencode, last_synced_at, info_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    let sessionCount = 0
    for (const r of src.prepare("SELECT * FROM sessions").iterate()) {
      insertSession.run(
        r.id, r.project_id, r.parent_id, r.title, r.directory, r.agent,
        r.model_provider, r.model_id, r.model_variant, r.outcome, r.cost,
        r.tokens_input, r.tokens_output, r.tokens_reasoning, r.tokens_cache_read, r.tokens_cache_write,
        r.message_count, r.created_at, r.updated_at, r.archived_at, r.deleted_in_opencode, r.last_synced_at, r.info_json,
      )
      sessionCount++
    }
    dst.exec("COMMIT")
    console.log(`Copied sessions: ${sessionCount} (${((performance.now() - tSess) / 1000).toFixed(2)}s)`)

    // 3. Copy messages + messages_fts
    const tMsg = performance.now()
    dst.exec("BEGIN")
    const insertMsg = dst.prepare(`
      INSERT INTO messages (
        id, session_id, seq, type, role, agent, model_provider, model_id,
        created_at, completed_at, cost, tokens_json, text_content, tool_names, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    let msgCount = 0
    for (const r of src.prepare("SELECT * FROM messages").iterate()) {
      insertMsg.run(
        r.id, r.session_id, r.seq, r.type, r.role, r.agent, r.model_provider, r.model_id,
        r.created_at, r.completed_at, r.cost, r.tokens_json, r.text_content, r.tool_names, r.raw_json,
      )
      msgCount++
    }
    const insertMsgFts = dst.prepare(
      "INSERT INTO messages_fts (session_id, message_id, title, text_content, tool_names) VALUES (?, ?, ?, ?, ?)",
    )
    for (const r of src.prepare("SELECT session_id, message_id, title, text_content, tool_names FROM messages_fts").iterate()) {
      insertMsgFts.run(r.session_id, r.message_id, r.title, r.text_content, r.tool_names)
    }
    dst.exec("COMMIT")
    console.log(`Copied messages + messages_fts: ${msgCount} (${((performance.now() - tMsg) / 1000).toFixed(2)}s)`)

    // 4. Copy session_events
    const tEv = performance.now()
    dst.exec("BEGIN")
    const insertEvent = dst.prepare(`
      INSERT INTO session_events (id, session_id, event_type, directory, created_at, payload_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    let eventCount = 0
    for (const r of src.prepare("SELECT * FROM session_events ORDER BY id ASC").iterate()) {
      insertEvent.run(r.id, r.session_id, r.event_type, r.directory, r.created_at, r.payload_json)
      eventCount++
    }
    dst.exec("COMMIT")
    console.log(`Copied session_events: ${eventCount} (${((performance.now() - tEv) / 1000).toFixed(2)}s)`)

    // 5. Compact context_snapshots -> context_blobs + deduplicated context_fts
    const totalSnaps = src.prepare("SELECT COUNT(*) AS c FROM context_snapshots").get().c
    const tSnap = performance.now()
    const blobCache = new Map() // hash -> id
    const seenFtsCheck = dst.prepare("SELECT 1 FROM context_fts_indexed WHERE session_id = ? AND blob_id = ?")
    const markFtsIndexed = dst.prepare("INSERT OR IGNORE INTO context_fts_indexed (session_id, blob_id) VALUES (?, ?)")
    const insertBlob = dst.prepare(
      "INSERT INTO context_blobs (hash, kind, codec, raw_bytes, stored_bytes, data) VALUES (?, ?, ?, ?, ?, ?)",
    )
    const insertSnap = dst.prepare(`
      INSERT INTO context_snapshots (
        id, session_id, captured_at, hook_kind, agent, model_provider, model_id, model_variant,
        message_count, system_chars, tool_count, content_hash,
        system_json, tools_json, messages_json, options_json,
        system_blob_id, tools_blob_id, message_blob_ids_json, options_blob_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', NULL, ?, ?, ?, ?)
    `)
    const insertCtxFts = dst.prepare(
      "INSERT INTO context_fts (session_id, snapshot_id, system_text, messages_text) VALUES (?, ?, ?, ?)",
    )

    let totalInputBytes = 0
    let totalUniqueRawBytes = 0
    let totalStoredBlobBytes = 0
    let processed = 0
    let sampleVerifyIds = []

    function upsertBlob(kind, rawJson) {
      const hash = sha256Hex(`${kind}|${rawJson}`)
      const cached = blobCache.get(hash)
      if (cached !== undefined) return cached

      const encoded = encodeBlob(rawJson, level)
      const res = insertBlob.run(hash, kind, encoded.codec, encoded.rawBytes, encoded.storedBytes, encoded.data)
      const id = Number(res.lastInsertRowid)
      blobCache.set(hash, id)
      totalUniqueRawBytes += encoded.rawBytes
      totalStoredBlobBytes += encoded.storedBytes
      return id
    }

    const srcSnapCols = new Set(src.prepare("PRAGMA table_info(context_snapshots)").all().map((c) => c.name))
    const selectSnapSql = srcSnapCols.has("system_blob_id")
      ? `SELECT id, session_id, captured_at, hook_kind, agent, model_provider, model_id, model_variant,
                message_count, system_chars, tool_count, content_hash,
                system_json, tools_json, messages_json, options_json,
                system_blob_id, tools_blob_id, message_blob_ids_json, options_blob_id
         FROM context_snapshots ORDER BY id ASC`
      : `SELECT id, session_id, captured_at, hook_kind, agent, model_provider, model_id, model_variant,
                message_count, system_chars, tool_count, content_hash,
                system_json, tools_json, messages_json, options_json,
                NULL AS system_blob_id, NULL AS tools_blob_id, NULL AS message_blob_ids_json, NULL AS options_blob_id
         FROM context_snapshots ORDER BY id ASC`

    dst.exec("BEGIN")
    for (const r of src.prepare(selectSnapSql).iterate()) {
      const sysJson = readSrcJson(r.system_blob_id, r.system_json, "[]")
      const toolsJson = readSrcJson(r.tools_blob_id, r.tools_json, "[]")
      const optsJson = readSrcJson(r.options_blob_id, r.options_json, "{}")
      totalInputBytes += Buffer.byteLength(sysJson) + Buffer.byteLength(toolsJson) + Buffer.byteLength(optsJson)

      let messagesArr
      if (r.message_blob_ids_json) {
        messagesArr = readSrcMessages(r.message_blob_ids_json, r.messages_json)
        totalInputBytes += Buffer.byteLength(JSON.stringify(messagesArr))
      } else {
        const rawMsgs = typeof r.messages_json === "string" && r.messages_json.length > 0 ? r.messages_json : "[]"
        totalInputBytes += Buffer.byteLength(rawMsgs)
        const parsed = JSON.parse(rawMsgs)
        messagesArr = Array.isArray(parsed) ? parsed : [parsed]
      }

      const systemBlobId = upsertBlob("system", sysJson)
      const toolsBlobId = upsertBlob("tools", toolsJson)
      const optionsBlobId = upsertBlob("options", optsJson)

      const messageBlobIds = new Array(messagesArr.length)
      const newMsgTexts = []
      const checkedInTurn = new Set()

      for (let i = 0; i < messagesArr.length; i++) {
        const msg = messagesArr[i]
        const msgJson = safeJson(msg)
        const blobId = upsertBlob("message", msgJson)
        messageBlobIds[i] = blobId
        if (!checkedInTurn.has(blobId)) {
          checkedInTurn.add(blobId)
          if (!seenFtsCheck.get(r.session_id, blobId)) {
            markFtsIndexed.run(r.session_id, blobId)
            newMsgTexts.push(extractContextMessageText(msg))
          }
        }
      }

      let ftsSystemText = ""
      if (!seenFtsCheck.get(r.session_id, systemBlobId)) {
        markFtsIndexed.run(r.session_id, systemBlobId)
        ftsSystemText = extractSystemText(JSON.parse(sysJson))
      }

      insertSnap.run(
        r.id, r.session_id, r.captured_at, r.hook_kind, r.agent, r.model_provider, r.model_id, r.model_variant,
        r.message_count, r.system_chars, r.tool_count, r.content_hash,
        systemBlobId, toolsBlobId, JSON.stringify(messageBlobIds), optionsBlobId,
      )

      const ftsMessagesText = newMsgTexts.join("\n")
      if (ftsSystemText || ftsMessagesText) {
        insertCtxFts.run(r.session_id, String(r.id), ftsSystemText, ftsMessagesText)
      }

      processed++
      if (processed === 1 || processed === Math.floor(totalSnaps / 2) || processed === totalSnaps || processed % 2000 === 0) {
        sampleVerifyIds.push(r.id)
      }
      if (processed % 500 === 0) {
        dst.exec("COMMIT")
        dst.exec("BEGIN")
        const elapsed = ((performance.now() - tSnap) / 1000).toFixed(1)
        console.log(
          `  snapshots ${processed}/${totalSnaps} (${elapsed}s) | blobs=${blobCache.size} | in=${fmtBytes(totalInputBytes)} -> stored=${fmtBytes(totalStoredBlobBytes)}`,
        )
      }
    }
    dst.exec("COMMIT")
    console.log(
      `Compacted context_snapshots: ${processed} (${((performance.now() - tSnap) / 1000).toFixed(2)}s) | unique blobs=${blobCache.size}`,
    )

    // 6. Preserve sqlite_sequence values
    dst.exec("BEGIN")
    const seqs = src.prepare("SELECT name, seq FROM sqlite_sequence").all()
    for (const s of seqs) {
      if (s.name === "context_snapshots" || s.name === "session_events") {
        dst.prepare("DELETE FROM sqlite_sequence WHERE name = ?").run(s.name)
        dst.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(s.name, s.seq)
      }
    }
    dst.exec("COMMIT")

    // 7. Optimize FTS5 indices & switch back to WAL
    dst.exec("INSERT INTO messages_fts(messages_fts) VALUES('optimize');")
    dst.exec("INSERT INTO context_fts(context_fts) VALUES('optimize');")
    dst.exec("PRAGMA journal_mode = WAL;")
    dst.exec("PRAGMA synchronous = NORMAL;")
    dst.exec("PRAGMA wal_checkpoint(TRUNCATE);")

    // 8. Verify row counts + round-trip lossless payload spot-checks
    const checks = ["sessions", "messages", "context_snapshots", "session_events"]
    for (const tbl of checks) {
      const a = src.prepare(`SELECT COUNT(*) AS c FROM ${tbl}`).get().c
      const b = dst.prepare(`SELECT COUNT(*) AS c FROM ${tbl}`).get().c
      if (a !== b) {
        throw new Error(`Row count mismatch in ${tbl}: source=${a}, dest=${b}`)
      }
    }

    const dstLoadBlob = dst.prepare("SELECT codec, data FROM context_blobs WHERE id = ?")
    const verifyIds = Array.from(new Set(sampleVerifyIds))
    for (const id of verifyIds) {
      const sRow = src.prepare("SELECT * FROM context_snapshots WHERE id = ?").get(id)
      const dRow = dst.prepare("SELECT * FROM context_snapshots WHERE id = ?").get(id)
      const sSys = readSrcJson(sRow.system_blob_id, sRow.system_json, "[]")
      const sTools = readSrcJson(sRow.tools_blob_id, sRow.tools_json, "[]")
      const sOpts = readSrcJson(sRow.options_blob_id, sRow.options_json, "{}")
      const sMsgs = readSrcMessages(sRow.message_blob_ids_json, sRow.messages_json)

      const dSysRow = dstLoadBlob.get(dRow.system_blob_id)
      const dToolsRow = dstLoadBlob.get(dRow.tools_blob_id)
      const dOptsRow = dstLoadBlob.get(dRow.options_blob_id)
      const dSys = decodeBlob(dSysRow.codec, dSysRow.data)
      const dTools = decodeBlob(dToolsRow.codec, dToolsRow.data)
      const dOpts = decodeBlob(dOptsRow.codec, dOptsRow.data)
      const dMsgIds = JSON.parse(dRow.message_blob_ids_json)
      const dMsgs = dMsgIds.map((bid) => {
        const b = dstLoadBlob.get(bid)
        return JSON.parse(decodeBlob(b.codec, b.data))
      })

      if (sSys !== dSys || sTools !== dTools || sOpts !== dOpts || JSON.stringify(sMsgs) !== JSON.stringify(dMsgs)) {
        throw new Error(`Lossless verification failed for snapshot #${id}`)
      }
    }

    const integrity = dst.prepare("PRAGMA integrity_check").get()
    const outSize = fs.statSync(outPath).size
    const elapsedTotal = ((performance.now() - tStart) / 1000).toFixed(2)

    console.log("\n=== Compaction Summary ===")
    console.log(`Elapsed:       ${elapsedTotal}s`)
    console.log(`Source size:   ${fmtBytes(srcSize)}`)
    console.log(`Output size:   ${fmtBytes(outSize)} (${(srcSize / Math.max(outSize, 1)).toFixed(1)}x smaller)`)
    console.log(`Context input: ${fmtBytes(totalInputBytes)} -> unique raw: ${fmtBytes(totalUniqueRawBytes)} -> zstd stored: ${fmtBytes(totalStoredBlobBytes)}`)
    console.log(`Spot-checks:   ${verifyIds.length} snapshots verified byte-for-byte/semantically lossless`)
    console.log(`Integrity:     ${integrity.integrity_check}`)

    try {
      const dbstat = dst
        .prepare("SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 10")
        .all()
      console.log("\nTop tables/indexes in compacted DB:")
      for (const row of dbstat) {
        console.log(`  ${row.name.padEnd(30)} ${fmtBytes(row.bytes)}`)
      }
    } catch {
      // dbstat may not be compiled in all builds
    }
  } finally {
    dst.close()
    try {
      src.exec("ROLLBACK")
    } catch {
      // ignore if read tx wasn't started
    }
    src.close()
  }
}

main()
