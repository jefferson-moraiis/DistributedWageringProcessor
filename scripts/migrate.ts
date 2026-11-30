/**
 * bun run migration:run      apply pending migrations
 * bun run migration:revert   revert the last applied migration
 * bun run migration:show     list applied / pending migrations
 * bun scripts/migrate.ts grant   create/refresh the service's least-privilege role
 *                                (RUNTIME_DB_ROLE / RUNTIME_DB_PASSWORD)
 */
import "reflect-metadata";
import { createDataSource } from "../src/infrastructure/persistence/data-source";
import { grantRuntimeRole } from "../src/infrastructure/persistence/runtime-role";

const command = process.argv[2] ?? "run";
const url = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/wagering";

const dataSource = createDataSource({
  url,
  poolSize: 2,
  lockTimeoutMs: 30_000,
  statementTimeoutMs: 120_000,
  applicationName: "wagering-migrations",
});

await dataSource.initialize();
try {
  if (command === "run") {
    const applied = await dataSource.runMigrations({ transaction: "each" });
    console.log(applied.length ? `applied: ${applied.map((m) => m.name).join(", ")}` : "schema is up to date");
  } else if (command === "revert") {
    await dataSource.undoLastMigration({ transaction: "each" });
    console.log("reverted last migration");
  } else if (command === "grant") {
    const role = process.env.RUNTIME_DB_ROLE ?? "wagering_app";
    const password = process.env.RUNTIME_DB_PASSWORD;
    if (!password) throw new Error("RUNTIME_DB_PASSWORD is required");
    await grantRuntimeRole(dataSource, role, password);
    console.log(`runtime role ${role} granted`);
  } else if (command === "show") {
    const pending = await dataSource.showMigrations();
    console.log(pending ? "there are pending migrations" : "no pending migrations");
  } else {
    throw new Error(`unknown command ${command}`);
  }
} finally {
  await dataSource.destroy();
}
