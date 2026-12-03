import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { InvoiceStatus } from "@prisma/client";

const mockPrisma = vi.hoisted(() => ({
  invoice: {
    findUnique: vi.fn(),
  },
}));

const mockGenerateReceiptPdfBuffer = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<Buffer>>(async () =>
    Buffer.from("%PDF-1.4\n%mock-receipt-pdf\n")
  )
);

vi.mock("@/lib/db", () => ({
  prisma: mockPrisma,
}));

vi.mock("@/lib/pdf/generate-invoice-pdf", () => ({
  generateReceiptPdfBuffer: mockGenerateReceiptPdfBuffer,
}));

import { GET } from "@/app/api/pay/[publicId]/receipt/route";

describe("GET /api/pay/[publicId]/receipt", () => {
  let ipCounter = 1;
  const nextIp = () => `198.51.100.${ipCounter++}`;

  function makeReq(publicId: string, ip = nextIp()) {
    return [
      new NextRequest(`http://localhost:3000/api/pay/${publicId}/receipt`, {
        method: "GET",
        headers: { "x-real-ip": ip },
      }),
      { params: Promise.resolve({ publicId }) },
    ] as const;
  }

  function makeConfirmedInvoice(status: InvoiceStatus = InvoiceStatus.PAID) {
    return {
      publicId: "raseed_public_inv_0006",
      invoiceNumber: "INV-0006",
      title: "Frontend Audit",
      amountUsdc: 500_000_000n,
      paidAmountUsdc: status === InvoiceStatus.PAID ? 500_000_000n : 200_000_000n,
      dueDate: new Date(Date.now() + 86_400_000),
      status,
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      merchant: {
        displayName: "Arpit Studio",
        businessName: "Arpit Digital",
        walletAddress: "0x1111111111111111111111111111111111111111",
      },
      paymentEvents: [
        {
          txHash: "0x" + "aa".repeat(32),
          payerAddress: "0x2222222222222222222222222222222222222222",
          amountUsdc: status === InvoiceStatus.PAID ? 500_000_000n : 200_000_000n,
          blockNumber: 123456n,
          confirmedAt: new Date("2026-12-01T01:00:00.000Z"),
        },
      ],
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockGenerateReceiptPdfBuffer.mockResolvedValue(Buffer.from("%PDF-1.4\n%mock-receipt-pdf\n"));
  });

  it("returns 404 Not found for an unknown publicId", async () => {
    mockPrisma.invoice.findUnique.mockResolvedValueOnce(null);

    const [req, ctx] = makeReq("raseed_unknown_999");
    const res = await GET(req, ctx);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
    expect(mockGenerateReceiptPdfBuffer).not.toHaveBeenCalled();
  });

  it("returns 404 Not found for DRAFT, SENT-without-payments, and CANCELLED invoices", async () => {
    const unpaidCases = [
      { ...makeConfirmedInvoice(InvoiceStatus.DRAFT), paymentEvents: [] },
      { ...makeConfirmedInvoice(InvoiceStatus.SENT), paymentEvents: [] },
      { ...makeConfirmedInvoice(InvoiceStatus.CANCELLED), paymentEvents: [] },
      makeConfirmedInvoice(InvoiceStatus.CANCELLED),
      { ...makeConfirmedInvoice(InvoiceStatus.PAID), paymentEvents: [] },
    ];

    for (const inv of unpaidCases) {
      mockPrisma.invoice.findUnique.mockResolvedValueOnce(inv);
      const [req, ctx] = makeReq(inv.publicId);
      const res = await GET(req, ctx);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Not found" });
    }
    expect(mockGenerateReceiptPdfBuffer).not.toHaveBeenCalled();
  });

  it("returns 200 application/pdf for PAID and PARTIALLY_PAID invoices with privacy-scoped template inputs", async () => {
    for (const status of [InvoiceStatus.PAID, InvoiceStatus.PARTIALLY_PAID]) {
      vi.clearAllMocks();
      const inv = makeConfirmedInvoice(status);
      mockPrisma.invoice.findUnique.mockResolvedValueOnce(inv);

      const [req, ctx] = makeReq(inv.publicId);
      const res = await GET(req, ctx);

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("application/pdf");
      expect(res.headers.get("Content-Disposition")).toBe(
        'attachment; filename="Receipt-INV-0006.pdf"'
      );
      expect(res.headers.get("Cache-Control")).toBe("no-store");

      const bytes = Buffer.from(await res.arrayBuffer());
      expect(bytes.subarray(0, 5).toString("ascii")).toBe("%PDF-");

      // Verify Prisma select explicitly omits private PII and internal IDs
      const queryArg = mockPrisma.invoice.findUnique.mock.calls[0]?.[0];
      expect(queryArg.select).not.toHaveProperty("id");
      expect(queryArg.select).not.toHaveProperty("merchantId");
      expect(queryArg.select).not.toHaveProperty("clientName");
      expect(queryArg.select).not.toHaveProperty("clientEmail");
      expect(queryArg.select).not.toHaveProperty("notes");

      // Verify template arguments omit client name, client email, notes, and internal IDs
      expect(mockGenerateReceiptPdfBuffer).toHaveBeenCalledTimes(1);
      const tplInput = mockGenerateReceiptPdfBuffer.mock.calls[0][0] as unknown as Record<
        string,
        unknown
      >;
      expect(Object.keys(tplInput).sort()).toEqual(
        [
          "createdAt",
          "invoiceNumber",
          "merchantDisplayName",
          "merchantWallet",
          "paymentEvents",
          "publicId",
          "receiptNumber",
          "status",
          "totalInvoiceAmountUsdc",
          "totalPaidAmountUsdc",
          "title",
        ].sort()
      );
      expect(tplInput).not.toHaveProperty("clientName");
      expect(tplInput).not.toHaveProperty("clientEmail");
      expect(tplInput).not.toHaveProperty("notes");
      expect(tplInput).not.toHaveProperty("id");
      expect(tplInput).not.toHaveProperty("merchantId");
    }
  });

  it("enforces per-IP rate limit (10 per 10 minutes) and returns 429 on 11th request", async () => {
    const sharedIp = "198.51.100.222";

    for (let i = 0; i < 10; i++) {
      mockPrisma.invoice.findUnique.mockResolvedValueOnce(makeConfirmedInvoice(InvoiceStatus.PAID));
      const [req, ctx] = makeReq("raseed_public_inv_0006", sharedIp);
      const res = await GET(req, ctx);
      expect(res.status).toBe(200);
    }

    const [req11, ctx11] = makeReq("raseed_public_inv_0006", sharedIp);
    const res11 = await GET(req11, ctx11);
    expect(res11.status).toBe(429);
  });

  it("returns generic 500 without details when PDF generation or DB fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockPrisma.invoice.findUnique.mockResolvedValueOnce(makeConfirmedInvoice(InvoiceStatus.PAID));
    mockGenerateReceiptPdfBuffer.mockRejectedValueOnce(
      new Error("Chromium executable crashed with secret path /var/app/secret")
    );

    const [req, ctx] = makeReq("raseed_public_inv_0006");
    const res = await GET(req, ctx);

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: "Could not generate receipt" });
  });
});
