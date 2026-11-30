/** One dependency the service needs to do its job (database, broker...). */
export interface HealthIndicator {
  readonly name: string;
  /** Resolves when the dependency answers; rejects with the reason otherwise. */
  check(): Promise<void>;
}
