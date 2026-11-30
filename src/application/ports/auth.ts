import { Principal } from "../auth/principal";

export interface AccessTokenVerifier {
  verify(token: string): Promise<Principal>;
}

export type AuthRejection =
  | "missing_token"
  | "malformed_token"
  | "invalid_token"
  | "insufficient_scope"
  | "provider_mismatch"
  | "no_access_rule"
  | "idp_unavailable";

export type KeySetRefresh = "fetched" | "failed" | "served_stale";

export interface AuthMetrics {
  authRejected(reason: AuthRejection): void;
  keySetRefreshed(outcome: KeySetRefresh): void;
}
