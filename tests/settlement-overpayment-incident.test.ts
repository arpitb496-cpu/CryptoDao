import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { InvoiceStatus, type PrismaClient } from "@prisma/client";
import type { PublicClient } from "viem";

const {
  mockPrisma,
  mockCheckRateLimit,
  mockRecompute,
  mockVerifyAndRecord,
  mockGetServerSession,
  mockRequireMerchant,
  mockAssertOwnership,
  mockGenerateReceiptPdfBuffer,
} = vi.hoisted(() => ({
  mockPrisma: {
    invoice: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
    },
    paymentEvent: {
      findFirst: vi.fn(),
    },
    auditLog: {
      create: vi.fn(),
    },
  },
  mockCheckRateLimit: vi.fn(),
  mockRecompute: vi.fn(),
  mockVerifyAndRecord: vi.fn(),
  mockGetServerSession: vi.fn(),
  mockRequireMerchant: vi.fn(),
  mockAssertOwnership: vi.fn(),
  mockGenerateReceiptPdfBuffer: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: mockPrisma,
}));

vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: mockCheckRateLimit,
}));

vi.mock("@/lib/auth/session", () => ({
  getServerSession: mockGetServerSession,
}));

vi.mock("@/lib/auth/authorization", () => ({
  requireAuthenticatedMerchant: mockRequireMerchant,
  assertInvoiceOwnership: mockAssertOwnership,
}));

vi.mock("@/lib/pdf/generate-invoice-pdf", () => ({
  generateReceiptPdfBuffer: mockGenerateReceiptPdfBuffer,
}));

vi.mock("@/lib/settlement/verification", () => ({
  verifyAndRecordPayment: mockVerifyAndRecord,
}));

vi.mock("@/lib/settlement/settlement-engine", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/settlement/settlement-engine")>();
  return {
    ...actual,
    recomputeInvoiceSettlement: mockRecompute,
  };
});

import { POST as reportPost } from "@/app/api/pay/[publicId]/report/route";
import { GET as payGet } from "@/app/api/pay/[publicId]/route";
import { GET as publicReceiptGet } from "@/app/api/pay/[publicId]/receipt/route";
import { GET as merchantReceiptGet } from "@/app/api/invoices/[id]/receipt/route";
import { GET as exportCsvGet } from "@/app/api/invoices/export/route";
import { selectPaidInvoicesNeedingRecompute } from "@/lib/settlement/reconciliation";

const BLOCK_HASH_PREFIX = "0x" + "aa".repeat(31);
const TX1 = "0x" + "11".repeat(32);
const TX2 = "0x" + "22".repeat(32);
const TX3 = "0x" + "33".repeat(32);
const TX4 = "0x" + "44".repeat(32);
const PUBLIC_ID = "raseed_inv0008_repro_test_00001";

function createInMemorySettlementPrisma(initialState: {
  invoiceStatus: InvoiceStatus;
  amountUsdc: bigint;
  paidAmountUsdc: bigint;
  dueDate: Date;
  events: Array<{
    id: string;
    txHash: string;
    logIndex: number;
    blockNumber: bigint;
    blockHash: string;
    amountUsdc: bigint;
    invalidatedAt: Date | null;
    invalidReason: string | null;
  }>;
}) {
  const state = {
    invoice: {
      id: "inv_0008",
      merchantId: "merch_1",
      status: initialState.invoiceStatus,
      amountUsdc: initialState.amountUsdc,
      paidAmountUsdc: initialState.paidAmountUsdc,
      dueDate: initialState.dueDate,
      merchant: { id: "merch_1" },
    },
    events: initialState.events.map((e) => ({ ...e })),
    auditLogs: [] as Array<{ action: string; details: string }>,
  };

  const txClient = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    invoice: {
      findUnique: vi.fn(async () => ({
        ...state.invoice,
        paymentEvents: [...state.events].sort((a, b) =>
          a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : 0
        ),
      })),
      update: vi.fn(async ({ data }: { data: { paidAmountUsdc: bigint; status: InvoiceStatus } }) => {
        state.invoice.paidAmountUsdc = data.paidAmountUsdc;
        state.invoice.status = data.status;
        return state.invoice;
      }),
    },
    paymentEvent: {
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: { invalidatedAt: Date | null; invalidReason: string | null };
        }) => {
          const ev = state.events.find((e) => e.id === where.id);
          if (ev) {
            ev.invalidatedAt = data.invalidatedAt;
            ev.invalidReason = data.invalidReason;
          }
          return ev ?? {};
        }
      ),
    },
    auditLog: {
      findFirst: vi.fn(async ({ where }: { where: { action: string } }) =>
        state.auditLogs.find((a) => a.action === where.action) ?? null
      ),
      create: vi.fn(async ({ data }: { data: { action: string; details: string } }) => {
        state.auditLogs.push({ action: data.action, details: data.details });
        return data;
      }),
    },
  };

  const prismaClient = {
    invoice: {
      findUnique: vi.fn(async () => ({
        paymentEvents: state.events.map((e) => ({
          blockNumber: e.blockNumber,
          invalidatedAt: e.invalidatedAt,
        })),
      })),
    },
    $transaction: vi.fn(async (fn: (tx: typeof txClient) => Promise<unknown>) =>
      fn(txClient)
    ),
  };

  return { state, txClient, prismaClient: prismaClient as unknown as PrismaClient };
}

function createMockPublicClient(
  latestBlockNumber: bigint,
  hashOverrides?: Record<string, string>
): PublicClient {
  return {
    getBlockNumber: vi.fn(async () => latestBlockNumber),
    getBlock: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => ({
      hash:
        hashOverrides?.[blockNumber.toString()] ??
        `${BLOCK_HASH_PREFIX}${blockNumber.toString(16).padStart(2, "0")}`,
    })),
  } as unknown as PublicClient;
}

describe("INV-0008 Double-Payment, Confirmation, Receipt & Overpayment Fixes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckRateLimit.mockResolvedValue({ success: true });
    mockGetServerSession.mockResolvedValue({ merchantId: "merch_1" });
    mockRequireMerchant.mockReturnValue({ merchantId: "merch_1" });
    mockGenerateReceiptPdfBuffer.mockResolvedValue(Buffer.from("%PDF-1.4 mock"));
  });

  it("settlement engine counts only >=3 confs, never downgrades PAID, raises paidAmountUsdc on late overpayment, and logs OVERPAYMENT_RECEIVED once", async () => {
    const { recomputeInvoiceSettlement: realRecompute } =
      await vi.importActual<typeof import("@/lib/settlement/settlement-engine")>(
        "@/lib/settlement/settlement-engine"
      );
    const futureDue = new Date(Date.now() + 86_400_000);
    const b1 = 100n;
    const b2 = 105n;
    const b3 = 110n;
    const b4 = 113n;

    const { state, prismaClient } = createInMemorySettlementPrisma({
      invoiceStatus: InvoiceStatus.PARTIALLY_PAID,
      amountUsdc: 6_000_000n,
      paidAmountUsdc: 3_123_450n,
      dueDate: futureDue,
      events: [
        {
          id: "e1",
          txHash: TX1,
          logIndex: 0,
          blockNumber: b1,
          blockHash: `${BLOCK_HASH_PREFIX}${b1.toString(16).padStart(2, "0")}`,
          amountUsdc: 2_123_450n,
          invalidatedAt: null,
          invalidReason: null,
        },
        {
          id: "e2",
          txHash: TX2,
          logIndex: 0,
          blockNumber: b2,
          blockHash: `${BLOCK_HASH_PREFIX}${b2.toString(16).padStart(2, "0")}`,
          amountUsdc: 1_000_000n,
          invalidatedAt: null,
          invalidReason: null,
        },
        {
          id: "e3",
          txHash: TX3,
          logIndex: 0,
          blockNumber: b3,
          blockHash: `${BLOCK_HASH_PREFIX}${b3.toString(16).padStart(2, "0")}`,
          amountUsdc: 2_876_550n,
          invalidatedAt: null,
          invalidReason: null,
        },
      ],
    });

    // Step 1: TX3 has only 1 confirmation (latestBlock=110) -> excluded from sum, stays PARTIALLY_PAID
    const step1 = await realRecompute("inv_0008", {
      prismaClient,
      publicClient: createMockPublicClient(110n),
      confirmations: 3,
    });
    expect(step1.paidAmountUsdc).toBe(3_123_450n);
    expect(step1.newStatus).toBe(InvoiceStatus.PARTIALLY_PAID);
    expect(step1.eventConfirmations[TX3]).toBe(1);
    expect(step1.validTxHashes).not.toContain(TX3);

    // Step 2: TX3 hits 3 confirmations (latestBlock=112) -> PAID at exact 6.00 USDC
    const step2 = await realRecompute("inv_0008", {
      prismaClient,
      publicClient: createMockPublicClient(112n),
      confirmations: 3,
    });
    expect(step2.paidAmountUsdc).toBe(6_000_000n);
    expect(step2.newStatus).toBe(InvoiceStatus.PAID);
    expect(step2.validTxHashes).toContain(TX3);
    expect(step2.isOverpaid).toBe(false);

    // Step 3: TX4 (duplicate 2.87655) confirms while already PAID (latestBlock=115) -> 8.87655 USDC, AuditLog once
    state.events.push({
      id: "e4",
      txHash: TX4,
      logIndex: 0,
      blockNumber: b4,
      blockHash: `${BLOCK_HASH_PREFIX}${b4.toString(16).padStart(2, "0")}`,
      amountUsdc: 2_876_550n,
      invalidatedAt: null,
      invalidReason: null,
    });

    const step3 = await realRecompute("inv_0008", {
      prismaClient,
      publicClient: createMockPublicClient(115n),
      confirmations: 3,
    });
    expect(step3.previousStatus).toBe(InvoiceStatus.PAID);
    expect(step3.newStatus).toBe(InvoiceStatus.PAID);
    expect(step3.paidAmountUsdc).toBe(8_876_550n);
    expect(step3.isOverpaid).toBe(true);
    expect(state.auditLogs.filter((l) => l.action === "OVERPAYMENT_RECEIVED")).toHaveLength(1);

    // Polling recompute again must NOT duplicate OVERPAYMENT_RECEIVED in AuditLog
    await realRecompute("inv_0008", {
      prismaClient,
      publicClient: createMockPublicClient(116n),
      confirmations: 3,
    });
    expect(state.auditLogs.filter((l) => l.action === "OVERPAYMENT_RECEIVED")).toHaveLength(1);
  });

  it("never lowers paidAmountUsdc or downgrades PAID when RPC returns a lagging latestBlockNumber", async () => {
    const { recomputeInvoiceSettlement: realRecompute } =
      await vi.importActual<typeof import("@/lib/settlement/settlement-engine")>(
        "@/lib/settlement/settlement-engine"
      );
    const futureDue = new Date(Date.now() + 86_400_000);
    const b1 = 100n;
    const b2 = 105n;
    const b3 = 110n;

    const { state, txClient, prismaClient } = createInMemorySettlementPrisma({
      invoiceStatus: InvoiceStatus.PAID,
      amountUsdc: 6_000_000n,
      paidAmountUsdc: 6_000_000n,
      dueDate: futureDue,
      events: [
        {
          id: "e1",
          txHash: TX1,
          logIndex: 0,
          blockNumber: b1,
          blockHash: `${BLOCK_HASH_PREFIX}${b1.toString(16).padStart(2, "0")}`,
          amountUsdc: 2_123_450n,
          invalidatedAt: null,
          invalidReason: null,
        },
        {
          id: "e2",
          txHash: TX2,
          logIndex: 0,
          blockNumber: b2,
          blockHash: `${BLOCK_HASH_PREFIX}${b2.toString(16).padStart(2, "0")}`,
          amountUsdc: 1_000_000n,
          invalidatedAt: null,
          invalidReason: null,
        },
        {
          id: "e3",
          txHash: TX3,
          logIndex: 0,
          blockNumber: b3,
          blockHash: `${BLOCK_HASH_PREFIX}${b3.toString(16).padStart(2, "0")}`,
          amountUsdc: 2_876_550n,
          invalidatedAt: null,
          invalidReason: null,
        },
      ],
    });

    // Case 1: RPC tip equals b3 (110) so TX3 appears < 3 confirmations, while invalidatedReorgCount === 0
    const laggingSameBlock = await realRecompute("inv_0008", {
      prismaClient,
      publicClient: createMockPublicClient(110n),
      confirmations: 3,
    });
    expect(laggingSameBlock.invalidatedReorgCount).toBe(0);
    expect(laggingSameBlock.paidAmountUsdc).toBe(6_000_000n);
    expect(laggingSameBlock.newStatus).toBe(InvoiceStatus.PAID);
    expect(laggingSameBlock.isOverpaid).toBe(false);
    expect(state.invoice.paidAmountUsdc).toBe(6_000_000n);
    expect(state.invoice.status).toBe(InvoiceStatus.PAID);

    // Case 2: RPC tip is behind highest stored non-invalidated block (109 < 110) -> STALE_RPC_TIP, zero DB mutations
    vi.clearAllMocks();
    const staleTip = await realRecompute("inv_0008", {
      prismaClient,
      publicClient: createMockPublicClient(109n),
      confirmations: 3,
    });
    expect(staleTip.warnings).toContain("STALE_RPC_TIP");
    expect(staleTip.paidAmountUsdc).toBe(6_000_000n);
    expect(staleTip.newStatus).toBe(InvoiceStatus.PAID);
    expect(staleTip.isOverpaid).toBe(false);
    expect(txClient.invoice.update).not.toHaveBeenCalled();
    expect(txClient.paymentEvent.update).not.toHaveBeenCalled();

    // Case 3: Overpaid invoice (8.87655 on 6.00) keeps consistent isOverpaid & paidAmountUsdc on lagging node
    const b4 = 113n;
    state.invoice.paidAmountUsdc = 8_876_550n;
    state.events.push({
      id: "e4",
      txHash: TX4,
      logIndex: 0,
      blockNumber: b4,
      blockHash: `${BLOCK_HASH_PREFIX}${b4.toString(16).padStart(2, "0")}`,
      amountUsdc: 2_876_550n,
      invalidatedAt: null,
      invalidReason: null,
    });
    const overpaidLagging = await realRecompute("inv_0008", {
      prismaClient,
      publicClient: createMockPublicClient(113n),
      confirmations: 3,
    });
    expect(overpaidLagging.paidAmountUsdc).toBe(8_876_550n);
    expect(overpaidLagging.newStatus).toBe(InvoiceStatus.PAID);
    expect(overpaidLagging.isOverpaid).toBe(true);
  });

  it("real reorg (canonical block hash mismatch) still lowers paidAmountUsdc and downgrades PAID status", async () => {
    const { recomputeInvoiceSettlement: realRecompute } =
      await vi.importActual<typeof import("@/lib/settlement/settlement-engine")>(
        "@/lib/settlement/settlement-engine"
      );
    const futureDue = new Date(Date.now() + 86_400_000);
    const orphanedHash = "0x" + "ff".repeat(32);

    // Partial downgrade: PAID -> PARTIALLY_PAID when TX3 is reorg-invalidated
    const partialReorg = createInMemorySettlementPrisma({
      invoiceStatus: InvoiceStatus.PAID,
      amountUsdc: 6_000_000n,
      paidAmountUsdc: 6_000_000n,
      dueDate: futureDue,
      events: [
        {
          id: "e1",
          txHash: TX1,
          logIndex: 0,
          blockNumber: 100n,
          blockHash: `${BLOCK_HASH_PREFIX}${(100n).toString(16).padStart(2, "0")}`,
          amountUsdc: 2_123_450n,
          invalidatedAt: null,
          invalidReason: null,
        },
        {
          id: "e2",
          txHash: TX2,
          logIndex: 0,
          blockNumber: 105n,
          blockHash: `${BLOCK_HASH_PREFIX}${(105n).toString(16).padStart(2, "0")}`,
          amountUsdc: 1_000_000n,
          invalidatedAt: null,
          invalidReason: null,
        },
        {
          id: "e3",
          txHash: TX3,
          logIndex: 0,
          blockNumber: 110n,
          blockHash: `${BLOCK_HASH_PREFIX}${(110n).toString(16).padStart(2, "0")}`,
          amountUsdc: 2_876_550n,
          invalidatedAt: null,
          invalidReason: null,
        },
      ],
    });

    const partialResult = await realRecompute("inv_0008", {
      prismaClient: partialReorg.prismaClient,
      publicClient: createMockPublicClient(115n, { "110": orphanedHash }),
      confirmations: 3,
    });
    expect(partialResult.invalidatedReorgCount).toBe(1);
    expect(partialResult.paidAmountUsdc).toBe(3_123_450n);
    expect(partialResult.newStatus).toBe(InvoiceStatus.PARTIALLY_PAID);
    expect(partialReorg.state.invoice.paidAmountUsdc).toBe(3_123_450n);
    expect(partialReorg.state.invoice.status).toBe(InvoiceStatus.PARTIALLY_PAID);
    expect(partialReorg.state.auditLogs.some((l) => l.action === "REORG_EVENT_INVALIDATED")).toBe(true);

    // Full downgrade: PAID -> SENT when the sole 6.00 USDC event is reorg-invalidated
    const fullReorg = createInMemorySettlementPrisma({
      invoiceStatus: InvoiceStatus.PAID,
      amountUsdc: 6_000_000n,
      paidAmountUsdc: 6_000_000n,
      dueDate: futureDue,
      events: [
        {
          id: "e1",
          txHash: TX1,
          logIndex: 0,
          blockNumber: 100n,
          blockHash: `${BLOCK_HASH_PREFIX}${(100n).toString(16).padStart(2, "0")}`,
          amountUsdc: 6_000_000n,
          invalidatedAt: null,
          invalidReason: null,
        },
      ],
    });

    const fullResult = await realRecompute("inv_0008", {
      prismaClient: fullReorg.prismaClient,
      publicClient: createMockPublicClient(110n, { "100": orphanedHash }),
      confirmations: 3,
    });
    expect(fullResult.invalidatedReorgCount).toBe(1);
    expect(fullResult.paidAmountUsdc).toBe(0n);
    expect(fullResult.newStatus).toBe(InvoiceStatus.SENT);
    expect(fullReorg.state.invoice.paidAmountUsdc).toBe(0n);
    expect(fullReorg.state.invoice.status).toBe(InvoiceStatus.SENT);
  });

  it("POST /api/pay/[publicId]/report recomputes even when invoice is PAID and exposes txConfirmed & confirmation counts", async () => {
    mockPrisma.paymentEvent.findFirst.mockResolvedValue({
      id: "ev_3",
      txHash: TX3,
      invoice: { id: "inv_0008" },
    });
    mockRecompute.mockResolvedValue({
      invoiceId: "inv_0008",
      previousStatus: InvoiceStatus.PARTIALLY_PAID,
      newStatus: InvoiceStatus.PARTIALLY_PAID,
      paidAmountUsdc: 3_123_450n,
      requiredConfirmations: 3,
      eventConfirmations: { [TX3]: 1 },
      validTxHashes: [TX1, TX2],
    });

    const req1 = new NextRequest(`http://localhost/api/pay/${PUBLIC_ID}/report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicId: PUBLIC_ID, txHash: TX3 }),
    });
    const res1 = await reportPost(req1, {
      params: Promise.resolve({ publicId: PUBLIC_ID }),
    });
    const json1 = await res1.json();

    expect(mockRecompute).toHaveBeenCalledWith("inv_0008");
    expect(json1.status).toBe("PARTIALLY_PAID");
    expect(json1.txConfirmed).toBe(false);
    expect(json1.confirmationsCount).toBe(1);
    expect(json1.requiredConfirmations).toBe(3);

    // Now even on an already-PAID invoice with a 4th overpayment tx, recompute runs & updates paidAmountUsdc
    mockPrisma.paymentEvent.findFirst.mockResolvedValue({
      id: "ev_4",
      txHash: TX4,
      invoice: { id: "inv_0008" },
    });
    mockRecompute.mockResolvedValue({
      invoiceId: "inv_0008",
      previousStatus: InvoiceStatus.PAID,
      newStatus: InvoiceStatus.PAID,
      paidAmountUsdc: 8_876_550n,
      requiredConfirmations: 3,
      eventConfirmations: { [TX4]: 3 },
      validTxHashes: [TX1, TX2, TX3, TX4],
    });

    const req2 = new NextRequest(`http://localhost/api/pay/${PUBLIC_ID}/report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicId: PUBLIC_ID, txHash: TX4 }),
    });
    const res2 = await reportPost(req2, {
      params: Promise.resolve({ publicId: PUBLIC_ID }),
    });
    const json2 = await res2.json();

    expect(mockRecompute).toHaveBeenCalledTimes(2);
    expect(json2.status).toBe("PAID");
    expect(json2.paidAmountUsdc).toBe("8876550");
    expect(json2.txConfirmed).toBe(true);
    expect(json2.confirmationsCount).toBe(3);
  });

  it("GET /api/pay/[publicId] exposes pendingPaidUsdc, hasPendingPayment, and payableRemainingUsdc", async () => {
    mockPrisma.invoice.findUnique.mockResolvedValue({
      publicId: PUBLIC_ID,
      onchainInvoiceId: "0x" + "55".repeat(32),
      title: "INV-0008",
      notes: null,
      currencyDisplay: "USDC",
      amountUsdc: 6_000_000n,
      paidAmountUsdc: 3_123_450n,
      dueDate: new Date(Date.now() + 86_400_000),
      status: InvoiceStatus.PARTIALLY_PAID,
      merchant: {
        displayName: "Merchant",
        businessName: null,
        walletAddress: "0x71C7656EC7ab88b098defB751B7401B5f6d8976F",
      },
      items: [],
      paymentEvents: [
        { amountUsdc: 2_123_450n },
        { amountUsdc: 1_000_000n },
        { amountUsdc: 2_876_550n }, // Pending < 3 confs
      ],
    });

    const req = new NextRequest(`http://localhost/api/pay/${PUBLIC_ID}`);
    const res = await payGet(req, {
      params: Promise.resolve({ publicId: PUBLIC_ID }),
    });
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.remainingUsdc).toBe("2876550");
    expect(data.pendingPaidUsdc).toBe("2876550");
    expect(data.hasPendingPayment).toBe(true);
    expect(data.payableRemainingUsdc).toBe("0");
  });

  it("reconciliation selects PAID invoices whose non-invalidated sum differs from paidAmountUsdc or with events <24h old", () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    const recent = new Date("2026-12-03T06:00:00.000Z");
    const old = new Date("2026-11-20T12:00:00.000Z");

    const ids = selectPaidInvoicesNeedingRecompute(
      [
        {
          id: "paid_stale_overpayment",
          paidAmountUsdc: 6_000_000n,
          paymentEvents: [
            { amountUsdc: 6_000_000n, confirmedAt: old },
            { amountUsdc: 2_876_550n, confirmedAt: old },
          ],
        },
        {
          id: "paid_recent_event",
          paidAmountUsdc: 6_000_000n,
          paymentEvents: [{ amountUsdc: 6_000_000n, confirmedAt: recent }],
        },
        {
          id: "paid_old_clean",
          paidAmountUsdc: 6_000_000n,
          paymentEvents: [{ amountUsdc: 6_000_000n, confirmedAt: old }],
        },
      ],
      now
    );

    expect(ids).toEqual(["paid_stale_overpayment", "paid_recent_event"]);
  });

  it("receipt routes filter invalidatedAt: null and separate unconfirmed events from Settled Payments", async () => {
    const baseInvoice = {
      invoiceNumber: "INV-0008",
      publicId: PUBLIC_ID,
      title: "INV-0008",
      status: InvoiceStatus.PARTIALLY_PAID,
      dueDate: new Date(Date.now() + 86_400_000),
      amountUsdc: 6_000_000n,
      paidAmountUsdc: 3_123_450n,
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      merchantId: "merch_1",
      merchant: {
        displayName: "Merchant",
        businessName: "Studio",
        walletAddress: "0x71C7656EC7ab88b098defB751B7401B5f6d8976F",
      },
      paymentEvents: [
        {
          txHash: TX1,
          payerAddress: "0x3333333333333333333333333333333333333333",
          amountUsdc: 2_123_450n,
          blockNumber: 100n,
          confirmedAt: new Date("2026-12-01T01:00:00.000Z"),
        },
        {
          txHash: TX2,
          payerAddress: "0x3333333333333333333333333333333333333333",
          amountUsdc: 1_000_000n,
          blockNumber: 105n,
          confirmedAt: new Date("2026-12-02T01:00:00.000Z"),
        },
        {
          txHash: TX3,
          payerAddress: "0x3333333333333333333333333333333333333333",
          amountUsdc: 2_876_550n,
          blockNumber: 110n,
          confirmedAt: new Date("2026-12-02T02:00:00.000Z"),
        },
      ],
    };

    mockPrisma.invoice.findUnique.mockResolvedValue(baseInvoice);
    await publicReceiptGet(
      new NextRequest(`http://localhost/api/pay/${PUBLIC_ID}/receipt`),
      { params: Promise.resolve({ publicId: PUBLIC_ID }) }
    );
    expect(mockPrisma.invoice.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          paymentEvents: expect.objectContaining({
            where: { invalidatedAt: null },
          }),
        }),
      })
    );
    expect(mockGenerateReceiptPdfBuffer).toHaveBeenCalledWith(
      expect.objectContaining({
        totalPaidAmountUsdc: 3_123_450n,
        paymentEvents: expect.arrayContaining([
          expect.objectContaining({ txHash: TX1 }),
          expect.objectContaining({ txHash: TX2 }),
        ]),
        pendingPaymentEvents: [expect.objectContaining({ txHash: TX3 })],
      })
    );

    vi.clearAllMocks();
    mockCheckRateLimit.mockResolvedValue({ success: true });
    mockGetServerSession.mockResolvedValue({ merchantId: "merch_1" });
    mockRequireMerchant.mockReturnValue({ merchantId: "merch_1" });
    mockGenerateReceiptPdfBuffer.mockResolvedValue(Buffer.from("%PDF-1.4 mock"));
    mockPrisma.invoice.findUnique.mockResolvedValue(baseInvoice);

    await merchantReceiptGet(
      new NextRequest("http://localhost/api/invoices/inv_0008/receipt"),
      { params: Promise.resolve({ id: "inv_0008" }) }
    );
    expect(mockPrisma.invoice.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          paymentEvents: expect.objectContaining({
            where: { invalidatedAt: null },
          }),
        }),
      })
    );
    expect(mockGenerateReceiptPdfBuffer).toHaveBeenCalledWith(
      expect.objectContaining({
        totalPaidAmountUsdc: 3_123_450n,
        pendingPaymentEvents: [expect.objectContaining({ txHash: TX3 })],
      })
    );
  });

  it("CSV export formats large USDC sums without thousands comma separators", async () => {
    mockPrisma.invoice.findMany.mockResolvedValue([
      {
        invoiceNumber: "INV-1234",
        publicId: PUBLIC_ID,
        title: "Large Invoice",
        clientName: "Alice",
        clientEmail: "alice@example.com",
        dueDate: new Date("2026-12-30T00:00:00.000Z"),
        status: InvoiceStatus.PAID,
        amountUsdc: 1_234_500_000n,
        paidAmountUsdc: 2_123_450_000n,
        createdAt: new Date("2026-12-01T00:00:00.000Z"),
      },
    ]);

    const res = await exportCsvGet();
    const csv = await res.text();

    expect(res.status).toBe(200);
    expect(csv).toContain(",PAID,1234.50,2123.45,");
    expect(csv).not.toContain("1,234.50");
    expect(csv).not.toContain("2,123.45");
    const lines = csv.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1].split(",")).toHaveLength(10);
  });
});
