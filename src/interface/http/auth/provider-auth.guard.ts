import { CanActivate, ExecutionContext, ForbiddenException, Inject, Injectable } from "@nestjs/common";
import type { Request } from "express";

export const PROVIDER_IDENTITY = Symbol("ProviderIdentityPort");

export interface ProviderIdentity {
  /** Provider the caller authenticated as; undefined = not enforced. */
  providerId: string | undefined;
}

/**
 * Extension point for authentication (README §2). Production design: OIDC
 * client-credentials per provider against an external IdP (Keycloak/Zitadel);
 * the adapter validates the bearer JWT (issuer, audience, signature via JWKS)
 * and returns the provider id from a claim. Not implemented in this
 * challenge.
 */
export interface ProviderIdentityPort {
  authenticate(request: Request): Promise<ProviderIdentity>;
}

/** No-op adapter: accepts every caller and enforces nothing. */
export class UnauthenticatedProviderIdentity implements ProviderIdentityPort {
  async authenticate(): Promise<ProviderIdentity> {
    return { providerId: undefined };
  }
}

/**
 * Applied to every business endpoint (health and metrics stay open). When an
 * identity is present, a provider may only act as itself: body.providerId or
 * the :providerId path segment must match the authenticated provider.
 */
@Injectable()
export class ProviderAuthGuard implements CanActivate {
  constructor(@Inject(PROVIDER_IDENTITY) private readonly identity: ProviderIdentityPort) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request & { providerIdentity?: ProviderIdentity }>();
    const identity = await this.identity.authenticate(request);
    request.providerIdentity = identity;
    if (identity.providerId === undefined) return true;
    const claimed =
      (request.body as { providerId?: unknown } | undefined)?.providerId ?? (request.params as { providerId?: string }).providerId;
    if (claimed !== undefined && claimed !== identity.providerId) {
      throw new ForbiddenException("provider identity does not match providerId");
    }
    return true;
  }
}
