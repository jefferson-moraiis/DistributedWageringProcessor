import { z } from "zod";
import { moneyContract } from "./validation";

export const createWalletContract = z.strictObject({
  playerId: z.uuid(),
  initialBalance: moneyContract,
});

export const ledgerQueryContract = z.object({
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
