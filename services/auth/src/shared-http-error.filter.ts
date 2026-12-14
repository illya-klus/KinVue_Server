import {
  Catch,
  type ArgumentsHost,
  type ExceptionFilter,
  HttpException,
} from "@nestjs/common";
import { AppError, errorResponse, isErrorReason } from "@kinvue/errors";
import { PUBLIC_CONFLICT_MESSAGES } from "./modules/auth/registration-conflicts.js";

@Catch()
export class SharedHttpErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const response = host
      .switchToHttp()
      .getResponse<{ status(code: number): { json(body: unknown): void } }>();
    const request = host
      .switchToHttp()
      .getRequest<{ headers?: Record<string, unknown> }>();
    const requestId = request.headers?.["x-request-id"];
    if (exception instanceof AppError) {
      const result = errorResponse(
        exception,
        typeof requestId === "string" ? requestId : undefined,
      );
      return response.status(result.status).json(result.body);
    }
    const status =
      exception instanceof HttpException ? exception.getStatus() : 500;
    const reason =
      status === 409 && exception instanceof HttpException
        ? conflictReason(exception.getResponse())
        : undefined;
    const safe =
      status === 404
        ? new AppError("NOT_FOUND", "Resource not found")
        : status === 400
          ? new AppError("VALIDATION_FAILED", "Validation failed")
          : status === 401
            ? new AppError("UNAUTHENTICATED", "Authentication required")
            : status === 403
              ? new AppError("FORBIDDEN", "Access denied")
              : status === 409 && reason
                ? new AppError("CONFLICT", PUBLIC_CONFLICT_MESSAGES[reason], {
                    reason,
                  })
                : status === 409
                  ? new AppError(
                      "CONFLICT",
                      "Request conflicts with current state",
                    )
                  : status === 429
                    ? new AppError("RATE_LIMITED", "Too many requests")
                    : status === 503
                      ? new AppError(
                          "UPSTREAM_UNAVAILABLE",
                          "Service dependency unavailable",
                        )
                      : new Error("Internal server error");
    const result = errorResponse(
      safe,
      typeof requestId === "string" ? requestId : undefined,
    );
    return response.status(result.status).json(result.body);
  }
}

/** Only a reason from the closed list survives; its text is fixed here. */
function conflictReason(response: unknown) {
  if (typeof response !== "object" || response === null) return undefined;
  const reason = (response as { reason?: unknown }).reason;
  return isErrorReason(reason) ? reason : undefined;
}
