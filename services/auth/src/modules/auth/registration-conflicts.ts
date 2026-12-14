import { ConflictException } from "@nestjs/common";
import type { ErrorReason } from "@kinvue/errors";

/**
 * Registration conflicts the client may show on a specific field (D1).
 * Account enumeration through these is accepted product behaviour
 * (DESIGN §6.2); the Gateway rate limit stays in front of /auth/register.
 */
export const PUBLIC_CONFLICT_MESSAGES: Record<ErrorReason, string> = {
  EMAIL_TAKEN: "That email is already registered",
  USERNAME_TAKEN: "That username is already taken",
};

export function registrationConflict(
  reason: ErrorReason,
  internalMessage: string,
): ConflictException {
  return new ConflictException({ reason, message: internalMessage });
}
