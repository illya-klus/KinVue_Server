import { HttpException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Request } from "express";
import { RateLimitService, rateLimitRules } from "./rate-limit.service";

describe("RateLimitService", () => {
  const service = new RateLimitService();

  const req = (ip = "1.2.3.4") =>
    ({
      authUserId: undefined,
      header: () => undefined,
      socket: { remoteAddress: ip },
    }) as unknown as Request;

  it("allows until limit exceeded", () => {
    for (let i = 0; i < 5; i += 1) {
      expect(() => service.check("login", req())).not.toThrow();
    }
    expect(() => service.check("login", req())).toThrow(HttpException);
  });

  it("keeps the secure defaults when nothing is configured", () => {
    expect(rateLimitRules(() => undefined)).toEqual({
      login: { max: 5, windowMs: 60_000 },
      register: { max: 3, windowMs: 60_000 },
      search: { max: 60, windowMs: 60_000 },
      rooms: { max: 30, windowMs: 60_000 },
      authenticated: { max: 300, windowMs: 60_000 },
    });
  });

  it("reads per-minute limits from the environment (demo: register 30, login 60)", () => {
    const rules = rateLimitRules(
      (key) =>
        ({
          RATE_LIMIT_REGISTER_PER_MINUTE: "30",
          RATE_LIMIT_LOGIN_PER_MINUTE: " 60 ",
        })[key],
    );
    expect(rules.register.max).toBe(30);
    expect(rules.login.max).toBe(60);
    expect(rules.search.max).toBe(60);
  });

  it.each(["0", "-1", "1.5", "abc", "", "1e3", "100001"])(
    "refuses an unusable limit %p instead of silently disabling it",
    (value) => {
      expect(() =>
        rateLimitRules((key) =>
          key === "RATE_LIMIT_REGISTER_PER_MINUTE" ? value : undefined,
        ),
      ).toThrow(/RATE_LIMIT_REGISTER_PER_MINUTE/);
    },
  );

  it("counts every attempt, failed ones included, per IP", () => {
    const configured = new RateLimitService(
      new ConfigService({ RATE_LIMIT_REGISTER_PER_MINUTE: "30" }),
    );
    for (let i = 0; i < 30; i += 1) {
      expect(() => configured.check("register", req("10.0.0.1"))).not.toThrow();
    }
    expect(() => configured.check("register", req("10.0.0.1"))).toThrow(
      HttpException,
    );
    expect(() => configured.check("register", req("10.0.0.2"))).not.toThrow();
  });
});
