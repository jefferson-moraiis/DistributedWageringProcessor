import { createParamDecorator, ExecutionContext, SetMetadata } from "@nestjs/common";
import type { Request } from "express";
import { Permission, Principal } from "../../../application/auth/principal";
import { AuthenticationError } from "../../../application/errors";

export const ACCESS_RULE = Symbol("AccessRule");

export type AccessRule = { kind: "public" } | { kind: "permissions"; anyOf: readonly Permission[] };

export const Public = () => SetMetadata(ACCESS_RULE, { kind: "public" } satisfies AccessRule);

export const RequireAnyPermission = (...anyOf: [Permission, ...Permission[]]) =>
  SetMetadata(ACCESS_RULE, { kind: "permissions", anyOf } satisfies AccessRule);

export type AuthenticatedRequest = Request & { principal?: Principal };

export const CurrentPrincipal = createParamDecorator((_: unknown, ctx: ExecutionContext): Principal => {
  const principal = ctx.switchToHttp().getRequest<AuthenticatedRequest>().principal;
  if (!principal) throw new AuthenticationError("missing_token");
  return principal;
});
