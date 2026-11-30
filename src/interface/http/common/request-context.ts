import { createParamDecorator, ExecutionContext } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";
import { LogContext } from "../../../infrastructure/observability/logger";

export const REQUEST_ID_HEADER = "X-Request-Id";
export const CORRELATION_ID_HEADER = "X-Correlation-Id";
const VALID_ID = /^[\x21-\x7E]{1,128}$/;

/**
 * Ids of the HTTP request being served.
 *
 * - requestId: the primary id of observability. Taken from X-Request-Id when
 *   the caller (or the load balancer) sends a valid one, otherwise a fresh
 *   UUIDv7. It is echoed back, is in every log line of the request, is stored
 *   on the transaction row and travels in every event the request causes —
 *   and the workers that later finish the transaction keep using it.
 * - correlationId: the caller's chain id (X-Correlation-Id); defaults to the
 *   requestId.
 */
export interface RequestIds {
  requestId: string;
  correlationId: string;
}

export type RequestWithIds = Request & { ids?: RequestIds };

function validId(value: string | undefined): string | undefined {
  return value && VALID_ID.test(value) ? value : undefined;
}

/** First middleware: assigns the ids, echoes them and opens the log context for the request. */
export function requestContextMiddleware(req: RequestWithIds, res: Response, next: NextFunction): void {
  const requestId = validId(req.header(REQUEST_ID_HEADER)) ?? Bun.randomUUIDv7();
  const correlationId = validId(req.header(CORRELATION_ID_HEADER)) ?? requestId;
  req.ids = { requestId, correlationId };
  res.setHeader(REQUEST_ID_HEADER, requestId);
  res.setHeader(CORRELATION_ID_HEADER, correlationId);
  LogContext.run({ requestId, correlationId }, next);
}

export function idsOf(req: RequestWithIds): RequestIds {
  if (req.ids) return req.ids;
  const requestId = Bun.randomUUIDv7();
  return { requestId, correlationId: requestId };
}

/** `@Ids() ids: RequestIds` in a controller method. */
export const Ids = createParamDecorator((_: unknown, ctx: ExecutionContext): RequestIds => idsOf(ctx.switchToHttp().getRequest()));
