import { z } from "zod";
import { http, nonempty } from "./base.ts";

// Compose passes unset variables as "". Treat that as "not configured".
const blank = (value: unknown) =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

// Object storage: either an S3-compatible server (local Silo: endpoint plus
// static keys) or AWS S3 itself (no endpoint, credentials from the default
// AWS chain, e.g. the EC2 instance role).
export const s3Fields = {
  S3_ENDPOINT: z.preprocess(blank, http.optional()),
  S3_PUBLIC_ENDPOINT: z.preprocess(blank, http.optional()),
  S3_ACCESS_KEY: z.preprocess(blank, nonempty.optional()),
  S3_SECRET_KEY: z.preprocess(blank, nonempty.optional()),
  S3_BUCKET: nonempty,
  S3_REGION: z.preprocess(blank, nonempty.default("us-east-1")),
  S3_FORCE_PATH_STYLE: z.preprocess(
    blank,
    z
      .enum(["true", "false"])
      .default("true")
      .transform((value) => value === "true"),
  ),
};

export function checkS3Keys(
  value: { S3_ACCESS_KEY?: string; S3_SECRET_KEY?: string },
  context: z.RefinementCtx,
): void {
  if (Boolean(value.S3_ACCESS_KEY) === Boolean(value.S3_SECRET_KEY)) return;
  for (const field of ["S3_ACCESS_KEY", "S3_SECRET_KEY"])
    context.addIssue({
      code: "custom",
      path: [field],
      message: "set both S3 keys or neither",
    });
}

export type S3Settings = {
  endpoint?: string;
  publicEndpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  region: string;
  forcePathStyle: boolean;
};

export type S3ClientSettings = {
  region: string;
  forcePathStyle: boolean;
  endpoint?: string;
  credentials?: { accessKeyId: string; secretAccessKey: string };
};

/** Reads S3 settings through any getter (Nest ConfigService.get or process.env). */
export function readS3Settings(get: (key: string) => unknown): S3Settings {
  const text = (key: string) => {
    const value = blank(get(key));
    return value === undefined || value === null ? undefined : String(value);
  };
  const pathStyle = blank(get("S3_FORCE_PATH_STYLE"));
  return {
    endpoint: text("S3_ENDPOINT"),
    publicEndpoint: text("S3_PUBLIC_ENDPOINT"),
    accessKeyId: text("S3_ACCESS_KEY"),
    secretAccessKey: text("S3_SECRET_KEY"),
    region: text("S3_REGION") ?? "us-east-1",
    forcePathStyle:
      pathStyle === undefined ? true : String(pathStyle) !== "false",
  };
}

/**
 * Options for `new S3Client(...)`. `forSigning` uses the public endpoint, so
 * presigned URLs point at the address the browser can reach. Without an
 * endpoint the SDK talks to AWS S3; without keys it uses the default
 * credential chain.
 */
export function s3ClientSettings(
  settings: S3Settings,
  forSigning = false,
): S3ClientSettings {
  const endpoint = forSigning
    ? (settings.publicEndpoint ?? settings.endpoint)
    : settings.endpoint;
  return {
    region: settings.region,
    forcePathStyle: settings.forcePathStyle,
    ...(endpoint ? { endpoint } : {}),
    ...(settings.accessKeyId && settings.secretAccessKey
      ? {
          credentials: {
            accessKeyId: settings.accessKeyId,
            secretAccessKey: settings.secretAccessKey,
          },
        }
      : {}),
  };
}
