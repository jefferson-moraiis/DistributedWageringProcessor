import { DataSource } from "typeorm";
import { ENTITY_SCHEMAS } from "./entities";
import { CreateFinancialCore1764374400000 } from "./migrations/1764374400000-CreateFinancialCore";
import { CreateMessaging1764374460000 } from "./migrations/1764374460000-CreateMessaging";
import { AddIntegrityGuards1764374520000 } from "./migrations/1764374520000-AddIntegrityGuards";
import { AddRequestTracking1764374580000 } from "./migrations/1764374580000-AddRequestTracking";
import { AddUnknownWalletRejections1764374640000 } from "./migrations/1764374640000-AddUnknownWalletRejections";

export const MIGRATIONS = [
  CreateFinancialCore1764374400000,
  CreateMessaging1764374460000,
  AddIntegrityGuards1764374520000,
  AddRequestTracking1764374580000,
  AddUnknownWalletRejections1764374640000,
];

export interface DatabaseOptions {
  url: string;
  poolSize: number;
  /** Max time a statement waits for a row lock before failing with 55P03. */
  lockTimeoutMs: number;
  statementTimeoutMs: number;
  applicationName: string;
}

export function createDataSource(options: DatabaseOptions): DataSource {
  return new DataSource({
    type: "postgres",
    url: options.url,
    entities: ENTITY_SCHEMAS,
    migrations: MIGRATIONS,
    migrationsTableName: "schema_migrations",
    migrationsTransactionMode: "each",
    synchronize: false,
    logging: false,
    extra: {
      max: options.poolSize,
      application_name: options.applicationName,
      // Server-side guards on every pooled connection.
      options: `-c lock_timeout=${options.lockTimeoutMs} -c statement_timeout=${options.statementTimeoutMs}`,
      connectionTimeoutMillis: 5_000,
    },
  });
}
