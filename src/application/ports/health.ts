export interface HealthIndicator {
  readonly name: string;
  check(): Promise<void>;
}
