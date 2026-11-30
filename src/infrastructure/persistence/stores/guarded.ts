import { translateDatabaseError } from "../pg-errors";

/** Runs a store operation outside a UnitOfWork, translating PostgreSQL errors like the UoW does. */
export async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw translateDatabaseError(error);
  }
}
