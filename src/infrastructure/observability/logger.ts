import { AsyncLocalStorage } from "node:async_hooks";
import type { LoggerService } from "@nestjs/common";
import { Logger } from "../../application/ports";

type Fields = Record<string, unknown>;
export type LogLevel = "debug" | "info" | "warn" | "error";

const storage = new AsyncLocalStorage<Fields>();

/**
 * Per request / per message context (correlationId, messageId, walletId...)
 * carried through async calls, so every log line of a unit of work can be
 * joined without threading ids through every function.
 */
export const LogContext = {
  run<T>(fields: Fields, fn: () => T): T {
    return storage.run({ ...(storage.getStore() ?? {}), ...fields }, fn);
  },
  current(): Fields {
    return storage.getStore() ?? {};
  },
  assign(fields: Fields): void {
    const store = storage.getStore();
    if (store) Object.assign(store, fields);
  },
};

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * Never log money or payloads: these keys are dropped wherever they appear.
 * Logs carry identifiers, kinds, statuses and failure codes only.
 */
const REDACTED_KEYS = new Set([
  "money",
  "amount",
  "balance",
  "initialBalance",
  "storedBalance",
  "calculatedBalance",
  "difference",
  "observedBalance",
  "balanceBefore",
  "balanceAfter",
  "payload",
  "body",
  "data",
  "authorization",
  "password",
  "token",
  "secret",
]);

function sanitize(fields: Fields | undefined): Fields {
  const out: Fields = {};
  if (!fields) return out;
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    if (REDACTED_KEYS.has(key)) continue;
    out[key] = value instanceof Error ? { name: value.name, message: value.message } : value;
  }
  return out;
}

export class JsonLogger implements Logger, LoggerService {
  constructor(
    private readonly base: Fields,
    private readonly minLevel: LogLevel = "info",
    private readonly sink: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  ) {}

  debug(message: string, fields?: Fields): void {
    this.emit("debug", message, fields);
  }
  info(message: string, fields?: Fields): void {
    this.emit("info", message, fields);
  }
  warn(message: string, fields?: Fields): void {
    this.emit("warn", message, fields);
  }
  error(message: string, fields?: Fields | unknown, ...rest: unknown[]): void {
    this.emit("error", String(message), this.nestFields(fields, rest));
  }

  // ---- Nest LoggerService --------------------------------------------------
  log(message: unknown, ...optional: unknown[]): void {
    this.emit("info", String(message), this.nestFields(undefined, optional));
  }
  verbose(message: unknown, ...optional: unknown[]): void {
    this.emit("debug", String(message), this.nestFields(undefined, optional));
  }

  private nestFields(first: unknown, rest: unknown[]): Fields | undefined {
    if (first && typeof first === "object" && !(first instanceof Error) && rest.length === 0) {
      return first as Fields;
    }
    const all = [first, ...rest].filter((v) => v !== undefined);
    if (all.length === 0) return undefined;
    const context = all.find((v) => typeof v === "string");
    const error = all.find((v) => v instanceof Error);
    return { context, error };
  }

  private emit(level: LogLevel, message: string, fields?: Fields): void {
    if (LEVELS[level] < LEVELS[this.minLevel]) return;
    const record = {
      time: new Date().toISOString(),
      level,
      msg: message,
      ...this.base,
      ...sanitize(LogContext.current()),
      ...sanitize(fields),
    };
    this.sink(JSON.stringify(record));
  }
}
