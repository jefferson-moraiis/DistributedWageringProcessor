/**
 * Test environment. Integration and concurrency tests need a real PostgreSQL
 * and a real SQS emulator (LocalStack or MiniStack): `docker compose up -d
 * postgres sqs` provides both with these defaults.
 */
export const TEST_ENV = {
  databaseUrl: process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/wagering_test",
  adminDatabaseUrl: process.env.TEST_ADMIN_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/postgres",
  awsEndpoint: process.env.AWS_ENDPOINT_URL ?? "http://localhost:4566",
  awsRegion: process.env.AWS_REGION ?? "us-east-1",
};

export const ROOT = new URL("../..", import.meta.url).pathname;
export const LOG_DIR = `${ROOT}test/.logs`;
