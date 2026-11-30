import { createHash } from "node:crypto";
import { sha256OfCanonicalJson } from "../../application/canonical-json";
import { ExecutionContext, WagerCommand } from "../../application/wagering/wager-command";
import { parse } from "../contracts/validation";
import { parseWagerCommand, wagerMessageContract } from "../contracts/wager.contract";

export interface ParsedWagerMessage {
  messageId: string;
  command: WagerCommand;
  ctx: ExecutionContext;
}

/**
 * Body of a `WagerTransactionRequested` message -> command + execution context.
 * Throws ValidationError (-> DLQ) when the message is malformed.
 *
 * requestId: the producer's `requestId` when it sends one, else the messageId,
 * which is stable across redeliveries — every attempt of a message shares it.
 */
export function parseWagerMessage(body: string | undefined, consumerName: string): ParsedWagerMessage {
  let json: unknown;
  try {
    json = JSON.parse(body ?? "");
  } catch {
    json = undefined;
  }
  const envelope = parse(wagerMessageContract, json, "message");
  const { idempotencyKey, ...data } = envelope.data;
  const command = parseWagerCommand(data, idempotencyKey);
  const requestId = envelope.requestId ?? requestIdForMessage(envelope.messageId);
  return {
    messageId: envelope.messageId,
    command,
    ctx: {
      source: "sqs",
      requestId,
      correlationId: envelope.correlationId ?? requestId,
      causationId: envelope.messageId,
      inbox: {
        consumerName,
        messageId: envelope.messageId,
        // The receipt compares the message as the domain sees it: 2.5 and
        // 2.50 are the same amount, so the same message (MSG-01).
        payloadHash: sha256OfCanonicalJson({ type: envelope.type, data: { ...envelope.data, money: command.money.toJSON() } }),
        // Receipts written before that change hashed the raw envelope data.
        legacyPayloadHash: sha256OfCanonicalJson({ type: envelope.type, data: envelope.data }),
      },
    },
  };
}

/** Longest id the request_id column (and the HTTP header) carries. */
const MAX_REQUEST_ID = 128;

/**
 * messageId is accepted up to 256 characters, request_id holds 128 (A4-F06).
 * A short messageId is the requestId itself; a longer one maps to a stable
 * digest, so every redelivery of the message still shares one id. The full
 * messageId stays in the inbox and in the log context.
 */
export function requestIdForMessage(messageId: string): string {
  if (messageId.length <= MAX_REQUEST_ID) return messageId;
  return `msg-sha256:${createHash("sha256").update(messageId).digest("hex")}`;
}
