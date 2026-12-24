# OpenCode Rewind Plugin

An independent SQLite3 session archive, LLM context recorder, and session rewind/analysis toolkit for **OpenCode V2**.

It runs globally across all workspaces, automatically mirrors sessions and transcripts into an independent SQLite3 database (surviving session closure, archiving, or deletion in OpenCode), captures exact per-turn LLM context snapshots (`system` instructions, tools, model options, and messages), and lets you browse, search, analyze, and restore/rewind sessions from the OpenCode TUI, via agent tools, or from a standalone Node.js CLI.

---

## Installed Files

- **Plugin directory**: `~/.config/opencode/plugins/rewind/`
  - `index.ts` — OpenCode V2 server plugin (`Plugin.define({ id: "rewind" })`): live event subscriber, `context`/`compaction` hooks, 5 agent tools, and RPC server.
  - `tui.ts` — OpenCode V2 TUI plugin (`Plugin.define({ id: "rewind.tui" })`): slash/palette commands (`/rewind`, `/rewind-config`, `/rewind-sync`) and interactive dialogs.
  - `rpc.ts` — Shared typed RPC contract (`RewindRpc`).
  - `db.ts` — Independent SQLite3 + FTS5 layer (`bun:sqlite`).
  - `cli.mjs` — Standalone zero-dependency Node.js CLI (`node:sqlite`).
- **Global OpenCode config**: `~/.config/opencode/opencode.json` (`"./plugins/rewind"` registered under `"plugins"`).
- **Default SQLite DB**: `~/.local/share/opencode-rewind/rewind.db` (configurable from the TUI).
- **DB path pointer (for standalone CLI discovery)**: `~/.local/share/opencode-rewind/config.json`.

---

## TUI Usage

OpenCode exposes these commands in both the slash menu (`/`) and the command palette (`Ctrl+P`):

### `/rewind` (alias `/rw`)
Browse, search, inspect, export, and restore archived sessions.

- Optional inline filter: `/rewind <keywords>` (e.g., `/rewind terraform` or `/rewind sync`)
- Special shortcuts: `/rewind config`, `/rewind sync`
- Picker footer bindings:
  - **`Ctrl+F`** — Full-text search (FTS5) across all message transcripts and captured prompts
  - **`Ctrl+S`** — Sync sessions in the current workspace into SQLite immediately
  - **`Ctrl+D`** — Open SQLite database path configuration
- Selecting a session opens actions:
  1. **Restore & open as new session** — Imports the full saved transcript into a new OpenCode session and opens it.
  2. **Rewind to a specific turn...** — Choose any earlier user/assistant message and restore history only up to that turn in a new OpenCode session.
  3. **Inspect session & context snapshots** — View metadata, token/cost summary, and captured LLM context snapshots.
  4. **Export transcript to Markdown** — Saves readable Markdown + context summary to `/tmp/opencode/rewind-<sessionID>.md`.
  5. **Export full archive to JSON** — Saves import-ready JSON + full context snapshots to `/tmp/opencode/rewind-<sessionID>.json`.

### `/rewind-config`
Configure the independent SQLite3 database location interactively from the TUI:
- **Set custom SQLite DB path...** — Enter any path (supports `~/` and `$HOME/`), with a prompt to copy/migrate existing Rewind data if the target file does not exist yet.
- **Reset to default DB path** — Switch back to `~/.local/share/opencode-rewind/rewind.db`.
- **Sync current workspace sessions now** — Backfill/refresh sessions in the active directory.
- **View database & token statistics** — Show DB size, active vs. deleted session counts, message count, context snapshot count, total cost, and token totals.

> You can also pre-set a fallback path in `~/.config/opencode/opencode.json` using plugin options (note: paths changed via `/rewind-config` in the TUI are persisted in OpenCode plugin storage and take precedence):
> ```jsonc
> {
>   "package": "./plugins/rewind",
>   "options": {
>     "dbPath": "~/Documents/opencode-rewind.db"
>   }
> }
> ```

### `/rewind-sync`
Immediately syncs sessions in the current directory to the configured SQLite database.

---

## Agent Analysis Tools (In-Chat)

The plugin registers five tools directly usable by the OpenCode agent so you can analyze past sessions in natural language:

| Tool | Purpose |
| --- | --- |
| `rewind_search` | Full-text search across archived transcripts (`messages_fts`) or captured LLM prompts/system instructions (`context_fts`), including sessions deleted in OpenCode. |
| `rewind_get_session` | Read session metadata, ordered message previews, tool calls, cost/tokens, and the list of `context_snapshots` IDs for a `sessionID`. |
| `rewind_inspect_context` | Inspect a specific `snapshotID` captured from the `context` or `compaction` hook (system prompt blocks, available tools, model options, and optionally full tool schemas or raw messages). |
| `rewind_stats` | Aggregate usage/cost/model/directory/tool statistics, or run read-only `SELECT` / `WITH` / `EXPLAIN` / `PRAGMA` SQL queries against the Rewind SQLite DB. |
| `rewind_restore` | Restore an archived/deleted session (or rewind up to `uptoSeq`) into a new runnable OpenCode session. |

Example prompts you can ask OpenCode:
- *"Search my past sessions for why the Atlantis plan failed last week."*
- *"Show my cost and token breakdown by model and project using rewind_stats."*
- *"Inspect context snapshot #71 from session `ses_...` and tell me which system instructions were loaded."*
- *"Run a read-only SQL query via rewind_stats to find my 10 most expensive sessions."*

---

## Standalone CLI Usage (`cli.mjs`)

Use `cli.mjs` outside OpenCode (requires Node.js 22.5+ with built-in `node:sqlite`; tested on Node v24.22.3, zero npm dependencies). It automatically resolves the active DB path configured via `/rewind-config`, or accepts `--db <path>` / `REWIND_DB`:

```bash
# Show active DB path, file size, and archive totals
node ~/.config/opencode/plugins/rewind/cli.mjs status

# List recent sessions (--dir and --deleted filters optional)
node ~/.config/opencode/plugins/rewind/cli.mjs list --limit 20
node ~/.config/opencode/plugins/rewind/cli.mjs list --deleted

# Full-text search transcripts (or add --context to search system prompts & context snapshots)
node ~/.config/opencode/plugins/rewind/cli.mjs search "kubernetes"
node ~/.config/opencode/plugins/rewind/cli.mjs search "mcp_instructions" --context

# Print a session transcript (--full omits truncation; --json prints raw rows)
node ~/.config/opencode/plugins/rewind/cli.mjs show <sessionID>
node ~/.config/opencode/plugins/rewind/cli.mjs show <sessionID> --full

# List or inspect captured LLM context snapshots
node ~/.config/opencode/plugins/rewind/cli.mjs context <sessionID>
node ~/.config/opencode/plugins/rewind/cli.mjs context <sessionID> --snapshot <id> --system --tools
node ~/.config/opencode/plugins/rewind/cli.mjs context <sessionID> --snapshot <id> --messages

# Aggregate cost, model, and directory analytics
node ~/.config/opencode/plugins/rewind/cli.mjs stats

# Run any read-only SQL query directly
node ~/.config/opencode/plugins/rewind/cli.mjs sql "SELECT id, title, message_count, ROUND(cost, 3) AS cost FROM sessions ORDER BY cost DESC LIMIT 10"

# Export to Markdown or JSON
node ~/.config/opencode/plugins/rewind/cli.mjs export <sessionID> --format md --out /tmp/opencode/session.md
node ~/.config/opencode/plugins/rewind/cli.mjs export <sessionID> --format json --out /tmp/opencode/session.json
```

Optional shell alias (add to `~/.bashrc` or `~/.zshrc`):
```bash
alias opencode-rewind="node ~/.config/opencode/plugins/rewind/cli.mjs"
```

---

## SQLite3 Database Schema

| Table | Contents |
| --- | --- |
| `sessions` | Session metadata (`id`, `title`, `directory`, `agent`, `model_*`, `outcome`, `cost`, token counters, `created_at`, `updated_at`, `archived_at`, `deleted_in_opencode`, `info_json`). |
| `messages` | Ordered transcript messages per session (`seq`, `type`, `role`, `agent`, `model_*`, `cost`, `tokens_json`, `text_content`, `tool_names`, `raw_json`). |
| `context_snapshots` | Deduplicated per-turn LLM request metadata captured at `context` / `compaction` hooks (`hook_kind`, `agent`, `model_*`, `system_chars`, `tool_count`, `message_count`, `system_blob_id`, `tools_blob_id`, `message_blob_ids_json`, `options_blob_id`). Legacy inline `*_json` columns remain readable for pre-v2 rows. |
| `context_blobs` | Content-addressed, `zstd`-compressed (level 3; `raw` below 256 B) store for unique `system`, `tools`, `options`, and individual `message` JSON payloads referenced by `context_snapshots`. |
| `context_fts_indexed` | Tracks which `(session_id, blob_id)` pairs have already been indexed in `context_fts` so repeated system prompts and cumulative messages are indexed once per session. |
| `session_events` | Lifecycle audit log (`session.created`, `session.renamed`, `session.archived`, `session.deleted`, `session.execution.*`, `session.compaction.ended`, `session.usage.updated`, etc.). |
| `messages_fts` | FTS5 full-text index over session titles, message text, tool calls/outputs, and tool names. |
| `context_fts` | Deduplicated FTS5 full-text index over captured system instructions and model context messages. |

### Compacting an Existing v1 Database (`compact.mjs`)

To migrate/compact an older database into a new v2 file (opens the source read-only inside a consistent WAL snapshot):

```bash
node ~/.config/opencode/plugins/rewind/compact.mjs --src /path/to/rewind.db --out /path/to/rewind.db.compact
```

---

## Notes & Behavior

- **Deleted sessions stay preserved**: If you delete a session in OpenCode (`session.deleted`), Rewind sets `deleted_in_opencode = 1` and keeps all messages, events, and context snapshots intact.
- **Snapshot deduplication**: `context_snapshots` hashes the assembled `(hook_kind, agent, model, system, tools, messages)` payload and skips duplicate consecutive writes, recording a new snapshot whenever context changes.
- **OpenCode native DB**: OpenCode also persists sessions internally in `~/.local/share/opencode/opencode.db` (manageable via `opencode session list` / `export` / `import`). Rewind operates completely independently so your archive and context history remain safe across OpenCode upgrades, DB resets, or deletions.
