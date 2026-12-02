import crypto from "crypto";
import { type NextRequest } from "next/server";

const SECP256K1_HALF_N =
  0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/**
 * Extracts client IP preferring platform-asserted headers before x-forwarded-for.
 */
export function getAuthClientIp(req: Request | NextRequest): string {
  const xRealIp = req.headers.get("x-real-ip");
  if (xRealIp && xRealIp.trim()) {
    return xRealIp.trim();
  }

  const xVercelIp = req.headers.get("x-vercel-forwarded-for");
  if (xVercelIp && xVercelIp.trim()) {
    return xVercelIp.split(",")[0].trim();
  }

  const cfConnectingIp = req.headers.get("cf-connecting-ip");
  if (cfConnectingIp && cfConnectingIp.trim()) {
    return cfConnectingIp.trim();
  }

  const xForwardedFor = req.headers.get("x-forwarded-for");
  if (xForwardedFor && xForwardedFor.trim()) {
    const candidate = xForwardedFor.split(",")[0].trim();
    if (/^[a-zA-Z0-9:.]+$/.test(candidate)) {
      return candidate;
    }
  }

  return "anonymous";
}

/**
 * Produces a short irreversible hash of the client IP for safe log correlation.
 */
export function hashClientIp(ip: string): string {
  return crypto.createHash("sha256").update(ip).digest("hex").slice(0, 12);
}

/**
 * Masks an EVM address to 0x1234...abcd for warning logs.
 */
export function maskWalletAddress(address?: string | null): string {
  if (!address) return "unknown";
  const trimmed = address.trim();
  if (!/^0x[0-9a-fA-F]{10,}$/.test(trimmed)) {
    return "unknown";
  }
  return `${trimmed.slice(0, 6)}...${trimmed.slice(-4)}`;
}

/**
 * Rejects non-hex signatures and 65-byte ECDSA signatures with non-canonical high-s values
 * before passing to ethers/siwe.
 */
export function isCanonicalHexSignature(signature: string): boolean {
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(signature)) {
    return false;
  }
  if (signature.length === 132) {
    const s = BigInt(`0x${signature.slice(66, 130)}`);
    if (s === 0n || s > SECP256K1_HALF_N) {
      return false;
    }
  }
  return true;
}

/**
 * Maps SIWE parsing/verification errors into closed-set reason codes without leaking payloads.
 */
export function classifySiweFailureReason(err: unknown): string {
  const errObj =
    err && typeof err === "object" && "error" in err
      ? (err as { error?: unknown }).error
      : err;
  const rawType =
    errObj && typeof errObj === "object" && "type" in errObj
      ? String((errObj as { type?: unknown }).type ?? "")
      : "";
  const rawMessage =
    errObj instanceof Error
      ? errObj.message
      : typeof rawType === "string" && rawType
        ? rawType
        : String(errObj ?? "");
  const lower = `${rawType} ${rawMessage}`.toLowerCase();

  if (lower.includes("non-canonical")) return "NON_CANONICAL_SIGNATURE";
  if (lower.includes("domain")) return "DOMAIN_MISMATCH";
  if (lower.includes("nonce")) return "NONCE_MISMATCH";
  if (lower.includes("expired") || lower.includes("not yet valid")) return "EXPIRED_MESSAGE";
  if (lower.includes("parse") || lower.includes("malformed") || lower.includes("invalid message")) {
    return "MALFORMED_MESSAGE";
  }
  return "INVALID_SIGNATURE";
}
