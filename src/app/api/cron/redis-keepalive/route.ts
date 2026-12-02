import { type NextRequest, NextResponse } from "next/server";
import { getUpstashRedisClient } from "@/lib/rate-limit";
import {
  verifyCronAuthorization,
  sanitizeLogMessage,
} from "@/lib/settlement/reconciliation";

export const dynamic = "force-dynamic";

const KEEPALIVE_KEY = "keepalive:last";
const KEEPALIVE_TTL_SECONDS = 60 * 60 * 24 * 3; // 3 days

function sanitizeKeepaliveError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  let cleaned = sanitizeLogMessage(raw)
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/[a-z0-9-]+\.upstash\.io/gi, "[REDACTED_REDIS_HOST]");

  for (const secret of [
    process.env.UPSTASH_REDIS_REST_URL,
    process.env.UPSTASH_REDIS_REST_TOKEN,
    process.env.CRON_SECRET,
  ]) {
    if (secret && secret.trim() !== "") {
      cleaned = cleaned.split(secret).join("[REDACTED]");
    }
  }

  return cleaned.slice(0, 200);
}

export async function GET(req: NextRequest) {
  const authHeader = req.headers.get("authorization");
  const authCheck = verifyCronAuthorization(authHeader);

  if (!authCheck.authorized) {
    return NextResponse.json(
      { error: authCheck.error },
      { status: authCheck.statusCode || 401 }
    );
  }

  try {
    const redis = getUpstashRedisClient();
    const at = new Date().toISOString();

    await redis.set(KEEPALIVE_KEY, at, { ex: KEEPALIVE_TTL_SECONDS });
    const value = await redis.get<string>(KEEPALIVE_KEY);

    return NextResponse.json(
      {
        ok: true,
        at: value || at,
      },
      { status: 200 }
    );
  } catch (err) {
    console.error("Redis keepalive cron failed:", sanitizeKeepaliveError(err));
    return NextResponse.json({ ok: false }, { status: 503 });
  }
}
