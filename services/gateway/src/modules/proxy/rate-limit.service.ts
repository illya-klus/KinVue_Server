import {
  HttpException,
  HttpStatus,
  Injectable,
  Optional,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Request } from "express";
import type { RateLimitBucket } from "./proxy.types";

type Window = { count: number; resetAt: number };

type Rule = { max: number; windowMs: number };

/** Defaults keep the reviewed production values; env can only change max/min. */
const DEFAULT_PER_MINUTE: Record<RateLimitBucket, number> = {
  login: 5,
  register: 3,
  search: 60,
  rooms: 30,
  authenticated: 300,
};
const WINDOW_MS = 60_000;
const MAX_PER_MINUTE = 100_000;

/**
 * RATE_LIMIT_<BUCKET>_PER_MINUTE (for example RATE_LIMIT_REGISTER_PER_MINUTE=30
 * on the demo, where a group shares one NAT). A bad value stops startup instead
 * of silently disabling the limit.
 */
export function rateLimitRules(
  read: (key: string) => unknown,
): Record<RateLimitBucket, Rule> {
  const rules = {} as Record<RateLimitBucket, Rule>;
  for (const bucket of Object.keys(DEFAULT_PER_MINUTE) as RateLimitBucket[]) {
    const key = `RATE_LIMIT_${bucket.toUpperCase()}_PER_MINUTE`;
    const raw = read(key);
    let max = DEFAULT_PER_MINUTE[bucket];
    if (raw !== undefined) {
      const text = String(raw).trim();
      max = /^[1-9][0-9]*$/.test(text) ? Number(text) : NaN;
      if (!(max <= MAX_PER_MINUTE)) {
        throw new Error(
          `${key} must be a whole number from 1 to ${MAX_PER_MINUTE}`,
        );
      }
    }
    rules[bucket] = { max, windowMs: WINDOW_MS };
  }
  return rules;
}

@Injectable()
export class RateLimitService {
  private readonly buckets = new Map<string, Window>();
  private readonly limits: Record<RateLimitBucket, Rule>;

  // Concrete class type: Nest injects by the emitted constructor metadata.
  public constructor(@Optional() config?: ConfigService) {
    this.limits = rateLimitRules((key) => config?.get(key));
  }

  public check(bucket: RateLimitBucket, req: Request): void {
    const rule = this.limits[bucket];
    const key = `${bucket}:${this.identity(req)}`;
    const now = Date.now();
    const current = this.buckets.get(key);

    if (!current || current.resetAt <= now) {
      this.buckets.set(key, { count: 1, resetAt: now + rule.windowMs });
      return;
    }

    current.count += 1;
    if (current.count > rule.max) {
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: "RATE_LIMITED",
          message: "Too many requests.",
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private identity(req: Request): string {
    if (req.authUserId) {
      return `user:${req.authUserId}`;
    }
    const forwarded = req.header("x-forwarded-for")?.split(",")[0]?.trim();
    return `ip:${forwarded || req.socket.remoteAddress || "unknown"}`;
  }
}
