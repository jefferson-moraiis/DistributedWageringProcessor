import { AccessDeniedError } from "../errors";
import { Permission, Principal } from "./principal";

export function requirePermission(principal: Principal, permission: Permission): void {
  if (!principal.permissions.has(permission)) throw new AccessDeniedError("insufficient_scope", [permission]);
}

export function requireAnyPermission(principal: Principal, permissions: readonly Permission[]): void {
  if (!permissions.some((p) => principal.permissions.has(p))) throw new AccessDeniedError("insufficient_scope", permissions);
}

export function requireActingProvider(principal: Principal, providerId: string): void {
  requirePermission(principal, Permission.SubmitWagers);
  if (principal.kind !== "provider" || principal.providerId !== providerId) throw new AccessDeniedError("provider_mismatch");
}

export function canAuditWagers(principal: Principal): boolean {
  return principal.permissions.has(Permission.AuditWagers);
}

export function canReadWagersOf(principal: Principal, providerId: string): boolean {
  if (canAuditWagers(principal)) return true;
  return (
    principal.kind === "provider" && principal.permissions.has(Permission.ReadOwnWagers) && principal.providerId === providerId
  );
}

export function requireWagerReader(principal: Principal): void {
  requireAnyPermission(principal, [Permission.ReadOwnWagers, Permission.AuditWagers]);
}

export function requireReadingProvider(principal: Principal, providerId: string): void {
  requireWagerReader(principal);
  if (!canReadWagersOf(principal, providerId)) throw new AccessDeniedError("provider_mismatch");
}
