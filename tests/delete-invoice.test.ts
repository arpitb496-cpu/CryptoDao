import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { InvoiceStatus } from "@prisma/client";
import { evaluateInvoiceDeletePolicy } from "@/lib/invoice-delete";

const mockSession = vi.hoisted(() => ({
  getServerSession: vi.fn(),
}));

const mockCsrf = vi.hoisted(() => ({
  verifyRequestOrigin: vi.fn(() => ({ valid: true })),
}));

const mockRateLimit = vi.hoisted(() => ({
  checkRateLimit: vi.fn(async () => ({ success: true, remaining: 29 })),
}));

const mockNetwork = vi.hoisted(() => ({
  CURRENT_NETWORK: {
    isTestnet: true,
    chainId: 43113,
    chain: { id: 43113 },
    name: "Avalanche Fuji",
    rpcUrl: "https://api.avax-test.network/ext/bc/C/rpc",
    routerAddress: "0x0000000000000000000000000000000000000001",
    usdcAddress: "0x0000000000000000000000000000000000000002",
  },
}));

const mockTx = vi.hoisted(() => ({
  $queryRaw: vi.fn(async () => [{ acquired: true }]),
  auditLog: { create: vi.fn() },
  paymentEvent: { deleteMany: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
  invoiceItem: { deleteMany: vi.fn() },
  invoice: { delete: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(async () => []), create: vi.fn(), update: vi.fn() },
  reconciliationCursor: { findUnique: vi.fn(), upsert: vi.fn() },
}));

const mockPrisma = vi.hoisted(() => ({
  invoice: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(async () => 2),
    create: vi.fn(),
  },
  $transaction: vi.fn(async (cb: (tx: typeof mockTx) => Promise<unknown>) => cb(mockTx)),
}));

vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return {
    ...actual,
    getServerSession: mockSession.getServerSession,
  };
});

vi.mock("@/lib/auth/csrf", () => mockCsrf);
vi.mock("@/lib/rate-limit", () => mockRateLimit);
vi.mock("@/config/network", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/config/network")>();
  return {
    ...actual,
    CURRENT_NETWORK: mockNetwork.CURRENT_NETWORK,
  };
});
vi.mock("@/lib/db", () => ({
  prisma: mockPrisma,
}));
vi.mock("@/lib/db/prisma", () => ({
  prisma: mockPrisma,
}));

import { DELETE } from "@/app/api/invoices/[id]/route";
import { GET } from "@/app/api/invoices/route";
import { verifyAndRecordPayment } from "@/lib/settlement/verification";
import { runReconciliation } from "@/lib/settlement/reconciliation";

describe("evaluateInvoiceDeletePolicy (canDelete & deleteWarning)", () => {
  const futureDate = new Date(Date.now() + 86_400_000);

  it("allows DRAFT, CANCELLED, EXPIRED without payments on both mainnet and testnet", () => {
    for (const status of [InvoiceStatus.DRAFT, InvoiceStatus.CANCELLED, InvoiceStatus.EXPIRED]) {
      for (const isTestnet of [false, true]) {
        const res = evaluateInvoiceDeletePolicy({
          status,
          dueDate: futureDate,
          paymentEventCount: 0,
          isTestnet,
        });
        expect(res.canDelete).toBe(true);
        expect(res.deleteWarning).toBe("none");
      }
    }
  });

  it("treats past-due SENT invoice with 0 payments as EXPIRED and deletable", () => {
    const pastDate = new Date(Date.now() - 86_400_000);
    const res = evaluateInvoiceDeletePolicy({
      status: InvoiceStatus.SENT,
      dueDate: pastDate,
      paymentEventCount: 0,
      isTestnet: false,
    });
    expect(res.canDelete).toBe(true);
    expect(res.deleteWarning).toBe("none");
  });

  it("blocks SENT, PARTIALLY_PAID, PAID or any paymentEventCount > 0 on mainnet", () => {
    const sent = evaluateInvoiceDeletePolicy({
      status: InvoiceStatus.SENT,
      dueDate: futureDate,
      paymentEventCount: 0,
      isTestnet: false,
    });
    expect(sent.canDelete).toBe(false);
    expect(sent.reason).toContain("Cancel it first");

    const paid = evaluateInvoiceDeletePolicy({
      status: InvoiceStatus.PAID,
      dueDate: futureDate,
      paymentEventCount: 1,
      isTestnet: false,
    });
    expect(paid.canDelete).toBe(false);
    expect(paid.deleteWarning).toBe("has_payment");

    const draftWithPayment = evaluateInvoiceDeletePolicy({
      status: InvoiceStatus.DRAFT,
      dueDate: futureDate,
      paymentEventCount: 1,
      isTestnet: false,
    });
    expect(draftWithPayment.canDelete).toBe(false);
    expect(draftWithPayment.deleteWarning).toBe("has_payment");
  });

  it("allows SENT, PARTIALLY_PAID, PAID on testnet with appropriate deleteWarning", () => {
    const sent = evaluateInvoiceDeletePolicy({
      status: InvoiceStatus.SENT,
      dueDate: futureDate,
      paymentEventCount: 0,
      isTestnet: true,
    });
    expect(sent.canDelete).toBe(true);
    expect(sent.deleteWarning).toBe("none");

    const paid = evaluateInvoiceDeletePolicy({
      status: InvoiceStatus.PAID,
      dueDate: futureDate,
      paymentEventCount: 1,
      isTestnet: true,
    });
    expect(paid.canDelete).toBe(true);
    expect(paid.deleteWarning).toBe("has_payment");
  });
});

describe("DELETE /api/invoices/[id] & GET /api/invoices", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCsrf.verifyRequestOrigin.mockReturnValue({ valid: true });
    mockRateLimit.checkRateLimit.mockResolvedValue({ success: true, remaining: 29 });
    mockNetwork.CURRENT_NETWORK.isTestnet = true;
    mockSession.getServerSession.mockResolvedValue({
      merchantId: "merchant-1",
      address: "0x1111111111111111111111111111111111111111",
    });
  });

  function makeDeleteReq(id = "inv-1") {
    return [
      new NextRequest(`http://localhost:3000/api/invoices/${id}`, { method: "DELETE" }),
      { params: Promise.resolve({ id }) },
    ] as const;
  }

  it("returns 401 when there is no merchant session", async () => {
    mockSession.getServerSession.mockResolvedValue(null);
    const [req, ctx] = makeDeleteReq();
    const res = await DELETE(req, ctx);
    expect(res.status).toBe(401);
  });

  it("returns 404 when invoice belongs to another merchant", async () => {
    mockPrisma.invoice.findUnique.mockResolvedValue({
      id: "inv-other",
      merchantId: "merchant-2",
      invoiceNumber: "INV-0099",
      status: InvoiceStatus.DRAFT,
      dueDate: new Date(Date.now() + 86_400_000),
      _count: { paymentEvents: 0 },
    });
    const [req, ctx] = makeDeleteReq("inv-other");
    const res = await DELETE(req, ctx);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe("Invoice not found");
  });

  it("returns 409 on mainnet for PAID, SENT, and invoices with payment events", async () => {
    mockNetwork.CURRENT_NETWORK.isTestnet = false;
    const futureDate = new Date(Date.now() + 86_400_000);

    mockPrisma.invoice.findUnique.mockResolvedValueOnce({
      id: "inv-paid",
      merchantId: "merchant-1",
      invoiceNumber: "INV-0001",
      status: InvoiceStatus.PAID,
      dueDate: futureDate,
      _count: { paymentEvents: 1 },
    });
    let res = await DELETE(...makeDeleteReq("inv-paid"));
    expect(res.status).toBe(409);

    mockPrisma.invoice.findUnique.mockResolvedValueOnce({
      id: "inv-sent",
      merchantId: "merchant-1",
      invoiceNumber: "INV-0002",
      status: InvoiceStatus.SENT,
      dueDate: futureDate,
      _count: { paymentEvents: 0 },
    });
    res = await DELETE(...makeDeleteReq("inv-sent"));
    expect(res.status).toBe(409);
    const sentBody = await res.json();
    expect(sentBody.error).toContain("Cancel it first");

    mockPrisma.invoice.findUnique.mockResolvedValueOnce({
      id: "inv-with-pay",
      merchantId: "merchant-1",
      invoiceNumber: "INV-0003",
      status: InvoiceStatus.DRAFT,
      dueDate: futureDate,
      _count: { paymentEvents: 2 },
    });
    res = await DELETE(...makeDeleteReq("inv-with-pay"));
    expect(res.status).toBe(409);
  });

  it("returns 200 on testnet for PAID invoice with payments and deletes paymentEvents, items, and invoice in one transaction", async () => {
    mockNetwork.CURRENT_NETWORK.isTestnet = true;
    mockPrisma.invoice.findUnique.mockResolvedValue({
      id: "inv-paid-testnet",
      merchantId: "merchant-1",
      invoiceNumber: "INV-0006",
      status: InvoiceStatus.PAID,
      dueDate: new Date(Date.now() + 86_400_000),
      _count: { paymentEvents: 1 },
    });

    const res = await DELETE(...makeDeleteReq("inv-paid-testnet"));
    expect(res.status).toBe(200);
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(mockTx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(mockTx.paymentEvent.deleteMany).toHaveBeenCalledWith({
      where: { invoiceId: "inv-paid-testnet" },
    });
    expect(mockTx.invoiceItem.deleteMany).toHaveBeenCalledWith({
      where: { invoiceId: "inv-paid-testnet" },
    });
    expect(mockTx.invoice.delete).toHaveBeenCalledWith({
      where: { id: "inv-paid-testnet" },
    });
  });

  it("returns 200 for DRAFT, CANCELLED, EXPIRED without payments on mainnet", async () => {
    mockNetwork.CURRENT_NETWORK.isTestnet = false;
    const futureDate = new Date(Date.now() + 86_400_000);

    for (const status of [InvoiceStatus.DRAFT, InvoiceStatus.CANCELLED, InvoiceStatus.EXPIRED]) {
      vi.clearAllMocks();
      mockCsrf.verifyRequestOrigin.mockReturnValue({ valid: true });
      mockRateLimit.checkRateLimit.mockResolvedValue({ success: true, remaining: 29 });
      mockSession.getServerSession.mockResolvedValue({
        merchantId: "merchant-1",
        address: "0x1111111111111111111111111111111111111111",
      });
      mockPrisma.invoice.findUnique.mockResolvedValue({
        id: `inv-${status}`,
        merchantId: "merchant-1",
        invoiceNumber: `INV-${status}`,
        status,
        dueDate: futureDate,
        _count: { paymentEvents: 0 },
      });

      const res = await DELETE(...makeDeleteReq(`inv-${status}`));
      expect(res.status).toBe(200);
      expect(mockTx.invoice.delete).toHaveBeenCalledWith({
        where: { id: `inv-${status}` },
      });
    }
  });

  it("GET /api/invoices includes server-computed canDelete and deleteWarning", async () => {
    mockNetwork.CURRENT_NETWORK.isTestnet = false;
    const futureDate = new Date(Date.now() + 86_400_000);

    mockPrisma.invoice.findMany.mockResolvedValue([
      {
        id: "inv-1",
        publicId: "pub-1",
        invoiceNumber: "INV-0001",
        title: "Draft",
        clientName: "Alice",
        clientEmail: null,
        status: InvoiceStatus.DRAFT,
        amountUsdc: 100_000_000n,
        paidAmountUsdc: 0n,
        dueDate: futureDate,
        createdAt: new Date(),
        items: [],
        _count: { paymentEvents: 0 },
      },
      {
        id: "inv-2",
        publicId: "pub-2",
        invoiceNumber: "INV-0002",
        title: "Paid",
        clientName: "Bob",
        clientEmail: null,
        status: InvoiceStatus.PAID,
        amountUsdc: 200_000_000n,
        paidAmountUsdc: 200_000_000n,
        dueDate: futureDate,
        createdAt: new Date(),
        items: [],
        _count: { paymentEvents: 1 },
      },
    ]);

    const req = new NextRequest("http://localhost:3000/api/invoices");
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.invoices).toHaveLength(2);
    expect(body.invoices[0].canDelete).toBe(true);
    expect(body.invoices[0].deleteWarning).toBe("none");
    expect(body.invoices[1].canDelete).toBe(false);
    expect(body.invoices[1].deleteWarning).toBe("has_payment");
  });
});

describe("Settlement safety when Paid event arrives for a deleted invoice", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("verifyAndRecordPayment returns 404 and never recreates a deleted invoice", async () => {
    mockPrisma.invoice.findUnique.mockResolvedValue(null);

    const res = await verifyAndRecordPayment({
      publicId: "deleted_pub_id",
      txHash: ("0x" + "ab".repeat(32)) as `0x${string}`,
      prismaClient: mockPrisma as unknown as Parameters<typeof verifyAndRecordPayment>[0]["prismaClient"],
    });

    expect(res.success).toBe(false);
    expect(res.statusCode).toBe(404);
    expect(res.error).toBe("Invoice not found");
    expect(mockPrisma.invoice.create).not.toHaveBeenCalled();
    expect(mockTx.invoice.create).not.toHaveBeenCalled();
    expect(mockTx.paymentEvent.create).not.toHaveBeenCalled();
  });

  it("runReconciliation safely skips Paid logs for deleted invoices without crashing or recreating", async () => {
    mockTx.reconciliationCursor.findUnique.mockResolvedValue({ lastBlockNumber: 990n });
    mockTx.paymentEvent.findFirst.mockResolvedValue(null);
    mockTx.invoice.findFirst.mockResolvedValue(null);

    const mockPublicClient = {
      getBlockNumber: vi.fn(async () => 1000n),
      getLogs: vi.fn(async () => [
        {
          transactionHash: ("0x" + "aa".repeat(32)) as `0x${string}`,
          logIndex: 0,
          blockHash: ("0x" + "bb".repeat(32)) as `0x${string}`,
          blockNumber: 995n,
          args: {
            invoiceId: ("0x" + "11".repeat(32)) as `0x${string}`,
            merchant: "0x1111111111111111111111111111111111111111" as `0x${string}`,
            payer: "0x2222222222222222222222222222222222222222" as `0x${string}`,
            amount: 1_000_000n,
            fee: 0n,
          },
        },
      ]),
    };

    const result = await runReconciliation({
      publicClient: mockPublicClient as unknown as Parameters<typeof runReconciliation>[0] extends {
        publicClient?: infer P;
      }
        ? P
        : never,
      prismaClient: mockPrisma as unknown as Parameters<typeof runReconciliation>[0] extends {
        prismaClient?: infer P;
      }
        ? P
        : never,
    });
    expect(result.logsFound).toBe(1);
    expect(result.newEventsStored).toBe(0);
    expect(result.invoicesSettled).toBe(0);
    expect(mockTx.invoice.create).not.toHaveBeenCalled();
    expect(mockTx.paymentEvent.create).not.toHaveBeenCalled();
  });
});
