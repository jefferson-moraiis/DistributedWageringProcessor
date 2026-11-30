import type { INestApplication } from "@nestjs/common";
import { apiReference } from "@scalar/nestjs-api-reference";
import type { Request, Response } from "express";
import { openApiDocument } from "./openapi";

/** Scalar's browser bundle, pinned (the default CDN URL floats to the latest release). */
const SCALAR_CDN = "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.78.1";

/** OpenAPI document at /openapi.json and the Scalar UI at /docs (unauthenticated, like health). */
export function mountApiReference(app: INestApplication): void {
  app.use("/openapi.json", (_req: Request, res: Response) => res.json(openApiDocument));
  app.use("/docs", apiReference({ url: "/openapi.json", cdn: SCALAR_CDN, pageTitle: "Wagering Processor API" }));
}
