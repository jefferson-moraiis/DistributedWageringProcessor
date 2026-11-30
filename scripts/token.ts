import { clientCredentialsToken, LOCAL_CLIENTS } from "./local-auth";

const clientId = process.argv[2];
if (!clientId) {
  process.stderr.write(`usage: bun scripts/token.ts <client-id>\nlocal clients: ${LOCAL_CLIENTS.join(", ")}\n`);
  process.exit(2);
}

try {
  const { accessToken } = await clientCredentialsToken(clientId);
  process.stdout.write(`${accessToken}\n`);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
