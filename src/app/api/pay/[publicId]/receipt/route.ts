import { type NextRequest, NextResponse } from "next/server";
import { InvoiceStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { getAuthClientIp } from "@/lib/auth/request-ip";
import { checkRateLimit } from "@/lib/rate-limit";
import { evaluateInvoiceStatus } from "@/lib/invoice-utils";
import { generateReceiptPdfBuffer } from "@/lib/pdf/generate-invoice-pdf";
import { buildReceiptPdfEventFields } from "@/lib/pay/partial-payment";

export const dynamic = "force-dynamic";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ publicId: string }> }
) {
  try {
    const ip = getAuthClientIp(req);
    const rl = await checkRateLimit(`pay_receipt_download_${ip}`, 10, 600);
    if (!rl.success) {
      return NextResponse.json(
        { error: "Too many receipt download requests. Please try again later." },
        { status: 429 }
      );
    }

    const { publicId } = await context.params;
    if (!publicId || typeof publicId !== "string" || publicId.trim() === "") {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    // Strict select: omit internal DB IDs, clientName, clientEmail, and private notes
    const invoice = await prisma.invoice.findUnique({
      where: { publicId },
      select: {
        publicId: true,
        invoiceNumber: true,
        title: true,
        amountUsdc: true,
        paidAmountUsdc: true,
        dueDate: true,
        status: true,
        createdAt: true,
        merchant: {
          select: {
            displayName: true,
            businessName: true,
            walletAddress: true,
          },
        },
        paymentEvents: {
          where: { invalidatedAt: null },
          orderBy: [
            { blockNumber: "asc" },
            { logIndex: "asc" },
            { confirmedAt: "asc" },
          ],
          select: {
            txHash: true,
            payerAddress: true,
            amountUsdc: true,
            blockNumber: true,
            confirmedAt: true,
          },
        },
      },
    });

    if (!invoice) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const validPaymentEvents = invoice.paymentEvents ?? [];
    const hasConfirmedStatus =
      invoice.status === InvoiceStatus.PAID ||
      invoice.status === InvoiceStatus.PARTIALLY_PAID;

    const {
      confirmedTotalUsdc,
      paymentEvents,
      pendingPaymentEvents,
    } = buildReceiptPdfEventFields(validPaymentEvents, invoice.paidAmountUsdc);

    if (!hasConfirmedStatus || validPaymentEvents.length === 0 || paymentEvents.length === 0) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const status = evaluateInvoiceStatus(invoice.status, invoice.dueDate);
    const receiptNumber = `REC-${invoice.invoiceNumber.replace(/^INV-/, "")}`;

    const pdfBuffer = await generateReceiptPdfBuffer({
      invoiceNumber: invoice.invoiceNumber,
      receiptNumber,
      publicId: invoice.publicId,
      title: invoice.title,
      merchantDisplayName: invoice.merchant.businessName || invoice.merchant.displayName,
      merchantWallet: invoice.merchant.walletAddress,
      totalInvoiceAmountUsdc: invoice.amountUsdc,
      totalPaidAmountUsdc: confirmedTotalUsdc,
      status,
      createdAt: invoice.createdAt,
      paymentEvents,
      ...(pendingPaymentEvents.length > 0 ? { pendingPaymentEvents } : {}),
    });

    const safeInvoiceNum = invoice.invoiceNumber.replace(/[^a-zA-Z0-9._-]/g, "_");

    return new Response(new Uint8Array(pdfBuffer), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="Receipt-${safeInvoiceNum}.pdf"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err: unknown) {
    const errName = err instanceof Error ? err.name : "UnknownError";
    console.error(`GET /api/pay/[publicId]/receipt error: ${errName}`);
    return NextResponse.json({ error: "Could not generate receipt" }, { status: 500 });
  }
}
