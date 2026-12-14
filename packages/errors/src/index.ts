export const HTTP_STATUS = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  VALIDATION_FAILED: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  UPSTREAM_UNAVAILABLE: 503,
  INTERNAL: 500,
} as const;

export type ErrorCode = keyof typeof HTTP_STATUS;

/**
 * Stable, machine-readable refinements of an error code that clients may
 * branch on (for example to mark the right form field). Closed list: anything
 * else is dropped at the API boundary.
 */
export const ERROR_REASONS = ["EMAIL_TAKEN", "USERNAME_TAKEN"] as const;
export type ErrorReason = (typeof ERROR_REASONS)[number];

export function isErrorReason(value: unknown): value is ErrorReason {
  return (ERROR_REASONS as readonly unknown[]).includes(value);
}

export interface ErrorBody {
  code: ErrorCode;
  reason?: ErrorReason;
  message: string;
  requestId?: string;
}

export interface AppErrorOptions extends ErrorOptions {
  reason?: ErrorReason;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly reason?: ErrorReason;
  constructor(code: ErrorCode, message: string, options?: AppErrorOptions) {
    super(message, options);
    this.name = "AppError";
    this.code = code;
    this.status = HTTP_STATUS[code];
    if (isErrorReason(options?.reason)) this.reason = options.reason;
  }
}

/** No stack, cause, SQL error, or arbitrary thrown object crosses the API boundary. */
export function errorResponse(
  error: unknown,
  requestId?: string,
): { status: number; body: ErrorBody } {
  const known = error instanceof AppError;
  const code = known ? error.code : "INTERNAL";
  const reason =
    known && code !== "INTERNAL" && isErrorReason(error.reason)
      ? error.reason
      : undefined;
  return {
    status: HTTP_STATUS[code],
    body: {
      code,
      ...(reason ? { reason } : {}),
      message:
        known && code !== "INTERNAL" ? error.message : "Internal server error",
      ...(requestId ? { requestId } : {}),
    },
  };
}
