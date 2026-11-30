import { describe, expect, test } from "bun:test";
import { Controller, Get } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { createPrincipal, Permission, Principal } from "../../src/application/auth/principal";
import { AccessDeniedError, AuthenticationError, IdentityProviderUnavailableError, NotFoundError } from "../../src/application/errors";
import { AuthorizingSubmitWagerTransaction, AuthorizingTransactionQueries } from "../../src/application/wagering/authorized-wagering";
import { SubmitWagerTransaction } from "../../src/application/wagering/submit-wager-transaction";
import { WagerOutcome } from "../../src/application/wagering/wager-command";
import { AuthorizingCreateWallet, AuthorizingReconcileWallet, AuthorizingWalletQueries } from "../../src/application/wallets/authorized-wallets";
import { WagerTransaction } from "../../src/domain/wagering/wager-transaction";
import { JsonLogger } from "../../src/infrastructure/observability/logger";
import { AccessGuard, bearerToken } from "../../src/interface/http/auth/access.guard";
import { Public, RequireAnyPermission } from "../../src/interface/http/auth/access-rule";
import { mapError } from "../../src/interface/http/common/error-mapping";
import { brl, wager } from "../support/harness";

const provider = (providerId: string, scopes = ["wagering:submit", "wagering:read"]) =>
  createPrincipal({ subject: `sa-${providerId}`, clientId: providerId, providerId, scopes });
const service = (...scopes: string[]) => createPrincipal({ subject: "sa-ops", clientId: "ops", scopes });
const wallet = { id: Bun.randomUUIDv7(), playerId: Bun.randomUUIDv7() };

async function denial(promise: Promise<unknown>): Promise<AccessDeniedError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AccessDeniedError);
    return error as AccessDeniedError;
  }
  throw new Error("expected access to be denied");
}

function recordingSubmit() {
  const calls: unknown[] = [];
  const inner: SubmitWagerTransaction = {
    async execute(cmd) {
      calls.push(cmd);
      return { result: { transactionId: "t", status: "PROCESSED", balance: null, failureCode: null, idempotentReplay: true }, duplicateMessage: false } as WagerOutcome;
    },
  };
  return { calls, submit: new AuthorizingSubmitWagerTransaction(inner) };
}

const httpCtx = { source: "http" as const, requestId: "r", correlationId: "r" };

describe("wager submission: a provider acts only as itself, checked before the use case runs", () => {
  test("own providerId reaches the use case (and so its replay)", async () => {
    const { calls, submit } = recordingSubmit();
    await submit.execute(provider("provider-a"), wager(wallet, "BET", "1.00"), httpCtx);
    expect(calls).toHaveLength(1);
  });

  test("another providerId, a missing scope or a service identity never reach it", async () => {
    const { calls, submit } = recordingSubmit();
    const cmd = wager(wallet, "BET", "1.00", { providerId: "provider-a" });
    expect((await denial(submit.execute(provider("provider-b"), cmd, httpCtx))).reason).toBe("provider_mismatch");
    expect((await denial(submit.execute(provider("provider-a", ["wagering:read"]), cmd, httpCtx))).reason).toBe("insufficient_scope");
    expect((await denial(submit.execute(service("wallets:create", "wagering:submit"), cmd, httpCtx))).reason).toBe("insufficient_scope");
    expect(calls).toHaveLength(0);
  });
});

describe("transaction reads are scoped to the provider", () => {
  const txOf = (providerId: string) => ({ id: "t1", providerId }) as unknown as WagerTransaction;
  const queries = (tx: WagerTransaction) =>
    new AuthorizingTransactionQueries({
      transaction: async () => tx,
      transactionByExternalId: async () => tx,
      transactionsByRequestId: async () => [txOf("provider-a"), txOf("provider-b")],
    });

  test("another provider's transaction id answers like an unknown id", async () => {
    const q = queries(txOf("provider-a"));
    expect((await q.transaction(provider("provider-a"), "t1")).providerId).toBe("provider-a");
    await expect(q.transaction(provider("provider-b"), "t1")).rejects.toBeInstanceOf(NotFoundError);
  });

  test("the provider in the route must be the caller, unless it may audit", async () => {
    const q = queries(txOf("provider-a"));
    expect((await denial(q.transactionByExternalId(provider("provider-b"), "provider-a", "x"))).reason).toBe("provider_mismatch");
    expect((await q.transactionByExternalId(service("wagering:audit"), "provider-a", "x")).providerId).toBe("provider-a");
  });

  test("lookups by request id only return the caller's own transactions", async () => {
    const q = queries(txOf("provider-a"));
    expect((await q.transactionsByRequestId(provider("provider-b"), "r")).map((t) => t.providerId)).toEqual(["provider-b"]);
    expect(await q.transactionsByRequestId(service("wagering:audit"), "r")).toHaveLength(2);
    expect((await denial(q.transactionsByRequestId(service("wallets:read"), "r"))).reason).toBe("insufficient_scope");
  });
});

describe("wallet operations need explicit service permissions", () => {
  const inner = { execute: async () => ({}) as never };

  test("opening a wallet: create alone allows zero balance; a positive balance also needs fund", async () => {
    const create = new AuthorizingCreateWallet(inner);
    const cmd = (amount: string) => ({ playerId: wallet.playerId, initialBalance: brl(amount), requestId: "r" });
    await create.execute(service("wallets:create"), cmd("0.00"));
    expect((await denial(create.execute(service("wallets:create"), cmd("0.01")))).requiredPermissions).toEqual([Permission.FundOpeningBalance]);
    await create.execute(service("wallets:create", "wallets:fund"), cmd("100.00"));
    await denial(create.execute(service("wallets:fund"), cmd("100.00")));
    await denial(create.execute(provider("provider-a", ["wallets:create", "wallets:fund"]), cmd("0.00")));
  });

  test("reads and reconciliation", async () => {
    const reads = new AuthorizingWalletQueries({ wallet: async () => ({}) as never, ledger: async () => ({ items: [], nextCursor: null }) });
    const reconcile = new AuthorizingReconcileWallet(inner as never);
    await reads.wallet(service("wallets:read"), wallet.id);
    await reads.ledger(service("wallets:read"), wallet.id, undefined, 10);
    await denial(reads.wallet(provider("provider-a"), wallet.id));
    await denial(reads.ledger(service("wallets:reconcile"), wallet.id, undefined, 10));
    await reconcile.execute(service("wallets:reconcile"), wallet.id);
    await denial(reconcile.execute(service("wallets:read"), wallet.id));
  });
});

describe("HTTP access guard", () => {
  @Controller()
  class Probe {
    @Get("open") @Public() open() {}
    @Get("metrics") @RequireAnyPermission(Permission.ReadMetrics) metrics() {}
    @Get("forgotten") forgotten() {}
  }

  const silent = new JsonLogger({}, "error", () => {});
  const verifierFor = (principal: Principal) => ({ verify: async () => principal });
  const contextFor = (handler: keyof Probe, authorization?: string) => {
    const request: Record<string, unknown> = { headers: authorization ? { authorization } : {} };
    return {
      request,
      ctx: {
        getHandler: () => Probe.prototype[handler],
        getClass: () => Probe,
        switchToHttp: () => ({ getRequest: () => request }),
      } as never,
    };
  };

  test("public routes need nothing; a route without an access rule is denied even with a valid token", async () => {
    const guard = new AccessGuard(new Reflector(), verifierFor(service("metrics:read")), silent);
    expect(await guard.canActivate(contextFor("open").ctx)).toBe(true);
    const forgotten = await denial(guard.canActivate(contextFor("forgotten", "Bearer a.b.c").ctx));
    expect(forgotten.reason).toBe("no_access_rule");
  });

  test("the permission declared on the route is required and the principal is attached", async () => {
    const allowed = contextFor("metrics", "Bearer a.b.c");
    expect(await new AccessGuard(new Reflector(), verifierFor(service("metrics:read")), silent).canActivate(allowed.ctx)).toBe(true);
    expect(allowed.request.principal).toMatchObject({ clientId: "ops" });
    await denial(new AccessGuard(new Reflector(), verifierFor(service("wallets:read")), silent).canActivate(contextFor("metrics", "Bearer a.b.c").ctx));
  });

  test("only an Authorization: Bearer header carries the token", () => {
    expect(bearerToken("Bearer abc.def.ghi")).toBe("abc.def.ghi");
    expect(bearerToken("bearer   abc.def.ghi")).toBe("abc.def.ghi");
    for (const header of [undefined, "", "   "]) expect(() => bearerToken(header)).toThrow(AuthenticationError);
    for (const header of ["Basic dXNlcjpwYXNz", "Bearer", "Bearer a b", "Token abc"]) {
      try {
        bearerToken(header);
        throw new Error("accepted");
      } catch (error) {
        expect((error as AuthenticationError).reason).toBe("malformed_token");
      }
    }
  });

  test("status mapping: 401 with a challenge, 403, and 503 for the identity provider", () => {
    expect(mapError(new AuthenticationError("missing_token"))).toMatchObject({
      status: 401,
      headers: { "WWW-Authenticate": 'Bearer realm="wagering-api"' },
      body: { error: { code: "UNAUTHENTICATED", retryable: false } },
    });
    expect(mapError(new AuthenticationError("invalid_token", "ERR_JWT_EXPIRED"))).toMatchObject({
      status: 401,
      headers: { "WWW-Authenticate": 'Bearer realm="wagering-api", error="invalid_token"' },
      body: { error: { code: "INVALID_TOKEN", message: "the access token is invalid or expired" } },
    });
    expect(mapError(new AccessDeniedError("insufficient_scope", ["wallets:read"]))).toMatchObject({
      status: 403,
      headers: { "WWW-Authenticate": 'Bearer realm="wagering-api", error="insufficient_scope", scope="wallets:read"' },
    });
    expect(mapError(new AccessDeniedError("provider_mismatch"))).toMatchObject({ status: 403, body: { error: { code: "PROVIDER_MISMATCH" } } });
    const unavailable = mapError(new IdentityProviderUnavailableError("ECONNREFUSED http://idp"));
    expect(unavailable).toMatchObject({ status: 503, retryAfter: 5, body: { error: { code: "AUTH_UNAVAILABLE", retryable: true } } });
    expect(JSON.stringify(unavailable.body)).not.toContain("ECONNREFUSED");
  });
});
