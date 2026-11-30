import { z } from "zod";
import { ValidationError } from "../../application/errors";
import { WagerCommand } from "../../application/wagering/wager-command";
import { DomainError } from "../../domain/shared/domain-error";
import {
  EXTERNAL_KINDS,
  ExternalWagerKind,
  WagerTransaction,
  WagerTransactionKind,
} from "../../domain/wagering/wager-transaction";
import { moneyContract, parse, parseMoney, token } from "./validation";

/** Identifier limits, shared by the POST body and the lookup by provider id. */
export const providerIdContract = token(64);
export const externalTransactionIdContract = token(128);

const wagerFields = {
  providerId: providerIdContract,
  externalTransactionId: externalTransactionIdContract,
  playerId: z.uuid(),
  walletId: z.uuid(),
  roundId: token(128),
  gameId: token(128),
  kind: z.string(),
  money: moneyContract,
  referenceExternalTransactionId: token(128).optional(),
};

export const wagerRequestContract = z.strictObject(wagerFields);

export const wagerMessageContract = z.object({
  messageId: token(256),
  type: z.literal("WagerTransactionRequested"),
  occurredAt: z.iso.datetime(),
  /** Optional: the producer's own request id, kept end to end. Defaults to messageId. */
  requestId: token(128).optional(),
  correlationId: token(128).optional(),
  data: z.strictObject({ ...wagerFields, idempotencyKey: token(255) }),
});
export type WagerMessage = z.infer<typeof wagerMessageContract>;

export const idempotencyKeyContract = token(255);

/**
 * Turns a raw wager body (HTTP) or message `data` (SQS) into a WagerCommand.
 * After the structural checks, the domain factory is dry-run so per-kind rules
 * (reference required, positive amount, reserved provider, OPENING) produce a
 * 400 / DLQ decision up front — and the rules live only in the domain.
 */
export function parseWagerCommand(input: unknown, idempotencyKey: string | undefined): WagerCommand {
  if (idempotencyKey === undefined || idempotencyKey === "") {
    throw new ValidationError("Idempotency-Key is required", [{ path: "Idempotency-Key", message: "required" }], "MISSING_IDEMPOTENCY_KEY");
  }
  const key = parse(idempotencyKeyContract, idempotencyKey, "Idempotency-Key");
  const body = parse(wagerRequestContract, input);

  if (body.kind === WagerTransactionKind.Opening) {
    throw new ValidationError("OPENING is internal and cannot be submitted", [{ path: "kind", message: "not allowed" }], "KIND_NOT_ALLOWED");
  }
  if (!(EXTERNAL_KINDS as readonly string[]).includes(body.kind)) {
    throw new ValidationError("invalid kind", [{ path: "kind", message: `expected one of ${EXTERNAL_KINDS.join(", ")}` }]);
  }
  const command: WagerCommand = {
    idempotencyKey: key,
    providerId: body.providerId,
    externalTransactionId: body.externalTransactionId,
    playerId: body.playerId,
    walletId: body.walletId,
    roundId: body.roundId,
    gameId: body.gameId,
    kind: body.kind as ExternalWagerKind,
    money: parseMoney(body.money, "money"),
    referenceExternalTransactionId: body.referenceExternalTransactionId,
  };

  try {
    WagerTransaction.create({ ...command, id: "dry-run", payloadHash: "dry-run", createdAt: new Date(0) });
  } catch (error) {
    if (error instanceof DomainError) {
      throw new ValidationError(error.message, [], "INVALID_PAYLOAD");
    }
    throw error;
  }
  return command;
}
