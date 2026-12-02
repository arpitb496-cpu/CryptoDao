import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { generateNonce, SiweMessage } from "siwe";
import { privateKeyToAccount } from "viem/accounts";

interface MockSession {
  address?: `0x${string}`;
  merchantId?: string;
  nonce?: string;
  issuedAt?: number;
  save: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
}

const mockSessionState = vi.hoisted(() => ({
  current: null as MockSession | null,
}));

const mockPrisma = vi.hoisted(() => ({
  merchant: {
    upsert: vi.fn(),
  },
}));

vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return {
    ...actual,
    getServerSession: vi.fn(async () => mockSessionState.current),
  };
});

vi.mock("@/lib/db", () => ({
  prisma: mockPrisma,
}));

import { GET as getNonce } from "@/app/api/auth/nonce/route";
import { POST as postVerify } from "@/app/api/auth/verify/route";

describe("POST /api/auth/verify & GET /api/auth/nonce hardening", () => {
  const account = privateKeyToAccount(
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"
  );
  const wrongAccount = privateKeyToAccount(
    "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"
  );

  let ipCounter = 1;
  const nextTestIp = () => `198.51.100.${ipCounter++}`;

  function createSession(nonce?: string, issuedAt?: number): MockSession {
    const s: MockSession = {
      nonce,
      issuedAt,
      save: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
    };
    mockSessionState.current = s;
    return s;
  }

  function makeSiweString(nonce: string, address = account.address) {
    return new SiweMessage({
      domain: "localhost:3000",
      address,
      statement: "Sign in with Ethereum to access your CryptoDao merchant dashboard.",
      uri: "http://localhost:3000",
      version: "1",
      chainId: 43113,
      nonce,
      issuedAt: new Date().toISOString(),
    }).prepareMessage();
  }

  function makeVerifyReq(body: unknown, ip = nextTestIp()) {
    return new NextRequest("http://localhost:3000/api/auth/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-real-ip": ip,
      },
      body: JSON.stringify(body),
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.merchant.upsert.mockResolvedValue({
      id: "merchant_test_1",
      walletAddress: account.address.toLowerCase(),
      displayName: `${account.address.slice(0, 6).toLowerCase()}...${account.address.slice(-4).toLowerCase()}`,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("valid SIWE flow succeeds (nonce -> sign -> verify -> 200), clears nonce, and saves session", async () => {
    const ip = nextTestIp();
    const session = createSession();

    const nonceRes = await getNonce(
      new NextRequest("http://localhost:3000/api/auth/nonce", {
        headers: { "x-real-ip": ip },
      })
    );
    expect(nonceRes.status).toBe(200);
    const { nonce } = await nonceRes.json();
    expect(session.nonce).toBe(nonce);

    const message = makeSiweString(nonce);
    const signature = await account.signMessage({ message });

    const verifyRes = await postVerify(makeVerifyReq({ message, signature }, ip));
    expect(verifyRes.status).toBe(200);

    const payload = await verifyRes.json();
    expect(payload.success).toBe(true);
    expect(payload.merchant.walletAddress).toBe(account.address.toLowerCase());
    expect(session.nonce).toBeUndefined();
    expect(session.merchantId).toBe("merchant_test_1");
    expect(session.address).toBe(account.address);
    expect(mockPrisma.merchant.upsert).toHaveBeenCalledTimes(1);
  });

  it("returns 401 on wrong-signer signature, consumes nonce on failure, and logs safely", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const nonce = generateNonce();
    const session = createSession(nonce, Date.now());
    const message = makeSiweString(nonce);
    const wrongSig = await wrongAccount.signMessage({ message });
    const rawIp = "203.0.113.77";

    const res = await postVerify(makeVerifyReq({ message, signature: wrongSig }, rawIp));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Invalid signature" });

    // Nonce must be consumed even when verify fails
    expect(session.nonce).toBeUndefined();
    expect(session.save).toHaveBeenCalled();

    // Retrying with a real signature against the burned nonce must also fail (single-use)
    const validSig = await account.signMessage({ message });
    const retryRes = await postVerify(makeVerifyReq({ message, signature: validSig }, nextTestIp()));
    expect(retryRes.status).toBe(401);

    const allLogs = [
      ...warnSpy.mock.calls,
      ...errorSpy.mock.calls,
      ...logSpy.mock.calls,
    ]
      .flat()
      .map(String)
      .join(" ");

    expect(warnSpy).toHaveBeenCalled();
    expect(allLogs).toContain(`${account.address.slice(0, 6)}...${account.address.slice(-4)}`);
    expect(allLogs).not.toContain(wrongSig);
    expect(allLogs).not.toContain(nonce);
    expect(allLogs).not.toContain(rawIp);
    expect(allLogs).not.toContain(message);
  });

  it("returns 401 (never 500) on ethers v6 non-canonical s signatures and logs safely", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const nonce = generateNonce();
    const session = createSession(nonce, Date.now());
    const message = makeSiweString(nonce);
    const nonCanonicalSig =
      "0x" +
      "11".repeat(32) +
      "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff" +
      "1b";

    const res = await postVerify(makeVerifyReq({ message, signature: nonCanonicalSig }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Invalid signature" });
    expect(session.nonce).toBeUndefined();

    // Also cover thrown TypeError directly from SiweMessage.prototype.verify
    const nonce2 = generateNonce();
    createSession(nonce2, Date.now());
    const msg2 = makeSiweString(nonce2);
    const validFormatSig = await account.signMessage({ message: msg2 });
    vi.spyOn(SiweMessage.prototype, "verify").mockRejectedValueOnce(
      new TypeError('non-canonical s; use ._s (argument="s", value="0xff...", code=INVALID_ARGUMENT)')
    );

    const res2 = await postVerify(makeVerifyReq({ message: msg2, signature: validFormatSig }));
    expect(res2.status).toBe(401);
    expect(await res2.json()).toEqual({ error: "Invalid signature" });

    const logged = [...warnSpy.mock.calls, ...errorSpy.mock.calls].flat().map(String).join(" ");
    expect(logged).toContain("NON_CANONICAL_SIGNATURE");
    expect(logged).not.toContain("ffffffffffffffff");
    expect(logged).not.toContain(nonce);
    expect(logged).not.toContain(nonce2);
  });

  it("returns 401 on SIWE domain mismatch, malformed message, nonce mismatch, and expired nonce", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    // 1. Domain mismatch rejection from SIWE verify
    const nonce1 = generateNonce();
    const session1 = createSession(nonce1, Date.now());
    const msg1 = makeSiweString(nonce1);
    const sig1 = await account.signMessage({ message: msg1 });
    vi.spyOn(SiweMessage.prototype, "verify").mockRejectedValueOnce({
      success: false,
      error: { type: "Domain does not match provided domain for verification." },
    });

    const domainRes = await postVerify(makeVerifyReq({ message: msg1, signature: sig1 }));
    expect(domainRes.status).toBe(401);
    expect(await domainRes.json()).toEqual({ error: "Invalid signature" });
    expect(session1.nonce).toBeUndefined();

    // 2. Malformed SIWE message
    const nonce2 = generateNonce();
    const session2 = createSession(nonce2, Date.now());
    const malformedRes = await postVerify(
      makeVerifyReq({ message: "not a valid EIP-4361 message", signature: sig1 })
    );
    expect(malformedRes.status).toBe(401);
    expect(await malformedRes.json()).toEqual({ error: "Invalid signature" });
    expect(session2.nonce).toBeUndefined();

    // 3. Nonce mismatch
    const serverNonce = generateNonce();
    const otherNonce = generateNonce();
    const session3 = createSession(serverNonce, Date.now());
    const msgMismatch = makeSiweString(otherNonce);
    const sigMismatch = await account.signMessage({ message: msgMismatch });
    const mismatchRes = await postVerify(makeVerifyReq({ message: msgMismatch, signature: sigMismatch }));
    expect(mismatchRes.status).toBe(401);
    expect(await mismatchRes.json()).toEqual({ error: "Invalid signature" });
    expect(session3.nonce).toBeUndefined();

    // 4. Expired server nonce (> 15 minutes old)
    const oldNonce = generateNonce();
    const session4 = createSession(oldNonce, Date.now() - 16 * 60 * 1000);
    const msgExpired = makeSiweString(oldNonce);
    const sigExpired = await account.signMessage({ message: msgExpired });
    const expiredRes = await postVerify(makeVerifyReq({ message: msgExpired, signature: sigExpired }));
    expect(expiredRes.status).toBe(401);
    expect(await expiredRes.json()).toEqual({ error: "Invalid signature" });
    expect(session4.nonce).toBeUndefined();

    const logged = warnSpy.mock.calls.flat().map(String).join(" ");
    expect(logged).not.toContain(sig1);
    expect(logged).not.toContain(serverNonce);
    expect(logged).not.toContain(oldNonce);
  });

  it("still returns 500 on real server DB faults", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const nonce = generateNonce();
    createSession(nonce, Date.now());
    const message = makeSiweString(nonce);
    const signature = await account.signMessage({ message });

    mockPrisma.merchant.upsert.mockRejectedValueOnce(new Error("ECONNREFUSED postgresql://..."));
    const res = await postVerify(makeVerifyReq({ message, signature }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Authentication failed" });
  });

  it("enforces per-IP rate limits with 429 on both /api/auth/verify (10/min) and /api/auth/nonce (20/min)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const verifyIp = `198.51.100.240`;
    for (let i = 0; i < 10; i++) {
      createSession("nonce_rl", Date.now());
      const res = await postVerify(makeVerifyReq({ message: "bad", signature: "0x1234" }, verifyIp));
      expect(res.status).toBe(401);
    }
    const verifyBlocked = await postVerify(
      makeVerifyReq({ message: "bad", signature: "0x1234" }, verifyIp)
    );
    expect(verifyBlocked.status).toBe(429);

    const nonceIp = `198.51.100.241`;
    for (let i = 0; i < 20; i++) {
      createSession();
      const res = await getNonce(
        new NextRequest("http://localhost:3000/api/auth/nonce", {
          headers: { "x-real-ip": nonceIp },
        })
      );
      expect(res.status).toBe(200);
    }
    const nonceBlocked = await getNonce(
      new NextRequest("http://localhost:3000/api/auth/nonce", {
        headers: { "x-real-ip": nonceIp },
      })
    );
    expect(nonceBlocked.status).toBe(429);
  });
});
