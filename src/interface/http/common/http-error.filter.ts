import { Catch } from "@nestjs/common";
import type { ArgumentsHost, ExceptionFilter } from "@nestjs/common";
import type { Response } from "express";
import { AccessDeniedError, AuthenticationError, IdentityProviderUnavailableError } from "../../../application/errors";
import type { AuthMetrics, AuthRejection, Logger } from "../../../application/ports";
import { mapError } from "./error-mapping";
import { idsOf, RequestWithIds } from "./request-context";

@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  constructor(
    private readonly logger: Logger,
    private readonly authMetrics: AuthMetrics,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const { requestId, correlationId } = idsOf(ctx.getRequest<RequestWithIds>());
    const { status, body, retryAfter, headers } = mapError(exception);
    body.requestId = requestId;
    body.correlationId = correlationId;
    this.recordAuthRejection(exception);
    if (status >= 500) {
      this.logger.error("request failed", {
        status,
        errorCode: body.error.code,
        error: exception instanceof Error ? exception.message : String(exception),
      });
    }
    if (retryAfter) res.setHeader("Retry-After", String(retryAfter));
    for (const [name, value] of Object.entries(headers ?? {})) res.setHeader(name, value);
    res.status(status).json(body);
  }

  private recordAuthRejection(exception: unknown): void {
    let reason: AuthRejection | undefined;
    let detail: string | undefined;
    if (exception instanceof AuthenticationError) {
      reason = exception.reason;
      detail = exception.detail;
    } else if (exception instanceof AccessDeniedError) {
      reason = exception.reason;
    } else if (exception instanceof IdentityProviderUnavailableError) {
      reason = "idp_unavailable";
      detail = exception.detail;
    }
    if (!reason) return;
    this.authMetrics.authRejected(reason);
    this.logger.warn("request not authorized", { reason, detail });
  }
}
