import { Catch } from "@nestjs/common";
import type { ArgumentsHost, ExceptionFilter } from "@nestjs/common";
import type { Response } from "express";
import type { Logger } from "../../../application/ports";
import { mapError } from "./error-mapping";
import { idsOf, RequestWithIds } from "./request-context";

/** Every error leaves through here: mapped status, stable body, the request's ids to quote in a support ticket. */
@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const { requestId, correlationId } = idsOf(ctx.getRequest<RequestWithIds>());
    const { status, body, retryAfter } = mapError(exception);
    body.requestId = requestId;
    body.correlationId = correlationId;
    if (status >= 500) {
      this.logger.error("request failed", {
        status,
        errorCode: body.error.code,
        error: exception instanceof Error ? exception.message : String(exception),
      });
    }
    if (retryAfter) res.setHeader("Retry-After", String(retryAfter));
    res.status(status).json(body);
  }
}
