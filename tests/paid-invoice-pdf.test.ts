import { describe, it, expect } from "vitest";
import { buildInvoiceHtml, type InvoicePdfData } from "@/lib/pdf/generate-invoice-pdf";

function makeInvoice(status: string): InvoicePdfData {
  return {
    invoiceNumber: "INV-2026-009",
    publicId: "raseed_paid_pdf_test_009",
    title: "Smart Contract Review",
    merchantDisplayName: "Arpit Digital Studio",
    merchantWallet: "0x71C7656EC7ab88b098defB751B7401B5f6d8976F",
    clientName: "Aether Labs",
    clientEmail: "ap@aetherlabs.example",
    amountUsdc: 500_000_000n,
    status,
    dueDate: new Date("2026-12-20T00:00:00.000Z"),
    createdAt: new Date("2026-12-01T00:00:00.000Z"),
    items: [
      {
        description: "Protocol UX Review",
        quantity: 1,
        unitAmountUsdc: 500_000_000n,
      },
    ],
  };
}

describe("Invoice PDF HTML PAID vs unpaid rendering (buildInvoiceHtml)", () => {
  it("renders TOTAL PAID / कुल भुगतान and hides Payment Instructions + QR code when status is PAID", async () => {
    const html = await buildInvoiceHtml(makeInvoice("PAID"));

    expect(html).toContain("TOTAL PAID / कुल भुगतान");
    expect(html).not.toContain("TOTAL DUE");
    expect(html).not.toContain("कुल देय राशि");
    expect(html).not.toContain("PAYMENT INSTRUCTIONS");
    expect(html).not.toContain("भुगतान निर्देश");
    expect(html).not.toContain("Payment QR Code");
    expect(html).not.toContain("Scan the QR code or open the payment link.");
    expect(html).not.toContain("data:image/png;base64,");
  });

  it("keeps TOTAL DUE and Payment Instructions unchanged for SENT (and non-PAID statuses)", async () => {
    for (const status of ["SENT", "DRAFT", "EXPIRED", "CANCELLED", "PARTIALLY_PAID"]) {
      const html = await buildInvoiceHtml(makeInvoice(status));

      expect(html).toContain("TOTAL DUE / कुल देय राशि");
      expect(html).not.toContain("TOTAL PAID / कुल भुगतान");
      expect(html).toContain("PAYMENT INSTRUCTIONS / भुगतान निर्देश");
      expect(html).toContain("Payment QR Code");
      expect(html).toContain("Scan the QR code or open the payment link.");
      expect(html).toContain("data:image/png;base64,");
    }
  });
});
