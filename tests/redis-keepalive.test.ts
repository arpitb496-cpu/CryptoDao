import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const mockRedis = vi.hoisted(() => ({
  set: vi.fn(),
  get: vi.fn(),
}));

vi.mock("@/lib/rate-limit", () => ({
  getUpstashRedisClient: vi.fn(() => mockRedis),
}));

import { GET } from "@/app/api/cron/redis-keepalive/route";

describe("GET /api/cron/redis-keepalive", () => {
  const SECRET = "test_cron_secret_keepalive_value_12345";
  const REDIS_URL = "https://secret-instance-999.upstash.io";
  const REDIS_TOKEN = "upstash_secret_token_xyz_987";

  const origCronSecret = process.env.CRON_SECRET;
  const origRedisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const origRedisToken = process.env.UPSTASH_REDIS_REST_TOKEN;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = SECRET;
    process.env.UPSTASH_REDIS_REST_URL = REDIS_URL;
    process.env.UPSTASH_REDIS_REST_TOKEN = REDIS_TOKEN;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origCronSecret !== undefined) process.env.CRON_SECRET = origCronSecret;
    else delete process.env.CRON_SECRET;
    if (origRedisUrl !== undefined) process.env.UPSTASH_REDIS_REST_URL = origRedisUrl;
    else delete process.env.UPSTASH_REDIS_REST_URL;
    if (origRedisToken !== undefined) process.env.UPSTASH_REDIS_REST_TOKEN = origRedisToken;
    else delete process.env.UPSTASH_REDIS_REST_TOKEN;
  });

  it("returns 401 when Authorization header is missing", async () => {
    const req = new NextRequest("http://localhost:3000/api/cron/redis-keepalive");
    const res = await GET(req);
    const bodyText = await res.text();

    expect(res.status).toBe(401);
    expect(bodyText).not.toContain(SECRET);
    expect(bodyText).not.toContain(REDIS_URL);
    expect(bodyText).not.toContain(REDIS_TOKEN);
    expect(mockRedis.set).not.toHaveBeenCalled();
  });

  it("returns 401 when Authorization secret is wrong", async () => {
    const req = new NextRequest("http://localhost:3000/api/cron/redis-keepalive", {
      headers: {
        authorization: "Bearer wrong_secret_token_00000000000000",
      },
    });
    const res = await GET(req);
    const bodyText = await res.text();

    expect(res.status).toBe(401);
    expect(bodyText).not.toContain(SECRET);
    expect(bodyText).not.toContain(REDIS_URL);
    expect(bodyText).not.toContain(REDIS_TOKEN);
    expect(mockRedis.set).not.toHaveBeenCalled();
  });

  it("returns 200 { ok: true, at } with correct CRON_SECRET and runs SET + GET on keepalive:last", async () => {
    let writtenValue = "";
    mockRedis.set.mockImplementation(async (_key: string, val: string) => {
      writtenValue = val;
      return "OK";
    });
    mockRedis.get.mockImplementation(async () => writtenValue);

    const req = new NextRequest("http://localhost:3000/api/cron/redis-keepalive", {
      headers: {
        authorization: `Bearer ${SECRET}`,
      },
    });

    const res = await GET(req);
    expect(res.status).toBe(200);

    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(typeof json.at).toBe("string");
    expect(Number.isNaN(Date.parse(json.at))).toBe(false);

    expect(mockRedis.set).toHaveBeenCalledWith("keepalive:last", writtenValue, {
      ex: 259200,
    });
    expect(mockRedis.get).toHaveBeenCalledWith("keepalive:last");
  });

  it("returns 503 { ok: false } when Redis throws and does not leak secret or URL in response or logs", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockRedis.set.mockRejectedValue(
      new Error(
        `Connection failed to ${REDIS_URL} using token ${REDIS_TOKEN} (Bearer ${SECRET})`
      )
    );

    const req = new NextRequest("http://localhost:3000/api/cron/redis-keepalive", {
      headers: {
        authorization: `Bearer ${SECRET}`,
      },
    });

    const res = await GET(req);
    const bodyText = await res.text();

    expect(res.status).toBe(503);
    expect(JSON.parse(bodyText)).toEqual({ ok: false });
    expect(bodyText).not.toContain(REDIS_URL);
    expect(bodyText).not.toContain(REDIS_TOKEN);
    expect(bodyText).not.toContain(SECRET);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const loggedOutput = errorSpy.mock.calls.flat().map(String).join(" ");
    expect(loggedOutput).not.toContain(REDIS_URL);
    expect(loggedOutput).not.toContain("secret-instance-999.upstash.io");
    expect(loggedOutput).not.toContain(REDIS_TOKEN);
    expect(loggedOutput).not.toContain(SECRET);
  });
});
