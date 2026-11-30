import type { NextFunction, Request, Response } from "express";
import { Logger } from "../../../application/ports";

const QUIET_PATHS = ["/health", "/metrics", "/docs", "/openapi.json"];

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
