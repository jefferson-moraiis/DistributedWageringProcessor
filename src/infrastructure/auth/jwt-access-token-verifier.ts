import { errors, jwtVerify } from "jose";
import type { JWTPayload, ProtectedHeaderParameters } from "jose";
import { createPrincipal, Principal } from "../../application/auth/principal";
import { AuthenticationError, IdentityProviderUnavailableError } from "../../application/errors";
import type { AccessTokenVerifier } from "../../application/ports";
import { KeySetUnavailableError, RemoteKeySet } from "./remote-key-set";

export const SUPPORTED_ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"] as const;

export interface JwtAccessTokenVerifierOptions {
  issuer: string;
  audience: string;
  algorithms: readonly string[];
  clockToleranceSeconds: number;
  providerClaim: string;
  maxTokenLength?: number;
}

const COMPACT_JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const IDENTIFIER = /^[\x21-\x7E]{1,64}$/;
const SUBJECT = /^[\x21-\x7E]{1,255}$/;

export class JwtAccessTokenVerifier implements AccessTokenVerifier {
  private readonly algorithms: string[];

  constructor(
    private readonly keys: Pick<RemoteKeySet, "getKey">,
    private readonly options: JwtAccessTokenVerifierOptions,
  ) {
    if (options.algorithms.length === 0) throw new Error("at least one signing algorithm must be allowed");
    for (const alg of options.algorithms) {
      if (!(SUPPORTED_ALGORITHMS as readonly string[]).includes(alg)) throw new Error(`signing algorithm ${alg} is not allowed`);
    }
    this.algorithms = [...options.algorithms];
  }

  async verify(token: string): Promise<Principal> {
    if (token.length > (this.options.maxTokenLength ?? 8192) || !COMPACT_JWS.test(token)) {
      throw new AuthenticationError("malformed_token", "not a compact JWS");
    }
    let payload: JWTPayload;
    let header: ProtectedHeaderParameters;
    try {
      ({ payload, protectedHeader: header } = await jwtVerify(token, this.keys.getKey, {
        issuer: this.options.issuer,
        audience: this.options.audience,
        algorithms: this.algorithms,
        clockTolerance: this.options.clockToleranceSeconds,
        requiredClaims: ["exp", "iat", "sub"],
      }));
    } catch (error) {
      if (error instanceof KeySetUnavailableError) throw new IdentityProviderUnavailableError(error.detail, error);
      if (error instanceof errors.JOSEError) throw new AuthenticationError("invalid_token", describe(error));
      throw error;
    }
    return this.principalFrom(header, payload);
  }

  private principalFrom(header: ProtectedHeaderParameters, payload: JWTPayload): Principal {
    if (!(header.typ?.toLowerCase() === "at+jwt" || payload.typ === "Bearer")) {
      throw new AuthenticationError("invalid_token", "not an access token");
    }
    const clientId = payload.client_id ?? payload.azp;
    if (typeof clientId !== "string" || !IDENTIFIER.test(clientId)) throw new AuthenticationError("invalid_token", "no client id");
    if (typeof payload.sub !== "string" || !SUBJECT.test(payload.sub)) throw new AuthenticationError("invalid_token", "invalid subject");
    const providerId = payload[this.options.providerClaim];
    if (providerId !== undefined && (typeof providerId !== "string" || !IDENTIFIER.test(providerId))) {
      throw new AuthenticationError("invalid_token", "invalid provider claim");
    }
    return createPrincipal({ subject: payload.sub, clientId, providerId, scopes: scopesOf(payload) });
  }
}

function scopesOf(payload: JWTPayload): string[] {
  if (typeof payload.scope === "string") return payload.scope.split(" ").filter(Boolean);
  if (Array.isArray(payload.scp)) return payload.scp.filter((s): s is string => typeof s === "string");
  return [];
}

function describe(error: InstanceType<typeof errors.JOSEError>): string {
  if (error instanceof errors.JWTClaimValidationFailed) return `${error.code}:${error.claim}:${error.reason}`;
  return error.code;
}
