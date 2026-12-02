import { type NextRequest, NextResponse } from "next/server";
import { SiweMessage } from "siwe";
import { getServerSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { checkRateLimit } from "@/lib/rate-limit";
import { verifyRequestOrigin } from "@/lib/auth/csrf";
import {
  classifySiweFailureReason,
  getAuthClientIp,
  hashClientIp,
  isCanonicalHexSignature,
  maskWalletAddress,
} from "@/lib/auth/request-ip";

const NONCE_TTL_MS = 15 * 60 * 1000;

function logVerifyFailure(reason: string, address: string | undefined, ip: string): void {
  console.warn(
    `[auth/verify] rejected reason=${reason} address=${maskWalletAddress(address)} ip=${hashClientIp(ip)}`
  );
}

function extractCandidateAddress(message: unknown): string | undefined {
  if (typeof message === "object" && message !== null && "address" in message) {
    const addr = (message as { address?: unknown }).address;
    return typeof addr === "string" ? addr : undefined;
  }
  if (typeof message === "string") {
    return message.match(/0x[a-fA-F0-9]{40}/)?.[0];
  }
  return undefined;
}

export async function POST(req: NextRequest) {
  try {
    const originCheck = verifyRequestOrigin(req);
    if (!originCheck.valid) {
      return NextResponse.json(
        { error: originCheck.reason || "Invalid request origin" },
        { status: 403 }
      );
    }

    const ip = getAuthClientIp(req);
    const rl = await checkRateLimit(`auth_verify_${ip}`, 10, 60);
    if (!rl.success) {
      return NextResponse.json(
        { error: "Too many authentication attempts. Please wait." },
        { status: 429 }
      );
    }

    let body: { message?: unknown; signature?: unknown };
    try {
      body = (await req.json()) as { message?: unknown; signature?: unknown };
    } catch {
      logVerifyFailure("MALFORMED_BODY", undefined, ip);
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }

    const { message, signature } = body || {};

    if (!message || !signature) {
      return NextResponse.json({ error: "Missing message or signature" }, { status: 400 });
    }

    const session = await getServerSession();
    const expectedNonce = session.nonce;
    const expectedIssuedAt = session.issuedAt;

    // Single-use nonce: consume/invalidate immediately on every verify attempt (success or failure)
    if (session.nonce !== undefined || session.issuedAt !== undefined) {
      session.nonce = undefined;
      session.issuedAt = undefined;
      await session.save();
    }

    let verifiedAddress: string;
    try {
      if (typeof message !== "string" && (typeof message !== "object" || message === null)) {
        logVerifyFailure("MALFORMED_MESSAGE", undefined, ip);
        return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
      }

      const siweMessage = new SiweMessage(message as string | Partial<SiweMessage>);

      if (
        !expectedNonce ||
        (typeof expectedIssuedAt === "number" && Date.now() - expectedIssuedAt > NONCE_TTL_MS)
      ) {
        logVerifyFailure("EXPIRED_NONCE", siweMessage.address, ip);
        return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
      }

      if (siweMessage.nonce !== expectedNonce) {
        logVerifyFailure("NONCE_MISMATCH", siweMessage.address, ip);
        return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
      }

      if (typeof signature !== "string" || !isCanonicalHexSignature(signature)) {
        const reason =
          typeof signature === "string" && /^0x[0-9a-fA-F]{130}$/.test(signature)
            ? "NON_CANONICAL_SIGNATURE"
            : "INVALID_SIGNATURE";
        logVerifyFailure(reason, siweMessage.address, ip);
        return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
      }

      const verification = await siweMessage.verify({ signature });
      if (!verification.success) {
        logVerifyFailure("INVALID_SIGNATURE", siweMessage.address, ip);
        return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
      }

      verifiedAddress = verification.data.address;
    } catch (verifyErr) {
      logVerifyFailure(
        classifySiweFailureReason(verifyErr),
        extractCandidateAddress(message),
        ip
      );
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }

    const walletAddress = verifiedAddress.toLowerCase();

    // Upsert merchant record in DB (database errors bubble to outer 500 handler)
    const merchant = await prisma.merchant.upsert({
      where: { walletAddress },
      update: {},
      create: {
        walletAddress,
        displayName: `${walletAddress.slice(0, 6)}...${walletAddress.slice(-4)}`,
      },
    });

    // Persist authenticated session (nonce already cleared)
    session.address = verifiedAddress as `0x${string}`;
    session.merchantId = merchant.id;
    session.nonce = undefined;
    session.issuedAt = undefined;
    await session.save();

    return NextResponse.json({
      success: true,
      merchant: {
        id: merchant.id,
        walletAddress: merchant.walletAddress,
        displayName: merchant.displayName,
      },
    });
  } catch (err) {
    const errName = err instanceof Error ? err.name : "UnknownError";
    console.error(`[auth/verify] internal error type=${errName}`);
    return NextResponse.json({ error: "Authentication failed" }, { status: 500 });
  }
}
