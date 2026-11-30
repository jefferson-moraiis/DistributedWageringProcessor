import type { NextFunction, Request, Response } from "express";
import { Logger } from "../../../application/ports";

/** Paths that would only add noise (probes, scrapes, docs). */
const QUIET_PATHS = ["/health", "/metrics", "/docs", "/openapi.json"];

/** One structured line per request, written when the response finishes (ids come from the log context). */
export function accessLogMiddleware(logger: Logger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const started = performance.now();
    res.on("finish", () => {
      if (QUIET_PATHS.some((p) => req.path.startsWith(p))) return;
      logger.info("http request", {
        method: req.method,
        path: req.route?.path ?? req.path,
        status: res.statusCode,
        durationMs: Math.round((performance.now() - started) * 100) / 100,
      });
    });
    next();
  };
}
