export interface BackgroundService {
  readonly name: string;
  start(): void;
  stop(): Promise<void>;
}
