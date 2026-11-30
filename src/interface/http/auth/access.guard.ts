import { CanActivate, ExecutionContext, Inject, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { requireAnyPermission } from "../../../application/auth/access-policy";
import { AccessDeniedError, AuthenticationError } from "../../../application/errors";
import type { AccessTokenVerifier, Logger } from "../../../application/ports";
import { TOKENS } from "../../../app/tokens";
import { LogContext } from "../../../infrastructure/observability/logger";
import { ACCESS_RULE, AccessRule, AuthenticatedRequest } from "./access-rule";

const BEARER = /^Bearer +([A-Za-z0-9\-._~+/]+=*)$/i;

export function bearerToken(header: string | undefined): string {
  if (header === undefined || header.trim() === "") throw new AuthenticationError("missing_token");
  const match = BEARER.exec(header.trim());
  if (!match?.[1]) throw new AuthenticationError("malformed_token", "authorization header is not a bearer token");
  return match[1];
}

@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(TOKENS.accessTokenVerifier) private readonly verifier: AccessTokenVerifier,
    @Inject(TOKENS.logger) private readonly logger: Logger,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const rule = this.reflector.getAllAndOverride<AccessRule | undefined>(ACCESS_RULE, [context.getHandler(), context.getClass()]);
    if (rule?.kind === "public") return true;
    if (!rule) {
      this.logger.error("route has no access rule; denied", { handler: `${context.getClass().name}.${context.getHandler().name}` });
      throw new AccessDeniedError("no_access_rule");
    }
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const principal = await this.verifier.verify(bearerToken(request.headers.authorization));
    LogContext.assign({ clientId: principal.clientId });
    requireAnyPermission(principal, rule.anyOf);
    request.principal = principal;
    return true;
  }
}
