import { describe, expect, test } from "bun:test";
import { IdempotencyConflictError } from "../../src/application/errors";
import {
  commandOf,
  computeWagerPayloadHash,
  newWagerTransaction,
  replayOrConflict,
  toWagerResult,
  WagerCommand,
} from "../../src/application/wagering/wager-command";
import { WagerTransactionKind, WagerTransactionStatus } from "../../src/domain/wagering/wager-transaction";
import { AT, brl } from "../support/domain-fixtures";

/** The replay/conflict decision on its own (R42), without a database. */
const command = (overrides: Partial<WagerCommand> = {}): WagerCommand => ({
  idempotencyKey: "provider-a:ext-1",
  providerId: "provider-a",
  externalTransactionId: "ext-1",
  playerId: "player-1",
  walletId: "wallet-1",
  roundId: "round-1",
  gameId: "game-1",
  kind: WagerTransactionKind.Bet,
  money: brl("25.00"),
  ...overrides,
});

const stored = (cmd: WagerCommand) =>
  newWagerTransaction(cmd, { id: "tx-1", payloadHash: computeWagerPayloadHash(cmd), requestId: "req-1", createdAt: AT });

describe("payloadHash", () => {
  test("covers business fields only and normalizes the amount", () => {
    expect(computeWagerPayloadHash(command({ money: brl("25.5") }))).toBe(computeWagerPayloadHash(command({ money: brl("25.50") })));
    expect(computeWagerPayloadHash(command({ idempotencyKey: "another-key" }))).toBe(computeWagerPayloadHash(command()));
    expect(computeWagerPayloadHash(command({ roundId: "round-2" }))).not.toBe(computeWagerPayloadHash(command()));
    expect(computeWagerPayloadHash(command({ money: brl("25.01") }))).not.toBe(computeWagerPayloadHash(command()));
  });
});

describe("replayOrConflict", () => {
  test("same key and payload: the stored result, frozen, flagged as replay", () => {
    const cmd = command();
    const tx = stored(cmd);
    tx.markProcessed(undefined, AT, brl("75.00"));
    const replay = replayOrConflict(tx, computeWagerPayloadHash(cmd));
    expect(replay).toEqual({
      transactionId: "tx-1",
      status: WagerTransactionStatus.Processed,
      balance: { amount: "75.00", currency: "BRL" },
      failureCode: null,
      idempotentReplay: true,
    });
    expect(toWagerResult(tx, false)).toEqual({ ...replay, idempotentReplay: false });
  });

  test("same key with another payload is a conflict, never a replay", () => {
    const tx = stored(command());
    expect(() => replayOrConflict(tx, computeWagerPayloadHash(command({ money: brl("26.00") })))).toThrow(IdempotencyConflictError);
  });

  test("a stored transaction gives back the command it came from", () => {
    const cmd = command({ kind: WagerTransactionKind.Refund, referenceExternalTransactionId: "bet-1" });
    expect(commandOf(stored(cmd))).toEqual(cmd);
  });
});
