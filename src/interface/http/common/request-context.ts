import { createParamDecorator, ExecutionContext } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";
import { LogContext } from "../../../infrastructure/observability/logger";

export const REQUEST_ID_HEADER = "X-Request-Id";
export const CORRELATION_ID_HEADER = "X-Correlation-Id";
const VALID_ID = /^[\x21-\x7E]{1,128}$/;

export interface RequestIds {
  requestId: string;
  correlationId: string;
}

export type RequestWithIds = Request & { ids?: RequestIds };

function validId(value: string | undefined): string | undefined {
  return value && VALID_ID.test(value) ? value : undefined;
}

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

export const Ids = createParamDecorator((_: unknown, ctx: ExecutionContext): RequestIds => idsOf(ctx.switchToHttp().getRequest()));
