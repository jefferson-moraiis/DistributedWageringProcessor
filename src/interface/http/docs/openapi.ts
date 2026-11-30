import { Permission } from "../../../application/auth/principal";
import { FAILURE_CODES } from "../../../domain/wagering/failure-code";
import { EXTERNAL_KINDS, WagerTransactionStatus } from "../../../domain/wagering/wager-transaction";

/**
 * OpenAPI 3.1 description of the HTTP API, served at GET /openapi.json and
 * rendered by Scalar at GET /docs. Enums come from the domain so the document
 * cannot drift from the code (kinds, statuses, failure codes).
 */
const money = {
  type: "object",
  required: ["amount", "currency"],
  additionalProperties: false,
  properties: {
    amount: {
      type: "string",
      pattern: "^(0|[1-9]\\d*)(\\.\\d{1,2})?$",
      description: "Decimal string, at most 2 decimals. Never a JSON number.",
      examples: ["25.00"],
    },
    currency: { type: "string", pattern: "^[A-Z]{3}$", description: "ISO-4217", examples: ["BRL"] },
  },
} as const;

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown, example?: unknown) => ({
  "application/json": example === undefined ? { schema } : { schema, example },
});
const errorResponse = (description: string, code: string, retryable = false) => ({
  description,
  content: json(ref("Error"), {
    error: { code, message: "…", retryable },
    requestId: "01a228cf-68b0-7639-9237-91c7b36c56c2",
    correlationId: "01a228cf-68b0-7639-9237-91c7b36c56c2",
  }),
});
const walletIdParam = {
  name: "walletId",
  in: "path",
  required: true,
  schema: { type: "string", format: "uuid" },
};
const traceHeaders = [
  {
    name: "X-Request-Id",
    in: "header",
    required: false,
    description:
      "End-to-end id of this request: in every log line, stored on the transaction and carried by every event it causes. Generated (UUIDv7) when absent and always echoed in the response.",
    schema: { type: "string", maxLength: 128 },
  },
  {
    name: "X-Correlation-Id",
    in: "header",
    required: false,
    description: "Caller-level chain id, propagated to logs and events. Defaults to the request id; echoed in the response.",
    schema: { type: "string", maxLength: 128 },
  },
];

const OPERATION_SCOPES: Record<string, Record<string, readonly Permission[]>> = {
  "/wallets": { post: [Permission.CreateWallets] },
  "/wallets/{walletId}": { get: [Permission.ReadWallets] },
  "/wallets/{walletId}/ledger": { get: [Permission.ReadWallets] },
  "/wallets/{walletId}/reconciliation": { post: [Permission.ReconcileWallets] },
  "/wagering/transactions": { get: [Permission.ReadOwnWagers, Permission.AuditWagers], post: [Permission.SubmitWagers] },
  "/wagering/transactions/{transactionId}": { get: [Permission.ReadOwnWagers, Permission.AuditWagers] },
  "/providers/{providerId}/wagering/transactions/{externalTransactionId}": { get: [Permission.ReadOwnWagers, Permission.AuditWagers] },
  "/metrics": { get: [Permission.ReadMetrics] },
};

const authResponses = {
  "401": errorResponse("Missing, malformed, expired or otherwise invalid access token", "INVALID_TOKEN"),
  "403": errorResponse("The token lacks the scope, or the caller cannot act for this provider", "INSUFFICIENT_SCOPE"),
};

function secured<T extends { paths: Record<string, Record<string, { responses: Record<string, unknown>; description?: string }>> }>(doc: T): T {
  for (const [path, operations] of Object.entries(doc.paths)) {
    for (const [method, operation] of Object.entries(operations)) {
      const scopes = OPERATION_SCOPES[path]?.[method];
      const target = operation as Record<string, unknown> & { responses: Record<string, unknown> };
      if (!scopes) {
        target.security = [];
        continue;
      }
      target.security = scopes.map((scope) => ({ clientCredentials: [scope] }));
      const note = scopes.length > 1 ? `Requires one of: ${scopes.map((s) => `\`${s}\``).join(", ")}.` : `Requires \`${scopes[0]}\`.`;
      target.description = target.description ? `${target.description}\n\n${note}` : note;
      target.responses = {
        ...target.responses,
        ...authResponses,
        ...(target.responses["503"] ? {} : { "503": errorResponse("Signing keys cannot be fetched right now", "AUTH_UNAVAILABLE", true) }),
      };
    }
  }
  return doc;
}

const scopeDescriptions: Record<Permission, string> = {
  [Permission.SubmitWagers]: "Submit wager transactions as the provider in the token",
  [Permission.ReadOwnWagers]: "Read the provider's own wager transactions",
  [Permission.AuditWagers]: "Read wager transactions of every provider",
  [Permission.CreateWallets]: "Open wallets",
  [Permission.FundOpeningBalance]: "Open wallets with a positive initial balance (with wallets:create)",
  [Permission.ReadWallets]: "Read wallets and ledgers",
  [Permission.ReconcileWallets]: "Reconcile wallets against their ledgers",
  [Permission.ReadMetrics]: "Scrape Prometheus metrics",
};

export const openApiDocument = secured({
  openapi: "3.1.0",
  info: {
    title: "Distributed Wagering Processor",
    version: "1.0.0",
    description: [
      "Financial service for wagering transactions (BET → WIN | LOSS | REFUND | ROLLBACK) from multiple game providers.",
      "",
      "**Status contract** (same meaning on every endpoint):",
      "",
      "| Status | Meaning | Resend? |",
      "|---|---|---|",
      "| 201 | created / newly PROCESSED | — |",
      "| 200 | read / idempotent replay (`Idempotent-Replayed: true`) | — |",
      "| 202 | accepted, waiting for the referenced transaction (`PENDING_REFERENCE`) | poll |",
      "| 400 | invalid payload | no, fix it |",
      "| 404 | not found | no |",
      "| 409 | idempotency conflict / duplicate wallet | no |",
      "| 422 | business rejection (`REJECTED` + `failureCode`) | no; a replay returns the same 422 |",
      "| 500 | `FAILED` / unexpected | not with the same key |",
      "| 503 | transient infrastructure failure (`Retry-After`) | **yes, same Idempotency-Key** |",
      "",
      "**Tracking a request.** Every response carries `X-Request-Id`. A transaction is stored as `PENDING` as soon as it is received, before it is applied; if the request is interrupted, it stays visible (`GET /wagering/transactions?requestId=…`) until a retry with the same `Idempotency-Key` or the stalled-transaction worker finishes it.",
      "",
      "**Authentication.** Business endpoints take an OAuth 2.0 access token (`Authorization: Bearer …`) issued by the identity provider with the client credentials grant. Each operation lists the scope it needs; a provider acts only as the `providerId` in its token. `/health/*`, `/docs` and `/openapi.json` are open. 401 = missing or invalid token, 403 = valid token without permission for this operation or resource, 503 `AUTH_UNAVAILABLE` = signing keys cannot be fetched right now (retry).",
    ].join("\n"),
  },
  servers: [{ url: "/", description: "This instance (or the nginx load balancer)" }],
  tags: [
    { name: "Wallets", description: "Wallets, ledger and reconciliation" },
    { name: "Wagering", description: "Submitting and querying wager transactions" },
    { name: "Operations", description: "Health checks (open) and metrics (metrics:read)" },
  ],
  paths: {
    "/wallets": {
      post: {
        tags: ["Wallets"],
        summary: "Open a wallet",
        description:
          "A positive initial balance becomes an internal OPENING transaction with its CREDIT ledger entry, in the same SQL transaction. One wallet per (playerId, currency). A positive initial balance also requires `wallets:fund`.",
        parameters: traceHeaders,
        requestBody: {
          required: true,
          content: json(ref("CreateWalletRequest"), {
            playerId: "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
            initialBalance: { amount: "1000.00", currency: "BRL" },
          }),
        },
        responses: {
          "201": { description: "Wallet created", content: json(ref("Wallet")) },
          "400": errorResponse("Invalid payload or money", "INVALID_MONEY"),
          "409": errorResponse("This player already has a wallet in this currency", "WALLET_ALREADY_EXISTS"),
          "503": errorResponse("Temporarily unavailable", "DATABASE_UNAVAILABLE", true),
        },
      },
    },
    "/wallets/{walletId}": {
      get: {
        tags: ["Wallets"],
        summary: "Get a wallet",
        parameters: [walletIdParam],
        responses: {
          "200": { description: "Wallet", content: json(ref("Wallet")) },
          "400": errorResponse("walletId is not a UUID", "INVALID_PAYLOAD"),
          "404": errorResponse("Unknown wallet", "WALLET_NOT_FOUND"),
        },
      },
    },
    "/wallets/{walletId}/ledger": {
      get: {
        tags: ["Wallets"],
        summary: "List ledger entries",
        description: "Ascending by wallet version. The cursor is opaque and stable (entries are immutable).",
        parameters: [
          walletIdParam,
          { name: "cursor", in: "query", required: false, schema: { type: "string" }, description: "`nextCursor` of the previous page" },
          { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 200, default: 50 } },
        ],
        responses: {
          "200": { description: "One page", content: json(ref("LedgerPage")) },
          "400": errorResponse("Invalid cursor or limit", "INVALID_PAYLOAD"),
          "404": errorResponse("Unknown wallet", "WALLET_NOT_FOUND"),
        },
      },
    },
    "/wallets/{walletId}/reconciliation": {
      post: {
        tags: ["Wallets"],
        summary: "Reconcile balance with the ledger",
        description:
          "Rebuilds the balance from the ledger in one snapshot and compares it with the stored balance. Divergences are logged, counted and reported — never corrected.",
        parameters: [walletIdParam],
        responses: {
          "200": { description: "Report", content: json(ref("Reconciliation")) },
          "404": errorResponse("Unknown wallet", "WALLET_NOT_FOUND"),
        },
      },
    },
    "/wagering/transactions": {
      get: {
        tags: ["Wagering"],
        summary: "Find the transactions created by a request",
        description:
          "Troubleshooting by request id (the `X-Request-Id` of the submission, or the SQS messageId). A `PENDING` item is a request that was received but not applied yet.",
        parameters: [{ name: "requestId", in: "query", required: true, schema: { type: "string", maxLength: 128 } }],
        responses: {
          "200": {
            description: "Matching transactions (empty when the request never got past validation)",
            content: json({ type: "object", properties: { items: { type: "array", items: ref("Transaction") } } }),
          },
          "400": errorResponse("Missing or invalid requestId", "INVALID_PAYLOAD"),
        },
      },
      post: {
        tags: ["Wagering"],
        summary: "Submit a wager transaction",
        description: [
          "Same use case as the SQS consumer. The `Idempotency-Key` header is the source of truth:",
          "",
          "- same key + same payload → the original result with `idempotentReplay: true` (balance as observed at that time);",
          "- same key + different payload → **409**, never a replay.",
          "",
          "`payloadHash` = SHA-256 of the canonical JSON (sorted keys, no whitespace) of the business fields, with the amount normalized.",
          "",
          "REFUND / ROLLBACK need `referenceExternalTransactionId`; when the reference has not arrived yet the transaction is parked as `PENDING_REFERENCE` (202) and resolved by a background worker.",
        ].join("\n"),
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: true,
            description: 'Recommended: "{providerId}:{externalTransactionId}"',
            schema: { type: "string", minLength: 1, maxLength: 255 },
            example: "provider-a:transaction-123",
          },
          ...traceHeaders,
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: ref("WagerRequest"),
              examples: {
                bet: {
                  summary: "BET",
                  value: {
                    providerId: "provider-a",
                    externalTransactionId: "transaction-123",
                    playerId: "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
                    walletId: "0192f291-27dd-7d3f-8071-5f8685deef37",
                    roundId: "round-987",
                    gameId: "fortune-chimp",
                    kind: "BET",
                    money: { amount: "25.00", currency: "BRL" },
                  },
                },
                refund: {
                  summary: "REFUND of a BET",
                  value: {
                    providerId: "provider-a",
                    externalTransactionId: "transaction-124",
                    playerId: "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
                    walletId: "0192f291-27dd-7d3f-8071-5f8685deef37",
                    roundId: "round-987",
                    gameId: "fortune-chimp",
                    kind: "REFUND",
                    money: { amount: "25.00", currency: "BRL" },
                    referenceExternalTransactionId: "transaction-123",
                  },
                },
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Processed",
            content: json(ref("WagerResult"), {
              transactionId: "0192f298-345e-7e38-af88-e43f851a819d",
              status: "PROCESSED",
              balance: { amount: "975.00", currency: "BRL" },
              idempotentReplay: false,
            }),
          },
          "200": {
            description: "Idempotent replay of a processed transaction",
            headers: { "Idempotent-Replayed": { schema: { type: "string", enum: ["true"] } } },
            content: json(ref("WagerResult")),
          },
          "202": { description: "Waiting for the referenced transaction (PENDING_REFERENCE)", content: json(ref("WagerResult")) },
          "400": errorResponse("Invalid payload, money, kind (OPENING is internal) or missing Idempotency-Key", "MISSING_IDEMPOTENCY_KEY"),
          "409": errorResponse("Idempotency-Key or provider transaction reused with another payload", "IDEMPOTENCY_KEY_CONFLICT"),
          "422": {
            description: "Business rejection (status REJECTED). Replays return the same response.",
            content: json(ref("WagerResult"), {
              transactionId: "0192f298-345e-7e38-af88-e43f851a819e",
              status: "REJECTED",
              balance: { amount: "20.00", currency: "BRL" },
              idempotentReplay: false,
              failureCode: "INSUFFICIENT_FUNDS",
            }),
          },
          "500": { description: "FAILED (retries exhausted) or unexpected error", content: json(ref("WagerResult")) },
          "503": errorResponse("Transient failure; resend with the same Idempotency-Key", "LOCK_TIMEOUT", true),
        },
      },
    },
    "/wagering/transactions/{transactionId}": {
      get: {
        tags: ["Wagering"],
        summary: "Get a transaction by internal id",
        parameters: [{ name: "transactionId", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
        responses: {
          "200": { description: "Transaction", content: json(ref("Transaction")) },
          "404": errorResponse("Unknown transaction", "TRANSACTION_NOT_FOUND"),
        },
      },
    },
    "/providers/{providerId}/wagering/transactions/{externalTransactionId}": {
      get: {
        tags: ["Wagering"],
        summary: "Get a transaction by provider id",
        parameters: [
          { name: "providerId", in: "path", required: true, schema: { type: "string" }, example: "provider-a" },
          { name: "externalTransactionId", in: "path", required: true, schema: { type: "string" }, example: "transaction-123" },
        ],
        responses: {
          "200": { description: "Transaction", content: json(ref("Transaction")) },
          "404": errorResponse("Unknown transaction", "TRANSACTION_NOT_FOUND"),
        },
      },
    },
    "/health/live": {
      get: {
        tags: ["Operations"],
        summary: "Liveness",
        responses: { "200": { description: "Process is up", content: json({ type: "object" }, { status: "ok", instanceId: "app-1" }) } },
      },
    },
    "/health/ready": {
      get: {
        tags: ["Operations"],
        summary: "Readiness (PostgreSQL and SQS reachable)",
        responses: {
          "200": {
            description: "Ready",
            content: json({ type: "object" }, {
              status: "ready",
              checks: { postgres: { status: "up", latencyMs: 2 }, sqs: { status: "up", latencyMs: 3 } },
            }),
          },
          "503": { description: "A dependency is down", content: json({ type: "object" }) },
        },
      },
    },
    "/metrics": {
      get: {
        tags: ["Operations"],
        summary: "Prometheus metrics",
        responses: { "200": { description: "Prometheus text format", content: { "text/plain": { schema: { type: "string" } } } } },
      },
    },
  },
  components: {
    securitySchemes: {
      clientCredentials: {
        type: "oauth2",
        description: "Access token from the identity provider (Keycloak realm `wagering` in the local compose).",
        flows: {
          clientCredentials: {
            tokenUrl: "http://127.0.0.1:8080/realms/wagering/protocol/openid-connect/token",
            scopes: scopeDescriptions,
          },
        },
      },
    },
    schemas: {
      Money: money,
      FailureCode: {
        type: "string",
        enum: Object.keys(FAILURE_CODES),
        description: "Stable, machine-readable reason. Values are only ever added, never renamed.",
      },
      TransactionStatus: {
        type: "string",
        enum: Object.values(WagerTransactionStatus),
        description:
          "PENDING: received, not applied yet · PENDING_REFERENCE: waiting for the referenced transaction · PROCESSED / REJECTED / FAILED: terminal",
      },
      CreateWalletRequest: {
        type: "object",
        required: ["playerId", "initialBalance"],
        additionalProperties: false,
        properties: { playerId: { type: "string", format: "uuid" }, initialBalance: ref("Money") },
      },
      Wallet: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          playerId: { type: "string", format: "uuid" },
          balance: ref("Money"),
          version: { type: "integer", minimum: 1, description: "Starts at 1, +1 on every balance change" },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      LedgerEntry: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          walletId: { type: "string", format: "uuid" },
          transactionId: { type: "string", format: "uuid" },
          direction: { type: "string", enum: ["DEBIT", "CREDIT"] },
          money: ref("Money"),
          balanceBefore: ref("Money"),
          balanceAfter: ref("Money"),
          walletVersion: { type: "integer" },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      LedgerPage: {
        type: "object",
        properties: {
          items: { type: "array", items: ref("LedgerEntry") },
          nextCursor: { type: ["string", "null"] },
        },
      },
      WagerRequest: {
        type: "object",
        required: ["providerId", "externalTransactionId", "playerId", "walletId", "roundId", "gameId", "kind", "money"],
        additionalProperties: false,
        properties: {
          providerId: { type: "string", maxLength: 64 },
          externalTransactionId: { type: "string", maxLength: 128 },
          playerId: { type: "string", format: "uuid" },
          walletId: { type: "string", format: "uuid" },
          roundId: { type: "string", maxLength: 128 },
          gameId: { type: "string", maxLength: 128 },
          kind: { type: "string", enum: [...EXTERNAL_KINDS] },
          money: ref("Money"),
          referenceExternalTransactionId: {
            type: "string",
            maxLength: 128,
            description: "Required for REFUND (a BET) and ROLLBACK (a BET, WIN or REFUND); optional for WIN/LOSS (a BET).",
          },
        },
      },
      WagerResult: {
        type: "object",
        required: ["transactionId", "status", "balance", "idempotentReplay"],
        properties: {
          transactionId: { type: ["string", "null"], format: "uuid", description: "null only for WALLET_NOT_FOUND" },
          status: ref("TransactionStatus"),
          balance: { anyOf: [ref("Money"), { type: "null" }], description: "Balance observed when the transaction was decided" },
          idempotentReplay: { type: "boolean" },
          failureCode: ref("FailureCode"),
        },
      },
      Transaction: {
        type: "object",
        properties: {
          transactionId: { type: "string", format: "uuid" },
          providerId: { type: "string" },
          externalTransactionId: { type: "string" },
          walletId: { type: "string", format: "uuid" },
          playerId: { type: "string", format: "uuid" },
          roundId: { type: "string" },
          gameId: { type: "string" },
          kind: { type: "string", enum: ["OPENING", ...EXTERNAL_KINDS] },
          money: ref("Money"),
          status: ref("TransactionStatus"),
          failureCode: { anyOf: [ref("FailureCode"), { type: "null" }] },
          referenceExternalTransactionId: { type: ["string", "null"] },
          referenceTransactionId: { type: ["string", "null"], format: "uuid" },
          balance: { anyOf: [ref("Money"), { type: "null" }] },
          requestId: { type: ["string", "null"], description: "The request that brought the transaction in" },
          createdAt: { type: "string", format: "date-time" },
          processedAt: { type: ["string", "null"], format: "date-time" },
        },
      },
      Reconciliation: {
        type: "object",
        properties: {
          walletId: { type: "string", format: "uuid" },
          storedBalance: ref("Money"),
          calculatedBalance: ref("Money"),
          difference: ref("Money"),
          consistent: { type: "boolean" },
          checkedEntries: { type: "integer" },
          issues: {
            type: "array",
            items: {
              type: "string",
              enum: ["BALANCE_MISMATCH", "LEDGER_CHAIN_BROKEN", "LEDGER_VERSION_GAP", "LAST_ENTRY_MISMATCH", "WALLET_VERSION_MISMATCH"],
            },
          },
        },
      },
      Error: {
        type: "object",
        properties: {
          error: {
            type: "object",
            properties: {
              code: { type: "string" },
              message: { type: "string" },
              retryable: { type: "boolean", description: "true only for 503: resend the same request" },
              details: {},
            },
          },
          requestId: { type: "string", description: "Quote it when reporting a problem: it finds every log line of the request" },
          correlationId: { type: "string" },
        },
      },
    },
  },
});
