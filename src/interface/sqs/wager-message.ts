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
        payloadHash: sha256OfCanonicalJson({ type: envelope.type, data: { ...envelope.data, money: command.money.toJSON() } }),
        legacyPayloadHash: sha256OfCanonicalJson({ type: envelope.type, data: envelope.data }),
      },
    },
  };
}

const MAX_REQUEST_ID = 128;

export function requestIdForMessage(messageId: string): string {
  if (messageId.length <= MAX_REQUEST_ID) return messageId;
  return `msg-sha256:${createHash("sha256").update(messageId).digest("hex")}`;
}
