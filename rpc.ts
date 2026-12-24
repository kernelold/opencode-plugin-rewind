import { Rpc } from "@opencode/plugin/rpc"

const SessionSummarySchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    directory: { type: "string" },
    agent: { type: "string" },
    modelProvider: { type: "string" },
    modelId: { type: "string" },
    outcome: { type: "string" },
    cost: { type: "number" },
    tokensInput: { type: "number" },
    tokensOutput: { type: "number" },
    messageCount: { type: "number" },
    snapshotCount: { type: "number" },
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
    archivedAt: { type: ["number", "null"] },
    deletedInOpenCode: { type: "boolean" },
    snippet: { type: ["string", "null"] },
  },
  required: [
    "id",
    "title",
    "directory",
    "agent",
    "modelProvider",
    "modelId",
    "outcome",
    "cost",
    "tokensInput",
    "tokensOutput",
    "messageCount",
    "snapshotCount",
    "createdAt",
    "updatedAt",
    "archivedAt",
    "deletedInOpenCode",
    "snippet",
  ],
  additionalProperties: false,
} as const

export const RewindRpc = Rpc.define({
  id: "rewind",
  methods: {
    status: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          dbPath: { type: "string" },
          defaultDbPath: { type: "string" },
          isCustomPath: { type: "boolean" },
          dbBytes: { type: "number" },
          sessions: { type: "number" },
          activeSessions: { type: "number" },
          deletedSessions: { type: "number" },
          messages: { type: "number" },
          contextSnapshots: { type: "number" },
          totalCost: { type: "number" },
          totalInputTokens: { type: "number" },
          totalOutputTokens: { type: "number" },
        },
        required: [
          "dbPath",
          "defaultDbPath",
          "isCustomPath",
          "dbBytes",
          "sessions",
          "activeSessions",
          "deletedSessions",
          "messages",
          "contextSnapshots",
          "totalCost",
          "totalInputTokens",
          "totalOutputTokens",
        ],
        additionalProperties: false,
      },
      errors: {
        db_error: {
          type: "object",
          properties: { detail: { type: "string" } },
          required: ["detail"],
          additionalProperties: false,
        },
      },
    },
    setDbPath: {
      input: {
        type: "object",
        properties: {
          dbPath: { type: ["string", "null"] },
          migrate: { type: "boolean" },
        },
        required: ["dbPath"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          dbPath: { type: "string" },
          migrated: { type: "boolean" },
          sessions: { type: "number" },
        },
        required: ["dbPath", "migrated", "sessions"],
        additionalProperties: false,
      },
      errors: {
        db_error: {
          type: "object",
          properties: { detail: { type: "string" } },
          required: ["detail"],
          additionalProperties: false,
        },
      },
    },
    syncNow: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          syncedSessions: { type: "number" },
          syncedMessages: { type: "number" },
        },
        required: ["syncedSessions", "syncedMessages"],
        additionalProperties: false,
      },
      errors: {
        sync_error: {
          type: "object",
          properties: { detail: { type: "string" } },
          required: ["detail"],
          additionalProperties: false,
        },
      },
    },
    listSessions: {
      input: {
        type: "object",
        properties: {
          query: { type: "string" },
          directory: { type: "string" },
          includeDeleted: { type: "boolean" },
          limit: { type: "number" },
          offset: { type: "number" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          items: { type: "array", items: SessionSummarySchema },
          total: { type: "number" },
        },
        required: ["items", "total"],
        additionalProperties: false,
      },
      errors: {
        db_error: {
          type: "object",
          properties: { detail: { type: "string" } },
          required: ["detail"],
          additionalProperties: false,
        },
      },
    },
    getSession: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          session: SessionSummarySchema,
          messages: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                seq: { type: "number" },
                type: { type: "string" },
                role: { type: "string" },
                agent: { type: "string" },
                model: { type: "string" },
                createdAt: { type: "number" },
                cost: { type: "number" },
                toolNames: { type: "string" },
                preview: { type: "string" },
              },
              required: ["id", "seq", "type", "role", "agent", "model", "createdAt", "cost", "toolNames", "preview"],
              additionalProperties: false,
            },
          },
          snapshots: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "number" },
                capturedAt: { type: "number" },
                hookKind: { type: "string" },
                agent: { type: "string" },
                model: { type: "string" },
                messageCount: { type: "number" },
                systemChars: { type: "number" },
                toolCount: { type: "number" },
              },
              required: [
                "id",
                "capturedAt",
                "hookKind",
                "agent",
                "model",
                "messageCount",
                "systemChars",
                "toolCount",
              ],
              additionalProperties: false,
            },
          },
        },
        required: ["session", "messages", "snapshots"],
        additionalProperties: false,
      },
      errors: {
        not_found: {
          type: "object",
          properties: { sessionID: { type: "string" } },
          required: ["sessionID"],
          additionalProperties: false,
        },
      },
    },
    prepareRestore: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          asNew: { type: "boolean" },
          uptoSeq: { type: "number" },
          targetDirectory: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          transferJson: { type: "string" },
          targetSessionID: { type: "string" },
          title: { type: "string" },
          directory: { type: "string" },
          messageCount: { type: "number" },
        },
        required: ["transferJson", "targetSessionID", "title", "directory", "messageCount"],
        additionalProperties: false,
      },
      errors: {
        not_found: {
          type: "object",
          properties: { sessionID: { type: "string" } },
          required: ["sessionID"],
          additionalProperties: false,
        },
      },
    },
    restoreSession: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          asNew: { type: "boolean" },
          uptoSeq: { type: "number" },
          targetDirectory: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          method: { type: "string" },
          messageCount: { type: "number" },
        },
        required: ["sessionID", "method", "messageCount"],
        additionalProperties: false,
      },
      errors: {
        not_found: {
          type: "object",
          properties: { sessionID: { type: "string" } },
          required: ["sessionID"],
          additionalProperties: false,
        },
        restore_failed: {
          type: "object",
          properties: { detail: { type: "string" } },
          required: ["detail"],
          additionalProperties: false,
        },
      },
    },
    exportSession: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          format: { type: "string", enum: ["json", "markdown"] },
          outputPath: { type: "string" },
        },
        required: ["sessionID", "format"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          path: { type: "string" },
          bytes: { type: "number" },
        },
        required: ["path", "bytes"],
        additionalProperties: false,
      },
      errors: {
        not_found: {
          type: "object",
          properties: { sessionID: { type: "string" } },
          required: ["sessionID"],
          additionalProperties: false,
        },
        export_failed: {
          type: "object",
          properties: { detail: { type: "string" } },
          required: ["detail"],
          additionalProperties: false,
        },
      },
    },
  },
  events: {
    configChanged: {
      schema: {
        type: "object",
        properties: { dbPath: { type: "string" } },
        required: ["dbPath"],
        additionalProperties: false,
      },
    },
    synced: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          messageCount: { type: "number" },
        },
        required: ["sessionID", "messageCount"],
        additionalProperties: false,
      },
    },
  },
})
