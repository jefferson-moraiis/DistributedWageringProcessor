export const Permission = {
  SubmitWagers: "wagering:submit",
  ReadOwnWagers: "wagering:read",
  AuditWagers: "wagering:audit",
  CreateWallets: "wallets:create",
  FundOpeningBalance: "wallets:fund",
  ReadWallets: "wallets:read",
  ReconcileWallets: "wallets:reconcile",
  ReadMetrics: "metrics:read",
} as const;

export type Permission = (typeof Permission)[keyof typeof Permission];

export type PrincipalKind = "provider" | "service";

export interface Principal {
  readonly subject: string;
  readonly clientId: string;
  readonly kind: PrincipalKind;
  readonly providerId: string | undefined;
  readonly permissions: ReadonlySet<Permission>;
}

const GRANTABLE: Record<PrincipalKind, ReadonlySet<Permission>> = {
  provider: new Set([Permission.SubmitWagers, Permission.ReadOwnWagers]),
  service: new Set([
    Permission.AuditWagers,
    Permission.CreateWallets,
    Permission.FundOpeningBalance,
    Permission.ReadWallets,
    Permission.ReconcileWallets,
    Permission.ReadMetrics,
  ]),
};

const KNOWN = new Set<string>(Object.values(Permission));

export function isPermission(value: string): value is Permission {
  return KNOWN.has(value);
}

export function grantablePermissions(kind: PrincipalKind, requested: Iterable<string>): ReadonlySet<Permission> {
  const granted = new Set<Permission>();
  for (const value of requested) {
    if (isPermission(value) && GRANTABLE[kind].has(value)) granted.add(value);
  }
  return granted;
}

export function createPrincipal(props: {
  subject: string;
  clientId: string;
  providerId?: string | undefined;
  scopes: Iterable<string>;
}): Principal {
  const kind: PrincipalKind = props.providerId === undefined ? "service" : "provider";
  return Object.freeze({
    subject: props.subject,
    clientId: props.clientId,
    kind,
    providerId: props.providerId,
    permissions: grantablePermissions(kind, props.scopes),
  });
}
