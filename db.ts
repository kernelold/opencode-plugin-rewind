import { Database } from "bun:sqlite"
import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import zlib from "node:zlib"

export const DEFAULT_DB_PATH = path.join(os.homedir(), ".local", "share", "opencode-rewind", "rewind.db")
export const CONFIG_POINTER_PATH = path.join(os.homedir(), ".local", "share", "opencode-rewind", "config.json")

export function expandPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (trimmed === "~") return os.homedir()
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2))
  if (trimmed.startsWith("$HOME/")) return path.join(os.homedir(), trimmed.slice(6))
  return path.resolve(trimmed)
}

export function writeConfigPointer(dbPath: string): void {
  try {
    fs.mkdirSync(path.dirname(CONFIG_POINTER_PATH), { recursive: true })
    fs.writeFileSync(
      CONFIG_POINTER_PATH,
      JSON.stringify({ dbPath, updatedAt: Date.now() }, null, 2) + "\n",
      "utf8",
    )
  } catch {
    // Non-fatal: standalone CLI falls back to default or --db
  }
}

export interface SessionSummaryRow {
  id: string
  title: string
  directory: string
  agent: string
  modelProvider: string
  modelId: string
  outcome: string
  cost: number
  tokensInput: number
  tokensOutput: number
  messageCount: number
  snapshotCount: number
  createdAt: number
  updatedAt: number
  archivedAt: number | null
  deletedInOpenCode: boolean
  snippet: string | null
}

export interface StoredMessageRow {
  id: string
  seq: number
  type: string
  role: string
  agent: string
  model: string
  createdAt: number
  cost: number
  toolNames: string
  preview: string
}

export interface StoredSnapshotSummary {
  id: number
  capturedAt: number
  hookKind: string
  agent: string
  model: string
  messageCount: number
  systemChars: number
  toolCount: number
}

export interface ContextSnapshotInput {
  sessionID: string
  hookKind: "context" | "compaction" | "generate"
  agent?: string
  modelProvider?: string
  modelId?: string
  modelVariant?: string
  system: unknown[]
  tools: Record<string, unknown>
  messages: unknown[]
  options?: Record<string, unknown>
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? null)
  } catch {
    return "null"
  }
}

function sanitizeFtsQuery(query: string): string {
  const tokens = query
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["`*():^~]/g, ""))
    .filter(Boolean)
  if (tokens.length === 0) return ""
  return tokens.map((t) => `"${t}"`).join(" AND ")
}

export function extractMessageDetails(msg: Record<string, unknown>): {
  role: string
  agent: string
  modelProvider: string
  modelId: string
  createdAt: number
  completedAt: number | null
  cost: number
  tokensJson: string
  textContent: string
  toolNames: string
} {
  const type = typeof msg.type === "string" ? msg.type : "unknown"
  const time = (msg.time && typeof msg.time === "object" ? msg.time : {}) as Record<string, unknown>
  const createdAt = typeof time.created === "number" ? time.created : Date.now()
  const completedAt = typeof time.completed === "number" ? time.completed : null
  const model = (msg.model && typeof msg.model === "object" ? msg.model : {}) as Record<string, unknown>
  const modelProvider = typeof model.providerID === "string" ? model.providerID : ""
  const modelId = typeof model.id === "string" ? model.id : ""
  const agent = typeof msg.agent === "string" ? msg.agent : ""
  const cost = typeof msg.cost === "number" ? msg.cost : 0
  const tokensJson = safeJson(msg.tokens ?? null)

  let role = type
  const textParts: string[] = []
  const tools: string[] = []

  if (type === "user" || type === "synthetic" || type === "system") {
    role = type === "system" ? "system" : "user"
    if (typeof msg.text === "string" && msg.text) textParts.push(msg.text)
  } else if (type === "assistant") {
    role = "assistant"
    const content = Array.isArray(msg.content) ? msg.content : []
    for (const part of content) {
      if (!part || typeof part !== "object") continue
      const p = part as Record<string, unknown>
      if (p.type === "text" && typeof p.text === "string") {
        textParts.push(p.text)
      } else if (p.type === "reasoning" && typeof p.text === "string") {
        textParts.push(`[thinking] ${p.text}`)
      } else if (p.type === "tool") {
        const name = typeof p.name === "string" ? p.name : "tool"
        tools.push(name)
        const state = (p.state && typeof p.state === "object" ? p.state : {}) as Record<string, unknown>
        const inputStr = state.input !== undefined ? safeJson(state.input) : ""
        let outputStr = typeof state.output === "string" ? state.output : ""
        if (!outputStr && Array.isArray(state.content)) {
          outputStr = state.content
            .map((c) => {
              if (typeof c === "string") return c
              if (c && typeof c === "object" && "text" in c && typeof (c as { text: unknown }).text === "string") {
                return (c as { text: string }).text
              }
              return ""
            })
            .filter(Boolean)
            .join("\n")
        }
        const errStr =
          typeof state.error === "string"
            ? state.error
            : state.error && typeof state.error === "object"
              ? safeJson(state.error)
              : ""
        textParts.push(
          `[tool:${name}] ${inputStr.slice(0, 400)}${outputStr ? ` -> ${outputStr.slice(0, 800)}` : ""}${errStr ? ` ERROR: ${errStr.slice(0, 400)}` : ""}`,
        )
      }
    }
    if (msg.error && typeof msg.error === "object") {
      textParts.push(`[error] ${safeJson(msg.error)}`)
    }
  } else if (type === "compaction") {
    role = "system"
    if (typeof msg.summary === "string") textParts.push(`[compaction] ${msg.summary}`)
  } else if (type === "shell") {
    role = "tool"
    if (typeof msg.command === "string") textParts.push(`$ ${msg.command}`)
    if (typeof msg.output === "string") textParts.push(msg.output.slice(0, 1000))
  } else if (type === "skill") {
    role = "system"
    if (typeof msg.name === "string") textParts.push(`[skill:${msg.name}]`)
    const skillBody = typeof msg.text === "string" ? msg.text : typeof msg.content === "string" ? msg.content : ""
    if (skillBody) textParts.push(skillBody.slice(0, 500))
  } else if (type === "agent-switched") {
    role = "system"
    if (typeof msg.agent === "string") textParts.push(`[agent-switched] ${msg.agent}`)
  } else if (type === "model-switched") {
    role = "system"
    const m = (msg.model && typeof msg.model === "object" ? msg.model : {}) as Record<string, unknown>
    if (typeof m.providerID === "string" || typeof m.id === "string") {
      textParts.push(`[model-switched] ${m.providerID ?? ""}/${m.id ?? ""}`)
    }
  } else if (type === "location-switched") {
    role = "system"
    const loc = (msg.location && typeof msg.location === "object" ? msg.location : {}) as Record<string, unknown>
    if (typeof loc.directory === "string") textParts.push(`[location-switched] ${loc.directory}`)
  } else if (type === "idle") {
    role = "system"
    if (typeof msg.outcome === "string") textParts.push(`[idle] ${msg.outcome}`)
  } else {
    textParts.push(safeJson(msg).slice(0, 500))
  }

  return {
    role,
    agent,
    modelProvider,
    modelId,
    createdAt,
    completedAt,
    cost,
    tokensJson,
    textContent: textParts.join("\n").trim(),
    toolNames: Array.from(new Set(tools)).join(", "),
  }
}

type BlobCodec = "raw" | "zstd" | "deflate"

const ZSTD_LEVEL = 3
const MIN_COMPRESS_BYTES = 256
const BLOB_CACHE_MAX = 8192
const HAS_ZSTD = typeof zlib.zstdCompressSync === "function" && typeof zlib.zstdDecompressSync === "function"

function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex")
}

function encodeBlob(raw: string): { codec: BlobCodec; rawBytes: number; storedBytes: number; data: Buffer } {
  const rawBuf = Buffer.from(raw, "utf8")
  if (rawBuf.length >= MIN_COMPRESS_BYTES) {
    if (HAS_ZSTD) {
      const compressed = zlib.zstdCompressSync(rawBuf, {
        params: { [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL },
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

function decodeBlob(codec: string, data: Uint8Array | Buffer): string {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (codec === "zstd") {
    if (!HAS_ZSTD) {
      throw new Error("This runtime does not support zstd decompression (requires Node 22.15+/24+ or Bun with zstd).")
    }
    return zlib.zstdDecompressSync(buf).toString("utf8")
  }
  if (codec === "deflate") {
    return zlib.inflateRawSync(buf).toString("utf8")
  }
  return buf.toString("utf8")
}

function extractContextMessageText(m: unknown): string {
  if (!m || typeof m !== "object") return String(m ?? "")
  const r = m as Record<string, unknown>
  if (typeof r.text === "string") return r.text
  if (typeof r.content === "string") return r.content
  return safeJson(m).slice(0, 1000)
}

function extractSystemText(system: unknown[]): string {
  return system
    .map((part) => {
      if (typeof part === "string") return part
      if (part && typeof part === "object" && "text" in part && typeof (part as { text: unknown }).text === "string") {
        return (part as { text: string }).text
      }
      return safeJson(part)
    })
    .join("\n\n")
}

export class RewindDatabase {
  private db!: Database
  private _dbPath: string
  private blobIdCache = new Map<string, number>()

  constructor(dbPath: string) {
    this._dbPath = expandPath(dbPath)
    this.openAndMigrate(this._dbPath)
  }

  get dbPath(): string {
    return this._dbPath
  }

  private openAndMigrate(targetPath: string): void {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    this.db = new Database(targetPath, { create: true })
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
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

      CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_directory ON sessions(directory);
      CREATE INDEX IF NOT EXISTS idx_sessions_deleted ON sessions(deleted_in_opencode);

      CREATE TABLE IF NOT EXISTS messages (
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

      CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_id, seq);

      CREATE TABLE IF NOT EXISTS context_blobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hash TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        codec TEXT NOT NULL,
        raw_bytes INTEGER NOT NULL,
        stored_bytes INTEGER NOT NULL,
        data BLOB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS context_fts_indexed (
        session_id TEXT NOT NULL,
        blob_id INTEGER NOT NULL,
        PRIMARY KEY (session_id, blob_id)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS context_snapshots (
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

      CREATE INDEX IF NOT EXISTS idx_snapshots_session_time ON context_snapshots(session_id, captured_at DESC);

      CREATE TABLE IF NOT EXISTS session_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT,
        event_type TEXT NOT NULL,
        directory TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_events_session ON session_events(session_id, created_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        session_id UNINDEXED,
        message_id UNINDEXED,
        title,
        text_content,
        tool_names
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS context_fts USING fts5(
        session_id UNINDEXED,
        snapshot_id UNINDEXED,
        system_text,
        messages_text
      );
    `)

    this.ensureContextBlobColumns()
    this.db.query("INSERT INTO meta (key, value) VALUES ('schema_version', '2') ON CONFLICT(key) DO UPDATE SET value = '2'").run()
    this.db.query("INSERT OR IGNORE INTO meta (key, value) VALUES ('created_at', ?)").run(String(Date.now()))
  }

  private ensureContextBlobColumns(): void {
    const cols = this.db.query("PRAGMA table_info(context_snapshots)").all() as { name: string }[]
    const existing = new Set(cols.map((c) => c.name))
    const additions: Array<[string, string]> = [
      ["system_blob_id", "INTEGER"],
      ["tools_blob_id", "INTEGER"],
      ["message_blob_ids_json", "TEXT"],
      ["options_blob_id", "INTEGER"],
    ]
    for (const [name, type] of additions) {
      if (!existing.has(name)) {
        this.db.exec(`ALTER TABLE context_snapshots ADD COLUMN ${name} ${type}`)
      }
    }
  }

  private cacheBlobId(hash: string, id: number): void {
    if (this.blobIdCache.size >= BLOB_CACHE_MAX) {
      const oldest = this.blobIdCache.keys().next().value
      if (oldest !== undefined) this.blobIdCache.delete(oldest)
    }
    this.blobIdCache.set(hash, id)
  }

  private upsertBlob(kind: "system" | "tools" | "message" | "options", rawJson: string): number {
    const hash = sha256Hex(`${kind}|${rawJson}`)
    const cached = this.blobIdCache.get(hash)
    if (cached !== undefined) return cached

    const existing = this.db.query("SELECT id FROM context_blobs WHERE hash = ?").get(hash) as { id: number } | null
    if (existing) {
      this.cacheBlobId(hash, existing.id)
      return existing.id
    }

    const encoded = encodeBlob(rawJson)
    const res = this.db
      .query(
        `INSERT INTO context_blobs (hash, kind, codec, raw_bytes, stored_bytes, data)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(hash, kind, encoded.codec, encoded.rawBytes, encoded.storedBytes, encoded.data)
    const id = Number(res.lastInsertRowid)
    this.cacheBlobId(hash, id)
    return id
  }

  private loadBlobJson(blobId: number | null | undefined, fallbackJson: unknown, defaultJson: string): string {
    if (typeof blobId === "number" && Number.isFinite(blobId)) {
      const row = this.db.query("SELECT codec, data FROM context_blobs WHERE id = ?").get(blobId) as {
        codec: string
        data: Uint8Array
      } | null
      if (row) return decodeBlob(row.codec, row.data)
    }
    if (typeof fallbackJson === "string" && fallbackJson.length > 0) return fallbackJson
    return defaultJson
  }

  private loadBlobMessages(blobIdsJson: unknown, fallbackJson: unknown): unknown[] {
    if (typeof blobIdsJson === "string" && blobIdsJson.length > 0) {
      const ids = JSON.parse(blobIdsJson) as number[]
      if (ids.length === 0) return []
      const uniqueIds = Array.from(new Set(ids))
      const decoded = new Map<number, unknown>()
      const chunkSize = 500
      for (let i = 0; i < uniqueIds.length; i += chunkSize) {
        const chunk = uniqueIds.slice(i, i + chunkSize)
        const placeholders = chunk.map(() => "?").join(",")
        const rows = this.db
          .query(`SELECT id, codec, data FROM context_blobs WHERE id IN (${placeholders})`)
          .all(...chunk) as Array<{ id: number; codec: string; data: Uint8Array }>
        for (const row of rows) {
          decoded.set(Number(row.id), JSON.parse(decodeBlob(row.codec, row.data)))
        }
      }
      return ids.map((id) => decoded.get(id) ?? null)
    }
    if (typeof fallbackJson === "string" && fallbackJson.length > 0) {
      return JSON.parse(fallbackJson) as unknown[]
    }
    return []
  }

  close(): void {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);")
    } catch {
      // ignore
    }
    try {
      this.db.close()
    } catch {
      // ignore
    }
  }

  switchPath(newRawPath: string, migrate = true): { dbPath: string; migrated: boolean } {
    const nextPath = expandPath(newRawPath)
    if (nextPath === this._dbPath) {
      return { dbPath: this._dbPath, migrated: false }
    }

    const oldPath = this._dbPath
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);")
    } catch {
      // ignore
    }
    this.db.close()

    let migrated = false
    fs.mkdirSync(path.dirname(nextPath), { recursive: true })
    if (migrate && fs.existsSync(oldPath) && !fs.existsSync(nextPath)) {
      fs.copyFileSync(oldPath, nextPath)
      migrated = true
    }

    this.blobIdCache.clear()
    this._dbPath = nextPath
    this.openAndMigrate(nextPath)
    writeConfigPointer(nextPath)
    return { dbPath: nextPath, migrated }
  }

  recordEvent(sessionID: string | null, eventType: string, directory: string, payload: unknown): void {
    this.db
      .query(
        "INSERT INTO session_events (session_id, event_type, directory, created_at, payload_json) VALUES (?, ?, ?, ?, ?)",
      )
      .run(sessionID, eventType, directory, Date.now(), safeJson(payload))
  }

  markDeletedInOpenCode(sessionID: string): void {
    this.db
      .query("UPDATE sessions SET deleted_in_opencode = 1, last_synced_at = ? WHERE id = ?")
      .run(Date.now(), sessionID)
  }

  ensureSessionStub(sessionID: string, directory = "", agent = "", modelProvider = "", modelId = ""): void {
    const now = Date.now()
    const stubInfo = {
      id: sessionID,
      projectID: "",
      agent,
      model: modelProvider && modelId ? { providerID: modelProvider, id: modelId } : undefined,
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: now, updated: now },
      title: "Active session (pending sync)",
      location: { directory },
    }
    this.db
      .query(
        `INSERT OR IGNORE INTO sessions (
          id, project_id, title, directory, agent, model_provider, model_id,
          created_at, updated_at, last_synced_at, info_json
        ) VALUES (?, '', 'Active session (pending sync)', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionID, directory, agent, modelProvider, modelId, now, now, now, JSON.stringify(stubInfo))
  }

  syncSession(info: Record<string, unknown>, messages: Record<string, unknown>[]): number {
    const sessionID = String(info.id ?? "")
    if (!sessionID) return 0

    const time = (info.time && typeof info.time === "object" ? info.time : {}) as Record<string, unknown>
    const model = (info.model && typeof info.model === "object" ? info.model : {}) as Record<string, unknown>
    const tokens = (info.tokens && typeof info.tokens === "object" ? info.tokens : {}) as Record<string, unknown>
    const cache = (tokens.cache && typeof tokens.cache === "object" ? tokens.cache : {}) as Record<string, unknown>
    const location = (info.location && typeof info.location === "object" ? info.location : {}) as Record<
      string,
      unknown
    >

    const title = typeof info.title === "string" && info.title.trim() ? info.title.trim() : "Untitled session"
    const directory = typeof location.directory === "string" ? location.directory : ""
    const projectID = typeof info.projectID === "string" ? info.projectID : ""
    const parentID = typeof info.parentID === "string" ? info.parentID : null
    const agent = typeof info.agent === "string" ? info.agent : ""
    const modelProvider = typeof model.providerID === "string" ? model.providerID : ""
    const modelId = typeof model.id === "string" ? model.id : ""
    const modelVariant = typeof model.variant === "string" ? model.variant : ""
    const outcome = typeof info.outcome === "string" ? info.outcome : ""
    const cost = typeof info.cost === "number" ? info.cost : 0
    const tokensInput = typeof tokens.input === "number" ? tokens.input : 0
    const tokensOutput = typeof tokens.output === "number" ? tokens.output : 0
    const tokensReasoning = typeof tokens.reasoning === "number" ? tokens.reasoning : 0
    const tokensCacheRead = typeof cache.read === "number" ? cache.read : 0
    const tokensCacheWrite = typeof cache.write === "number" ? cache.write : 0
    const createdAt = typeof time.created === "number" ? time.created : Date.now()
    const updatedAt = typeof time.updated === "number" ? time.updated : createdAt
    const archivedAt = typeof time.archived === "number" ? time.archived : null
    const now = Date.now()

    const tx = this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO sessions (
            id, project_id, parent_id, title, directory, agent,
            model_provider, model_id, model_variant, outcome, cost,
            tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
            message_count, created_at, updated_at, archived_at, deleted_in_opencode, last_synced_at, info_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            project_id = excluded.project_id,
            parent_id = excluded.parent_id,
            title = excluded.title,
            directory = excluded.directory,
            agent = excluded.agent,
            model_provider = excluded.model_provider,
            model_id = excluded.model_id,
            model_variant = excluded.model_variant,
            outcome = excluded.outcome,
            cost = excluded.cost,
            tokens_input = excluded.tokens_input,
            tokens_output = excluded.tokens_output,
            tokens_reasoning = excluded.tokens_reasoning,
            tokens_cache_read = excluded.tokens_cache_read,
            tokens_cache_write = excluded.tokens_cache_write,
            message_count = excluded.message_count,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            archived_at = excluded.archived_at,
            deleted_in_opencode = 0,
            last_synced_at = excluded.last_synced_at,
            info_json = excluded.info_json`,
        )
        .run(
          sessionID,
          projectID,
          parentID,
          title,
          directory,
          agent,
          modelProvider,
          modelId,
          modelVariant,
          outcome,
          cost,
          tokensInput,
          tokensOutput,
          tokensReasoning,
          tokensCacheRead,
          tokensCacheWrite,
          messages.length,
          createdAt,
          updatedAt,
          archivedAt,
          now,
          safeJson(info),
        )

      this.db.query("DELETE FROM messages WHERE session_id = ?").run(sessionID)
      this.db.query("DELETE FROM messages_fts WHERE session_id = ?").run(sessionID)

      const insertMsg = this.db.query(
        `INSERT OR REPLACE INTO messages (
          id, session_id, seq, type, role, agent, model_provider, model_id,
          created_at, completed_at, cost, tokens_json, text_content, tool_names, raw_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const insertFts = this.db.query(
        "INSERT INTO messages_fts (session_id, message_id, title, text_content, tool_names) VALUES (?, ?, ?, ?, ?)",
      )

      messages.forEach((msg, seq) => {
        const msgID = typeof msg.id === "string" && msg.id ? msg.id : `${sessionID}#${seq}`
        const type = typeof msg.type === "string" ? msg.type : "unknown"
        const details = extractMessageDetails(msg)
        insertMsg.run(
          msgID,
          sessionID,
          seq,
          type,
          details.role,
          details.agent,
          details.modelProvider,
          details.modelId,
          details.createdAt,
          details.completedAt,
          details.cost,
          details.tokensJson,
          details.textContent,
          details.toolNames,
          safeJson(msg),
        )
        if (details.textContent || details.toolNames || seq === 0) {
          insertFts.run(sessionID, msgID, seq === 0 ? title : "", details.textContent, details.toolNames)
        }
      })
    })

    tx()
    return messages.length
  }

  recordContextSnapshot(input: ContextSnapshotInput): number | null {
    this.ensureSessionStub(
      input.sessionID,
      "",
      input.agent ?? "",
      input.modelProvider ?? "",
      input.modelId ?? "",
    )

    const systemJson = safeJson(input.system)
    const toolsSummary = Object.entries(input.tools ?? {}).map(([name, def]) => {
      const d = (def && typeof def === "object" ? def : {}) as Record<string, unknown>
      return {
        name,
        description: typeof d.description === "string" ? d.description : "",
        input: d.input ?? null,
      }
    })
    const toolsJson = safeJson(toolsSummary)
    const messagesJson = safeJson(input.messages)
    const optionsJson = safeJson(input.options ?? {})

    const contentHash = createHash("sha256")
      .update(input.hookKind)
      .update("|")
      .update(input.agent ?? "")
      .update("|")
      .update(input.modelProvider ?? "")
      .update("|")
      .update(input.modelId ?? "")
      .update("|")
      .update(systemJson)
      .update("|")
      .update(toolsJson)
      .update("|")
      .update(messagesJson)
      .digest("hex")

    const latest = this.db
      .query("SELECT content_hash FROM context_snapshots WHERE session_id = ? ORDER BY id DESC LIMIT 1")
      .get(input.sessionID) as { content_hash: string } | null

    if (latest && latest.content_hash === contentHash) {
      return null
    }

    const systemText = extractSystemText(input.system)
    const now = Date.now()
    const messagesArray = Array.isArray(input.messages) ? input.messages : []

    const tx = this.db.transaction(() => {
      const systemBlobId = this.upsertBlob("system", systemJson)
      const toolsBlobId = this.upsertBlob("tools", toolsJson)
      const optionsBlobId = this.upsertBlob("options", optionsJson)

      const messageBlobIds: number[] = []
      const uniqueNewMessageTexts: string[] = []
      const seenFtsCheck = this.db.query("SELECT 1 FROM context_fts_indexed WHERE session_id = ? AND blob_id = ?")
      const markFtsIndexed = this.db.query(
        "INSERT OR IGNORE INTO context_fts_indexed (session_id, blob_id) VALUES (?, ?)",
      )
      const checkedInTurn = new Set<number>()

      for (const msg of messagesArray) {
        const msgJson = safeJson(msg)
        const msgBlobId = this.upsertBlob("message", msgJson)
        messageBlobIds.push(msgBlobId)
        if (!checkedInTurn.has(msgBlobId)) {
          checkedInTurn.add(msgBlobId)
          if (!seenFtsCheck.get(input.sessionID, msgBlobId)) {
            markFtsIndexed.run(input.sessionID, msgBlobId)
            uniqueNewMessageTexts.push(extractContextMessageText(msg))
          }
        }
      }

      let ftsSystemText = ""
      if (!seenFtsCheck.get(input.sessionID, systemBlobId)) {
        markFtsIndexed.run(input.sessionID, systemBlobId)
        ftsSystemText = systemText
      }

      const res = this.db
        .query(
          `INSERT INTO context_snapshots (
            session_id, captured_at, hook_kind, agent, model_provider, model_id, model_variant,
            message_count, system_chars, tool_count, content_hash,
            system_json, tools_json, messages_json, options_json,
            system_blob_id, tools_blob_id, message_blob_ids_json, options_blob_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', NULL, ?, ?, ?, ?)`,
        )
        .run(
          input.sessionID,
          now,
          input.hookKind,
          input.agent ?? "",
          input.modelProvider ?? "",
          input.modelId ?? "",
          input.modelVariant ?? "",
          messagesArray.length,
          systemText.length,
          toolsSummary.length,
          contentHash,
          systemBlobId,
          toolsBlobId,
          JSON.stringify(messageBlobIds),
          optionsBlobId,
        )

      const snapshotID = Number(res.lastInsertRowid)
      const ftsMessagesText = uniqueNewMessageTexts.join("\n")
      if (ftsSystemText || ftsMessagesText) {
        this.db
          .query("INSERT INTO context_fts (session_id, snapshot_id, system_text, messages_text) VALUES (?, ?, ?, ?)")
          .run(input.sessionID, String(snapshotID), ftsSystemText, ftsMessagesText)
      }

      return snapshotID
    })

    return tx()
  }

  getStatus(): {
    dbPath: string
    defaultDbPath: string
    isCustomPath: boolean
    dbBytes: number
    sessions: number
    activeSessions: number
    deletedSessions: number
    messages: number
    contextSnapshots: number
    totalCost: number
    totalInputTokens: number
    totalOutputTokens: number
  } {
    let dbBytes = 0
    try {
      dbBytes = fs.statSync(this._dbPath).size
    } catch {
      dbBytes = 0
    }

    const row = this.db
      .query(
        `SELECT
          COUNT(*) AS sessions,
          SUM(CASE WHEN deleted_in_opencode = 0 THEN 1 ELSE 0 END) AS activeSessions,
          SUM(CASE WHEN deleted_in_opencode = 1 THEN 1 ELSE 0 END) AS deletedSessions,
          COALESCE(SUM(cost), 0) AS totalCost,
          COALESCE(SUM(tokens_input), 0) AS totalInputTokens,
          COALESCE(SUM(tokens_output), 0) AS totalOutputTokens
        FROM sessions`,
      )
      .get() as Record<string, number | null>

    const msgCount = (this.db.query("SELECT COUNT(*) AS c FROM messages").get() as { c: number }).c
    const snapCount = (this.db.query("SELECT COUNT(*) AS c FROM context_snapshots").get() as { c: number }).c

    return {
      dbPath: this._dbPath,
      defaultDbPath: DEFAULT_DB_PATH,
      isCustomPath: this._dbPath !== DEFAULT_DB_PATH,
      dbBytes,
      sessions: Number(row?.sessions ?? 0),
      activeSessions: Number(row?.activeSessions ?? 0),
      deletedSessions: Number(row?.deletedSessions ?? 0),
      messages: Number(msgCount ?? 0),
      contextSnapshots: Number(snapCount ?? 0),
      totalCost: Number(row?.totalCost ?? 0),
      totalInputTokens: Number(row?.totalInputTokens ?? 0),
      totalOutputTokens: Number(row?.totalOutputTokens ?? 0),
    }
  }

  listSessions(opts: {
    query?: string
    directory?: string
    includeDeleted?: boolean
    searchContext?: boolean
    limit?: number
    offset?: number
  }): { items: SessionSummaryRow[]; total: number } {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500)
    const offset = Math.max(opts.offset ?? 0, 0)
    const includeDeleted = opts.includeDeleted ?? true
    const ftsQuery = opts.query ? sanitizeFtsQuery(opts.query) : ""

    const conditions: string[] = []
    const params: (string | number)[] = []

    if (!includeDeleted) {
      conditions.push("s.deleted_in_opencode = 0")
    }
    if (opts.directory) {
      conditions.push("s.directory = ?")
      params.push(opts.directory)
    }

    if (ftsQuery) {
      const ftsTable = opts.searchContext ? "context_fts" : "messages_fts"
      const matchCols = opts.searchContext ? "system_text || ' ' || messages_text" : "text_content"
      const whereExtra = conditions.length > 0 ? `AND ${conditions.join(" AND ")}` : ""

      const countRow = this.db
        .query(
          `SELECT COUNT(DISTINCT s.id) AS total
           FROM sessions s
           JOIN ${ftsTable} f ON f.session_id = s.id
           WHERE ${ftsTable} MATCH ? ${whereExtra}`,
        )
        .get(ftsQuery, ...params) as { total: number }

      const rows = this.db
        .query(
          `SELECT
            s.*,
            (SELECT COUNT(*) FROM context_snapshots cs WHERE cs.session_id = s.id) AS snapshot_count,
            COALESCE(NULLIF(snippet(${ftsTable}, 3, '[', ']', '...', 18), ''), snippet(${ftsTable}, 2, '[', ']', '...', 18)) AS hit_snippet
           FROM sessions s
           JOIN (
             SELECT session_id, MIN(rowid) AS first_rowid
             FROM ${ftsTable}
             WHERE ${ftsTable} MATCH ?
             GROUP BY session_id
           ) hits ON hits.session_id = s.id
           JOIN ${ftsTable} ON ${ftsTable}.rowid = hits.first_rowid
           WHERE 1=1 ${whereExtra}
           ORDER BY s.updated_at DESC
           LIMIT ? OFFSET ?`,
        )
        .all(ftsQuery, ...params, limit, offset) as Record<string, unknown>[]

      return {
        items: rows.map((r) => this.mapSessionSummary(r, typeof r.hit_snippet === "string" ? r.hit_snippet : null)),
        total: Number(countRow?.total ?? 0),
      }
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
    const countRow = this.db
      .query(`SELECT COUNT(*) AS total FROM sessions s ${whereClause}`)
      .get(...params) as { total: number }

    const rows = this.db
      .query(
        `SELECT s.*,
          (SELECT COUNT(*) FROM context_snapshots cs WHERE cs.session_id = s.id) AS snapshot_count
         FROM sessions s
         ${whereClause}
         ORDER BY s.updated_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Record<string, unknown>[]

    return {
      items: rows.map((r) => this.mapSessionSummary(r, null)),
      total: Number(countRow?.total ?? 0),
    }
  }

  private mapSessionSummary(r: Record<string, unknown>, snippet: string | null): SessionSummaryRow {
    return {
      id: String(r.id),
      title: String(r.title ?? "Untitled session"),
      directory: String(r.directory ?? ""),
      agent: String(r.agent ?? ""),
      modelProvider: String(r.model_provider ?? ""),
      modelId: String(r.model_id ?? ""),
      outcome: String(r.outcome ?? ""),
      cost: Number(r.cost ?? 0),
      tokensInput: Number(r.tokens_input ?? 0),
      tokensOutput: Number(r.tokens_output ?? 0),
      messageCount: Number(r.message_count ?? 0),
      snapshotCount: Number(r.snapshot_count ?? 0),
      createdAt: Number(r.created_at ?? 0),
      updatedAt: Number(r.updated_at ?? 0),
      archivedAt: typeof r.archived_at === "number" ? r.archived_at : null,
      deletedInOpenCode: Number(r.deleted_in_opencode ?? 0) === 1,
      snippet,
    }
  }

  getSessionDetail(sessionID: string): {
    session: SessionSummaryRow
    messages: StoredMessageRow[]
    snapshots: StoredSnapshotSummary[]
    infoJson: string
  } | null {
    const sRow = this.db
      .query(
        `SELECT s.*,
          (SELECT COUNT(*) FROM context_snapshots cs WHERE cs.session_id = s.id) AS snapshot_count
         FROM sessions s WHERE s.id = ?`,
      )
      .get(sessionID) as Record<string, unknown> | null
    if (!sRow) return null

    const msgRows = this.db
      .query("SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC")
      .all(sessionID) as Record<string, unknown>[]

    const snapRows = this.db
      .query(
        `SELECT id, captured_at, hook_kind, agent, model_provider, model_id, message_count, system_chars, tool_count
         FROM context_snapshots
         WHERE session_id = ?
         ORDER BY id DESC`,
      )
      .all(sessionID) as Record<string, unknown>[]

    return {
      session: this.mapSessionSummary(sRow, null),
      messages: msgRows.map((m) => ({
        id: String(m.id),
        seq: Number(m.seq),
        type: String(m.type),
        role: String(m.role),
        agent: String(m.agent ?? ""),
        model: m.model_provider && m.model_id ? `${m.model_provider}/${m.model_id}` : "",
        createdAt: Number(m.created_at ?? 0),
        cost: Number(m.cost ?? 0),
        toolNames: String(m.tool_names ?? ""),
        preview: String(m.text_content ?? "").slice(0, 500),
      })),
      snapshots: snapRows.map((sn) => ({
        id: Number(sn.id),
        capturedAt: Number(sn.captured_at),
        hookKind: String(sn.hook_kind),
        agent: String(sn.agent ?? ""),
        model: sn.model_provider && sn.model_id ? `${sn.model_provider}/${sn.model_id}` : "",
        messageCount: Number(sn.message_count ?? 0),
        systemChars: Number(sn.system_chars ?? 0),
        toolCount: Number(sn.tool_count ?? 0),
      })),
      infoJson: String(sRow.info_json ?? "{}"),
    }
  }

  getSnapshotDetail(snapshotID: number): {
    id: number
    sessionID: string
    capturedAt: number
    hookKind: string
    agent: string
    model: string
    messageCount: number
    systemChars: number
    toolCount: number
    system: unknown[]
    tools: unknown[]
    messages: unknown[]
    options: Record<string, unknown>
  } | null {
    const row = this.db.query("SELECT * FROM context_snapshots WHERE id = ?").get(snapshotID) as Record<
      string,
      unknown
    > | null
    if (!row) return null

    return {
      id: Number(row.id),
      sessionID: String(row.session_id),
      capturedAt: Number(row.captured_at),
      hookKind: String(row.hook_kind),
      agent: String(row.agent ?? ""),
      model: row.model_provider && row.model_id ? `${row.model_provider}/${row.model_id}` : "",
      messageCount: Number(row.message_count ?? 0),
      systemChars: Number(row.system_chars ?? 0),
      toolCount: Number(row.tool_count ?? 0),
      system: JSON.parse(this.loadBlobJson(row.system_blob_id as number | null, row.system_json, "[]")),
      tools: JSON.parse(this.loadBlobJson(row.tools_blob_id as number | null, row.tools_json, "[]")),
      messages: this.loadBlobMessages(row.message_blob_ids_json, row.messages_json),
      options: JSON.parse(this.loadBlobJson(row.options_blob_id as number | null, row.options_json, "{}")),
    }
  }

  prepareTransferPayload(
    sessionID: string,
    opts: { asNew?: boolean; uptoSeq?: number; targetDirectory?: string } = {},
  ): {
    transfer: { info: Record<string, unknown>; messages: Record<string, unknown>[]; location?: Record<string, unknown> }
    targetSessionID: string
    title: string
    directory: string
    messageCount: number
  } | null {
    const sRow = this.db.query("SELECT * FROM sessions WHERE id = ?").get(sessionID) as Record<string, unknown> | null
    if (!sRow) return null

    const info = JSON.parse(String(sRow.info_json ?? "{}")) as Record<string, unknown>
    const msgQuery =
      typeof opts.uptoSeq === "number"
        ? "SELECT raw_json FROM messages WHERE session_id = ? AND seq <= ? ORDER BY seq ASC"
        : "SELECT raw_json FROM messages WHERE session_id = ? ORDER BY seq ASC"

    const msgRows = (
      typeof opts.uptoSeq === "number"
        ? this.db.query(msgQuery).all(sessionID, opts.uptoSeq)
        : this.db.query(msgQuery).all(sessionID)
    ) as { raw_json: string }[]

    let messages = msgRows.map((r) => JSON.parse(r.raw_json) as Record<string, unknown>)

    const makeNew = opts.asNew !== false || typeof opts.uptoSeq === "number"
    const suffix = randomBytes(4).toString("hex")
    const targetSessionID = makeNew ? `ses_rw_${Date.now().toString(36)}_${suffix}` : sessionID

    const origTitle = typeof info.title === "string" && info.title.trim() ? info.title.trim() : "Restored session"
    const title = makeNew
      ? typeof opts.uptoSeq === "number"
        ? `${origTitle} [Rewind @#${opts.uptoSeq + 1}]`
        : `${origTitle} [Rewind]`
      : origTitle

    const origLocation = (info.location && typeof info.location === "object" ? info.location : {}) as Record<
      string,
      unknown
    >
    const directory = opts.targetDirectory || String(origLocation.directory ?? sRow.directory ?? "")

    const now = Date.now()
    const origTime = (info.time && typeof info.time === "object" ? info.time : {}) as Record<string, unknown>
    const cleanTime: Record<string, unknown> = {
      created: typeof origTime.created === "number" ? origTime.created : now,
      updated: now,
    }

    const nextInfo: Record<string, unknown> = {
      ...info,
      id: targetSessionID,
      title,
      time: cleanTime,
      location: directory ? { ...origLocation, directory } : origLocation,
    }
    if (makeNew) {
      delete nextInfo.parentID
      delete nextInfo.fork
      delete nextInfo.revert
      messages = messages.map((m, idx) => ({
        ...m,
        id: `msg_rw_${suffix}_${idx}`,
      }))
    }

    return {
      transfer: {
        info: nextInfo,
        messages,
        ...(directory ? { location: { directory } } : {}),
      },
      targetSessionID,
      title,
      directory,
      messageCount: messages.length,
    }
  }

  getMarkdownTranscript(sessionID: string, uptoSeq?: number): string | null {
    const detail = this.getSessionDetail(sessionID)
    if (!detail) return null
    const { session, snapshots } = detail
    const rawRows = (
      typeof uptoSeq === "number"
        ? this.db
            .query("SELECT seq, raw_json FROM messages WHERE session_id = ? AND seq <= ? ORDER BY seq ASC")
            .all(sessionID, uptoSeq)
        : this.db
            .query("SELECT seq, raw_json FROM messages WHERE session_id = ? ORDER BY seq ASC")
            .all(sessionID)
    ) as { seq: number; raw_json: string }[]

    const lines: string[] = [
      `# ${session.title}`,
      "",
      `- **Session ID**: \`${session.id}\``,
      `- **Directory**: \`${session.directory || "(unknown)"}\``,
      `- **Agent / Model**: \`${session.agent || "-"}\` · \`${session.modelProvider}/${session.modelId}\``,
      `- **Created**: ${new Date(session.createdAt).toISOString()}`,
      `- **Updated**: ${new Date(session.updatedAt).toISOString()}`,
      `- **Status in OpenCode**: ${session.deletedInOpenCode ? "Deleted in OpenCode (preserved in Rewind)" : session.archivedAt ? "Archived" : "Active"}`,
      `- **Cost**: $${session.cost.toFixed(4)} | **Tokens**: ${session.tokensInput} in / ${session.tokensOutput} out`,
      `- **Context Snapshots Captured**: ${snapshots.length}`,
      "",
      "---",
      "",
    ]

    for (const r of rawRows) {
      const msg = JSON.parse(r.raw_json) as Record<string, unknown>
      const d = extractMessageDetails(msg)
      lines.push(`## #${r.seq + 1} · ${String(msg.type ?? d.role).toUpperCase()} (${new Date(d.createdAt).toISOString()})`)
      if (d.modelProvider || d.modelId) {
        lines.push(`_Model: ${d.modelProvider}/${d.modelId} · Agent: ${d.agent || "-"} · Cost: $${d.cost.toFixed(4)}_`)
      }
      lines.push("")
      lines.push(d.textContent || "_(empty)_")
      lines.push("")
    }

    if (snapshots.length > 0) {
      lines.push("---", "", "## Captured Context Snapshots", "")
      for (const sn of snapshots.slice(0, 20)) {
        lines.push(
          `- Snapshot \`#${sn.id}\` (${sn.hookKind}) @ ${new Date(sn.capturedAt).toISOString()}: ${sn.messageCount} msgs, ${sn.systemChars} system chars, ${sn.toolCount} tools (${sn.model || "-"})`,
        )
      }
    }

    return lines.join("\n")
  }

  getAnalytics(directory?: string): {
    summary: Record<string, unknown>
    byModel: Record<string, unknown>[]
    byDirectory: Record<string, unknown>[]
    topTools: { tool: string; messageCount: number }[]
  } {
    const dirFilter = directory ? "WHERE directory = ?" : ""
    const dirParams = directory ? [directory] : []

    const summary = this.db
      .query(
        `SELECT
          COUNT(*) AS total_sessions,
          SUM(CASE WHEN deleted_in_opencode = 1 THEN 1 ELSE 0 END) AS deleted_sessions,
          SUM(CASE WHEN archived_at IS NOT NULL THEN 1 ELSE 0 END) AS archived_sessions,
          COALESCE(SUM(message_count), 0) AS total_messages,
          COALESCE(SUM(cost), 0) AS total_cost,
          COALESCE(SUM(tokens_input), 0) AS total_tokens_input,
          COALESCE(SUM(tokens_output), 0) AS total_tokens_output,
          COALESCE(SUM(tokens_reasoning), 0) AS total_tokens_reasoning
        FROM sessions ${dirFilter}`,
      )
      .get(...dirParams) as Record<string, unknown>

    const byModel = this.db
      .query(
        `SELECT
          model_provider || '/' || model_id AS model,
          COUNT(*) AS sessions,
          COALESCE(SUM(cost), 0) AS cost,
          COALESCE(SUM(tokens_input), 0) AS tokens_input,
          COALESCE(SUM(tokens_output), 0) AS tokens_output
        FROM sessions ${dirFilter}
        GROUP BY model_provider, model_id
        ORDER BY cost DESC, sessions DESC
        LIMIT 20`,
      )
      .all(...dirParams) as Record<string, unknown>[]

    const byDirectory = this.db
      .query(
        `SELECT
          directory,
          COUNT(*) AS sessions,
          COALESCE(SUM(cost), 0) AS cost,
          MAX(updated_at) AS last_updated_at
        FROM sessions
        GROUP BY directory
        ORDER BY last_updated_at DESC
        LIMIT 20`,
      )
      .all() as Record<string, unknown>[]

    const toolRows = this.db
      .query(
        directory
          ? `SELECT m.tool_names FROM messages m JOIN sessions s ON s.id = m.session_id WHERE s.directory = ? AND m.tool_names != ''`
          : `SELECT tool_names FROM messages WHERE tool_names != ''`,
      )
      .all(...dirParams) as { tool_names: string }[]

    const toolCounts = new Map<string, number>()
    for (const r of toolRows) {
      for (const name of r.tool_names.split(",").map((s) => s.trim()).filter(Boolean)) {
        toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1)
      }
    }
    const topTools = Array.from(toolCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([tool, messageCount]) => ({ tool, messageCount }))

    return { summary, byModel, byDirectory, topTools }
  }

  runReadOnlyQuery(sql: string): Record<string, unknown>[] {
    const cleaned = sql.trim().replace(/;+\s*$/, "")
    if (!/^(SELECT|WITH|EXPLAIN|PRAGMA)\b/i.test(cleaned)) {
      throw new Error("Only read-only SELECT, WITH, EXPLAIN, or PRAGMA queries are allowed.")
    }
    if (/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|DETACH|VACUUM|REINDEX)\b/i.test(cleaned)) {
      throw new Error("Mutating SQL keywords are not permitted in rewind_stats SQL queries.")
    }
    if (cleaned.includes(";")) {
      throw new Error("Multiple SQL statements are not permitted.")
    }
    const ro = new Database(this._dbPath, { readonly: true })
    try {
      return ro.query(cleaned).all() as Record<string, unknown>[]
    } finally {
      ro.close()
    }
  }
}
