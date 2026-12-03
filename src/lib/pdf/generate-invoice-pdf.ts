import fs from "fs";
import path from "path";
import QRCode from "qrcode";
import { formatUsdc } from "@/lib/currency";
import { formatInvoiceStatusLabel } from "@/lib/pay/partial-payment";
import en from "@/locales/en.json";
import { getAppBaseUrl } from "@/config/url";
import { CURRENT_NETWORK } from "@/config/network";
import { formatUnambiguousDate } from "@/lib/utils/date";
import { getRequiredConfirmations } from "@/config/settlement";
import {
  NOTO_SANS_DEVANAGARI_REGULAR_BASE64,
  NOTO_SANS_DEVANAGARI_BOLD_BASE64,
} from "./font-data";

const BRAND_LOGO_SVG_FALLBACK =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 242 246" width="242" height="246"><rect x="2.75" y="2.75" width="236.5" height="240.5" rx="58" fill="none" stroke="#E1CFBA" stroke-width="5.5"/><polygon points="94,69 59,104 56,111 56,151.5 59,159.5 76,178 88,184 92,185 157.5,185 182,157.5 183,154 181.5,153 95,153 91,151 86,143.5 86,119 87,117 104,100 117.5,99 143,71.5 144,67 100,67" fill="#181616"/><polygon points="130,99 173.5,99 200,67 157,67" fill="#D46741"/></svg>';

let cachedBrandLogoDataUri: string | null = null;

/**
 * Loads public/brand/logo-mark.svg as a self-contained base64 data URI
 * so headless Chromium renders the mark with zero network requests.
 */
function getBrandLogoDataUri(): string {
  if (cachedBrandLogoDataUri) return cachedBrandLogoDataUri;
  let svgContent = BRAND_LOGO_SVG_FALLBACK;
  try {
    const logoPath = path.join(process.cwd(), "public", "brand", "logo-mark.svg");
    if (fs.existsSync(logoPath)) {
      svgContent = fs.readFileSync(logoPath, "utf8");
    }
  } catch {
    // Fall back to embedded vector mark when filesystem path is unavailable
  }
  cachedBrandLogoDataUri = `data:image/svg+xml;base64,${Buffer.from(svgContent, "utf8").toString("base64")}`;
  return cachedBrandLogoDataUri;
}

export interface InvoicePdfData {
  invoiceNumber: string;
  publicId: string;
  title: string;
  notes?: string | null;
  clientName?: string | null;
  clientEmail?: string | null;
  merchantDisplayName: string;
  merchantWallet: string;
  amountUsdc: bigint;
  status: string;
  dueDate: Date | string;
  createdAt: Date | string;
  items: Array<{
    description: string;
    quantity: number;
    unitAmountUsdc: bigint;
  }>;
}

/**
 * Escapes all HTML special characters to prevent HTML/XSS injection in generated PDFs.
 */
export function escapeHtml(str: unknown): string {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/**
 * Launches Chromium browser instance.
 * On Vercel / AWS Lambda / Linux, uses @sparticuz/chromium.
 * On local developer/testing machines (macOS/Windows), uses local Chromium binary.
 */
async function launchChromium() {
  const isServerless = Boolean(
    process.env.VERCEL ||
    process.env.AWS_LAMBDA_FUNCTION_NAME ||
    (process.platform === "linux" && !process.env.PLAYWRIGHT_BROWSERS_PATH)
  );

  if (isServerless) {
    const chromium = (await import("@sparticuz/chromium")).default;
    const { chromium: playwrightChromium } = await import("playwright-core");
    return await playwrightChromium.launch({
      args: [...chromium.args, "--no-sandbox", "--disable-setuid-sandbox"],
      executablePath: await chromium.executablePath(),
      headless: true,
    });
  }

  // Local environments (macOS, Windows, Linux with Playwright installed)
  try {
    const { chromium: playwrightChromium } = await import("playwright-core");
    return await playwrightChromium.launch({ headless: true });
  } catch {
    const { chromium } = await import("@playwright/test");
    return await chromium.launch({ headless: true });
  }
}

export async function buildInvoiceHtml(data: InvoicePdfData): Promise<string> {
  const isPaid = data.status === "PAID";
  const baseUrl = getAppBaseUrl();
  const payUrl = `${baseUrl}/pay/${encodeURIComponent(data.publicId)}`;
  const qrDataUrl = isPaid ? "" : await QRCode.toDataURL(payUrl, { width: 140, margin: 1 });
  const brandLogoDataUri = getBrandLogoDataUri();

  const totalLabel = isPaid
    ? "TOTAL PAID / कुल भुगतान"
    : "TOTAL DUE / कुल देय राशि";
  const totalUsdcFormatted = formatUsdc(data.amountUsdc);

  const formattedDueDate = formatUnambiguousDate(data.dueDate, "en");

  const itemsHtml = data.items
    .map((item) => {
      const lineTotal = item.unitAmountUsdc * BigInt(item.quantity);
      return `
      <tr>
        <td style="padding: 10px 12px; border-bottom: 1px solid #F1F5F9; color: #1E293B;">${escapeHtml(item.description)}</td>
        <td style="padding: 10px 12px; border-bottom: 1px solid #F1F5F9; text-align: center; color: #475569;">${escapeHtml(item.quantity)}</td>
        <td style="padding: 10px 12px; border-bottom: 1px solid #F1F5F9; text-align: right; color: #475569;">${formatUsdc(item.unitAmountUsdc)}</td>
        <td style="padding: 10px 12px; border-bottom: 1px solid #F1F5F9; text-align: right; font-weight: 600; color: #0F172A;">${formatUsdc(lineTotal)}</td>
      </tr>
    `;
    })
    .join("");

  // Build completely self-contained HTML with embedded self-hosted base64 font
  const html = `<!DOCTYPE html>
<html lang="hi">
<head>
  <meta charset="utf-8">
  <title>Invoice ${escapeHtml(data.invoiceNumber)}</title>
  <style>
    @font-face {
      font-family: 'Noto Sans Devanagari';
      font-style: normal;
      font-weight: 400;
      src: url('data:font/truetype;charset=utf-8;base64,${NOTO_SANS_DEVANAGARI_REGULAR_BASE64}') format('truetype');
    }
    @font-face {
      font-family: 'Noto Sans Devanagari';
      font-style: normal;
      font-weight: 700;
      src: url('data:font/truetype;charset=utf-8;base64,${NOTO_SANS_DEVANAGARI_BOLD_BASE64}') format('truetype');
    }

    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: 'Noto Sans Devanagari', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      color: #0F172A;
      background: #FFFFFF;
      padding: 40px;
      font-size: 12px;
      line-height: 1.5;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      padding-bottom: 24px;
      border-bottom: 1px solid #E2E8F0;
    }
    .brand-row {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .brand-logo {
      width: 40px;
      height: 40px;
      object-fit: contain;
      flex-shrink: 0;
      display: block;
    }
    .brand-title {
      font-size: 24px;
      font-weight: bold;
      color: #0F172A;
      letter-spacing: -0.5px;
      line-height: 1.1;
    }
    .brand-subtitle {
      font-size: 11px;
      color: #64748B;
      margin-top: 4px;
    }
    .meta-box {
      text-align: right;
    }
    .invoice-num {
      font-size: 18px;
      font-weight: 700;
      color: #0F172A;
    }
    .status-badge {
      display: inline-block;
      font-size: 10px;
      font-weight: 600;
      padding: 3px 8px;
      border-radius: 9999px;
      margin-top: 4px;
      background: #F0FDF4;
      color: #166534;
      border: 1px solid #BBF7D0;
    }
    .parties {
      display: flex;
      justify-content: space-between;
      margin-top: 24px;
      gap: 32px;
    }
    .party-col {
      flex: 1;
    }
    .party-label {
      font-size: 11px;
      font-weight: 700;
      color: #475569;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      margin-bottom: 6px;
    }
    .party-name {
      font-size: 13px;
      font-weight: 600;
      color: #0F172A;
    }
    .party-sub {
      font-size: 8.5px;
      font-family: monospace;
      color: #64748B;
      white-space: nowrap;
      margin-top: 2px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 28px;
    }
    th {
      background: #F8FAFC;
      color: #475569;
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      padding: 10px 12px;
      text-align: left;
      border-top: 1px solid #E2E8F0;
      border-bottom: 1px solid #E2E8F0;
    }
    .totals-wrap {
      margin-top: 24px;
      display: flex;
      justify-content: flex-end;
    }
    .totals-box {
      width: 280px;
      text-align: right;
    }
    .total-grand {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      padding-top: 10px;
      border-top: 2px solid #E2E8F0;
      margin-top: 4px;
    }
    .total-grand-label {
      font-size: 13px;
      font-weight: 700;
      color: #0F172A;
    }
    .total-grand-amount {
      font-size: 18px;
      font-weight: 700;
      color: #0D9488;
    }
    .pay-card {
      margin-top: 32px;
      border: 1px solid #E2E8F0;
      border-radius: 12px;
      padding: 16px;
      background: #FAFAFA;
      display: flex;
      gap: 20px;
      align-items: center;
    }
    .qr-img {
      width: 100px;
      height: 100px;
      border-radius: 8px;
      border: 1px solid #E2E8F0;
      background: white;
      padding: 4px;
    }
    .instructions-title {
      font-size: 12px;
      font-weight: 700;
      color: #0F172A;
      margin-bottom: 4px;
    }
    .instructions-step {
      font-size: 10px;
      color: #475569;
      line-height: 1.6;
    }
    .pay-link {
      color: #0D9488;
      font-weight: 600;
      text-decoration: underline;
      word-break: break-all;
    }
    .notes-box {
      margin-top: 24px;
      padding: 12px 16px;
      background: #F8FAFC;
      border-radius: 8px;
      border-left: 3px solid #0D9488;
    }
    .notes-title {
      font-size: 10px;
      font-weight: 700;
      color: #475569;
      text-transform: uppercase;
      margin-bottom: 4px;
    }
    .notes-content {
      font-size: 11px;
      color: #334155;
    }
    .footer {
      margin-top: 40px;
      padding-top: 16px;
      border-top: 1px solid #E2E8F0;
      text-align: center;
      font-size: 9px;
      color: #94A3B8;
    }
  </style>
</head>
<body>
  <div style="background-color: #FEF3C7; border: 1px solid #F59E0B; color: #92400E; padding: 8px 12px; border-radius: 6px; font-size: 11px; font-weight: 600; margin-bottom: 20px; display: flex; justify-content: space-between; align-items: center;">
    <span>TESTNET DEMO - NO REAL MONEY / टेस्टनेट डेमो - कोई वास्तविक धन नहीं</span>
    <span style="font-family: monospace; font-size: 10px;">Avalanche Fuji</span>
  </div>

  <div class="header">
    <div class="brand-row">
      <img src="${brandLogoDataUri}" alt="CryptoDao" width="40" height="40" class="brand-logo" />
      <div>
        <div class="brand-title">CryptoDao</div>
        <div class="brand-subtitle">Non-Custodial Stablecoin Invoicing | Avalanche Fuji Testnet</div>
      </div>
    </div>
    <div class="meta-box">
      <div class="invoice-num">${escapeHtml(data.invoiceNumber)}</div>
      <div><span class="status-badge">${escapeHtml(data.status)}</span></div>
      <div style="font-size: 11px; color: #64748B; margin-top: 6px;">देय तिथि / Due Date: ${formattedDueDate}</div>
    </div>
  </div>

  <div style="margin-top: 14px; margin-bottom: 6px;">
    <div style="font-size: 16px; font-weight: 700; color: #0F172A;">${escapeHtml(data.title)}</div>
  </div>

  <div class="parties">
    <div class="party-col">
      <div class="party-label">ISSUED BY / विक्रेता</div>
      <div class="party-name">${escapeHtml(data.merchantDisplayName)}</div>
      <div class="party-sub">Wallet: ${escapeHtml(data.merchantWallet)}</div>
    </div>
    ${
      data.clientName || data.clientEmail
        ? `
    <div class="party-col" style="text-align: right;">
      <div class="party-label">BILLED TO / क्रेता</div>
      ${data.clientName ? `<div class="party-name">${escapeHtml(data.clientName)}</div>` : ""}
      ${data.clientEmail ? `<div class="party-sub">${escapeHtml(data.clientEmail)}</div>` : ""}
    </div>
    `
        : ""
    }
  </div>

  <table>
    <thead>
      <tr>
        <th style="width: 50%;">ITEM DESCRIPTION / विवरण</th>
        <th style="text-align: center; width: 15%;">QTY / मात्रा</th>
        <th style="text-align: right; width: 15%;">UNIT (USDC)</th>
        <th style="text-align: right; width: 20%;">TOTAL (USDC)</th>
      </tr>
    </thead>
    <tbody>
      ${itemsHtml}
    </tbody>
  </table>

  <div class="totals-wrap">
    <div class="totals-box">
      <div class="total-grand">
        <span class="total-grand-label">${totalLabel}</span>
        <span class="total-grand-amount">${totalUsdcFormatted} USDC</span>
      </div>
    </div>
  </div>

  ${
    isPaid
      ? ""
      : `
  <div class="pay-card">
    <img src="${qrDataUrl}" alt="Payment QR Code" class="qr-img" />
    <div>
      <div class="instructions-title">PAYMENT INSTRUCTIONS / भुगतान निर्देश</div>
      <div class="instructions-step">1. Scan the QR code or open the payment link.</div>
      <div class="instructions-step">2. Connect your Web3 wallet on Avalanche Fuji Testnet.</div>
      <div class="instructions-step">3. Settle directly using native Circle USDC. Funds transfer directly to merchant.</div>
      <div style="margin-top: 6px; font-size: 10px;">
        Link: <a href="${payUrl}" class="pay-link">${payUrl}</a>
      </div>
    </div>
  </div>
  `
  }

  ${
    data.notes
      ? `
  <div class="notes-box">
    <div class="notes-title">NOTES / टिप्पणी</div>
    <div class="notes-content">${escapeHtml(data.notes)}</div>
  </div>
  `
      : ""
  }

  <div class="footer">
    Generated by CryptoDao — Non-custodial, direct merchant settlement on Avalanche Fuji Testnet.
  </div>
</body>
</html>`;
  return html;
}

export async function generateInvoicePdfBuffer(data: InvoicePdfData): Promise<Buffer> {
  const html = await buildInvoiceHtml(data);
  const browser = await launchChromium();
  try {
    // Security hardened context: JavaScript strictly disabled
    const context = await browser.newContext({
      javaScriptEnabled: false,
    });
    const page = await context.newPage();

    // Security hardened routing: block all external network requests strictly
    await page.route("**/*", (route) => {
      const url = route.request().url();
      // Allow only internal data: URLs (such as embedded base64 fonts and images) and about:blank
      if (url.startsWith("data:") || url.startsWith("about:")) {
        route.continue();
      } else {
        route.abort("blockedbyclient");
      }
    });

    await page.setContent(html, { waitUntil: "domcontentloaded" });
    const pdfBuffer = await page.pdf({
      format: "A4",
      printBackground: true,
      margin: { top: "0mm", right: "0mm", bottom: "0mm", left: "0mm" },
    });

    return Buffer.from(pdfBuffer);
  } finally {
    await browser.close();
  }
}

export interface ReceiptPdfData {
  invoiceNumber: string;
  receiptNumber: string;
  publicId: string;
  title: string;
  merchantDisplayName: string;
  merchantWallet: string;
  totalInvoiceAmountUsdc: bigint;
  totalPaidAmountUsdc: bigint;
  status: string;
  createdAt: Date | string;
  paymentEvents: Array<{
    txHash: string;
    payerAddress: string;
    amountUsdc: bigint;
    blockNumber: bigint | string;
    confirmedAt: Date | string;
  }>;
  pendingPaymentEvents?: Array<{
    txHash: string;
    payerAddress: string;
    amountUsdc: bigint;
    blockNumber: bigint | string;
    confirmedAt: Date | string;
  }>;
}

function renderReceiptPaymentRows(
  events: ReceiptPdfData["paymentEvents"],
  amountColor: string
): string {
  return events
    .map(
      (ev) => `
    <tr>
      <td style="font-family: monospace; font-size: 11px;">
        ${escapeHtml(ev.txHash.slice(0, 10))}...${escapeHtml(ev.txHash.slice(-8))}
      </td>
      <td style="font-family: monospace; font-size: 11px;">
        ${escapeHtml(ev.payerAddress.slice(0, 8))}...${escapeHtml(ev.payerAddress.slice(-6))}
      </td>
      <td style="font-size: 11px;">
        ${escapeHtml(formatUnambiguousDate(ev.confirmedAt, "en"))}
      </td>
      <td style="font-size: 11px; text-align: right; font-family: monospace; font-weight: bold; color: ${amountColor};">
        +${formatUsdc(ev.amountUsdc)} USDC
      </td>
    </tr>
  `
    )
    .join("");
}

export async function buildReceiptHtml(data: ReceiptPdfData): Promise<string> {
  const fontRegular = NOTO_SANS_DEVANAGARI_REGULAR_BASE64;
  const fontBold = NOTO_SANS_DEVANAGARI_BOLD_BASE64;
  const brandLogoDataUri = getBrandLogoDataUri();

  const settledSum = data.paymentEvents.reduce((sum, ev) => sum + ev.amountUsdc, 0n);
  const totalPaidUsdc =
    data.paymentEvents.length > 0 ? settledSum : data.totalPaidAmountUsdc;
  const totalPaidFormatted = formatUsdc(totalPaidUsdc);
  const overpaidUsdc =
    totalPaidUsdc > data.totalInvoiceAmountUsdc
      ? totalPaidUsdc - data.totalInvoiceAmountUsdc
      : 0n;

  const pendingEvents = data.pendingPaymentEvents ?? [];
  const primaryTxHash =
    data.paymentEvents[0]?.txHash || pendingEvents[0]?.txHash || "";
  const explorerTxUrl = primaryTxHash
    ? `${CURRENT_NETWORK.explorerUrl}/tx/${primaryTxHash}`
    : `${CURRENT_NETWORK.explorerUrl}/address/${CURRENT_NETWORK.routerAddress || ""}`;
  const qrDataUri = await QRCode.toDataURL(explorerTxUrl, { width: 140, margin: 1 });

  const paymentRows =
    data.paymentEvents.length > 0
      ? renderReceiptPaymentRows(data.paymentEvents, "#059669")
      : `<tr><td colspan="4" style="font-size: 11px; color: #64748b; text-align: center;">No confirmed settlements recorded yet.</td></tr>`;

  const pendingRows =
    pendingEvents.length > 0
      ? renderReceiptPaymentRows(pendingEvents, "#b45309")
      : "";
  const pendingSectionHtml =
    pendingEvents.length > 0
      ? `
  <div style="margin-top: 20px; margin-bottom: 12px; padding: 12px 14px; border: 1px solid #fcd34d; background: #fffbeb; border-radius: 8px;">
    <div style="font-weight: bold; font-size: 12px; color: #92400e; margin-bottom: 4px;">
      PENDING CONFIRMATION / पुष्टि लंबित
    </div>
    <div style="font-size: 11px; color: #92400e; margin-bottom: 10px;">
      Pending confirmation — excluded from Total Paid below until ${getRequiredConfirmations()} on-chain confirmations complete.
    </div>
    <table style="margin-bottom: 0; background: #ffffff;">
      <thead>
        <tr>
          <th>Tx Hash / लेनदेन</th>
          <th>Payer / भुगतानकर्ता</th>
          <th>Date / दिनांक</th>
          <th style="text-align: right;">Amount / राशि</th>
        </tr>
      </thead>
      <tbody>
        ${pendingRows}
      </tbody>
    </table>
  </div>`
      : "";

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <style>
    @font-face {
      font-family: 'Noto Sans Devanagari';
      src: url(data:font/truetype;charset=utf-8;base64,${fontRegular}) format('truetype');
      font-weight: normal;
      font-style: normal;
    }
    @font-face {
      font-family: 'Noto Sans Devanagari';
      src: url(data:font/truetype;charset=utf-8;base64,${fontBold}) format('truetype');
      font-weight: bold;
      font-style: normal;
    }
    body {
      font-family: 'Noto Sans Devanagari', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      margin: 0;
      padding: 32px 40px;
      color: #0f172a;
      background: #ffffff;
      font-size: 13px;
      line-height: 1.5;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      border-bottom: 2px solid #0f172a;
      padding-bottom: 20px;
      margin-bottom: 24px;
    }
    .brand-row {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .brand-logo {
      width: 40px;
      height: 40px;
      object-fit: contain;
      flex-shrink: 0;
      display: block;
    }
    .brand {
      font-size: 24px;
      font-weight: bold;
      color: #0f172a;
      letter-spacing: -0.5px;
      line-height: 1.1;
    }
    .brand-sub {
      font-size: 11px;
      color: #059669;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      margin-top: 2px;
    }
    .receipt-badge {
      text-align: right;
    }
    .receipt-title {
      font-size: 20px;
      font-weight: bold;
      color: #0f172a;
    }
    .receipt-hi {
      font-size: 13px;
      color: #64748b;
    }
    .ref-number {
      font-family: monospace;
      font-size: 13px;
      color: #0f172a;
      font-weight: bold;
      margin-top: 4px;
    }
    .meta-grid {
      display: flex;
      justify-content: space-between;
      margin-bottom: 28px;
      gap: 20px;
    }
    .meta-card {
      flex: 1;
      padding: 16px;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      background: #f8fafc;
    }
    .meta-title {
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      color: #64748b;
      letter-spacing: 0.5px;
      margin-bottom: 6px;
    }
    .meta-name {
      font-size: 14px;
      font-weight: bold;
      color: #0f172a;
    }
    .meta-detail {
      font-family: monospace;
      font-size: 8.5px;
      color: #475569;
      margin-top: 3px;
      white-space: nowrap;
    }
    .qr-container {
      width: 140px;
      text-align: center;
    }
    .qr-container img {
      width: 120px;
      height: 120px;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      padding: 4px;
      background: white;
    }
    .qr-label {
      font-size: 9px;
      color: #64748b;
      margin-top: 4px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 28px;
    }
    th {
      background: #f1f5f9;
      text-align: left;
      padding: 10px 14px;
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      color: #475569;
      border-top: 1px solid #cbd5e1;
      border-bottom: 1px solid #cbd5e1;
    }
    td {
      padding: 12px 14px;
      border-bottom: 1px solid #e2e8f0;
      font-size: 12px;
    }
    .summary-box {
      margin-left: auto;
      width: 280px;
      padding: 16px;
      border-radius: 8px;
      background: #f8fafc;
      border: 1px solid #cbd5e1;
      margin-bottom: 30px;
    }
    .summary-row {
      display: flex;
      justify-content: space-between;
      margin-bottom: 8px;
      font-size: 12px;
      color: #64748b;
    }
    .summary-row.total {
      border-top: 2px solid #0f172a;
      padding-top: 8px;
      margin-top: 8px;
      margin-bottom: 0;
      font-size: 15px;
      font-weight: bold;
      color: #0f172a;
    }
    .confirmed-seal {
      display: inline-block;
      padding: 6px 12px;
      background: #ecfdf5;
      border: 1px solid #a7f3d0;
      border-radius: 6px;
      color: #065f46;
      font-size: 11px;
      font-weight: 600;
    }
    .footer {
      border-top: 1px solid #e2e8f0;
      padding-top: 16px;
      margin-top: 40px;
      text-align: center;
      font-size: 10px;
      color: #94a3b8;
    }
  </style>
</head>
<body>
  <div style="background-color: #FEF3C7; border: 1px solid #F59E0B; color: #92400E; padding: 8px 12px; border-radius: 6px; font-size: 11px; font-weight: 600; margin-bottom: 20px; display: flex; justify-content: space-between; align-items: center;">
    <span>TESTNET DEMO - NO REAL MONEY / टेस्टनेट डेमो - कोई वास्तविक धन नहीं</span>
    <span style="font-family: monospace; font-size: 10px;">Avalanche Fuji</span>
  </div>

  <div class="header">
    <div class="brand-row">
      <img src="${brandLogoDataUri}" alt="CryptoDao" width="40" height="40" class="brand-logo" />
      <div>
        <div class="brand">CryptoDao</div>
        <div class="brand-sub">PAYMENT RECEIPT (TESTNET) / भुगतान रसीद (टेस्टनेट)</div>
      </div>
    </div>
    <div class="receipt-badge">
      <div class="receipt-title">RECEIPT</div>
      <div class="receipt-hi">डेमो भुगतान रसीद</div>
      <div class="ref-number">REF: ${escapeHtml(data.receiptNumber)}</div>
    </div>
  </div>

  <div class="meta-grid">
    <div class="meta-card">
      <div class="meta-title">MERCHANT / व्यापारी</div>
      <div class="meta-name">${escapeHtml(data.merchantDisplayName)}</div>
      <div class="meta-detail">${escapeHtml(data.merchantWallet)}</div>
    </div>

    <div class="meta-card">
      <div class="meta-title">INVOICE DETAILS / चालान विवरण</div>
      <div class="meta-name">${escapeHtml(data.title)}</div>
      <div class="meta-detail">Invoice: ${escapeHtml(data.invoiceNumber)}</div>
      <div class="meta-detail">Status: ${escapeHtml(formatInvoiceStatusLabel(data.status, en.pay.statusLabels))}</div>
    </div>

    <div class="qr-container">
      <img src="${qrDataUri}" alt="Verification QR" />
      <div class="qr-label">Scan to view transaction on-chain</div>
    </div>
  </div>

  <div style="margin-bottom: 12px; font-weight: bold; font-size: 13px;">
    SETTLED PAYMENTS / निपटान भुगतान इतिहास
  </div>

  <table>
    <thead>
      <tr>
        <th>Tx Hash / लेनदेन</th>
        <th>Payer / भुगतानकर्ता</th>
        <th>Date / दिनांक</th>
        <th style="text-align: right;">Amount Paid / राशि</th>
      </tr>
    </thead>
    <tbody>
      ${paymentRows}
    </tbody>
  </table>

  <div class="summary-box">
    <div class="summary-row">
      <span>Invoice Amount:</span>
      <span style="font-family: monospace;">${formatUsdc(data.totalInvoiceAmountUsdc)} USDC</span>
    </div>
    ${overpaidUsdc > 0n ? `<div class="summary-row" style="color: #b45309; font-weight: 600;">
      <span>Overpayment Notice:</span>
      <span style="font-family: monospace;">Overpaid by ${formatUsdc(overpaidUsdc)} USDC</span>
    </div>` : ""}
    <div class="summary-row total">
      <span>Total Paid:</span>
      <span style="font-family: monospace; color: #059669;">${totalPaidFormatted} USDC</span>
    </div>
  </div>
  ${pendingSectionHtml}

  <div style="margin-top: 16px;">
    <div class="confirmed-seal">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#065f46" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" style="display: inline-block; vertical-align: -1px; margin-right: 4px;"><polyline points="20 6 9 17 4 12"></polyline></svg>Confirmed on Avalanche Fuji Testnet — Settled directly via PaymentRouter (${getRequiredConfirmations()} on-chain confirmations)
    </div>
  </div>

  <div class="footer">
    Generated by CryptoDao — Non-custodial, direct merchant settlement on Avalanche Fuji Testnet.
  </div>
</body>
</html>`;
  return html;
}

export async function generateReceiptPdfBuffer(data: ReceiptPdfData): Promise<Buffer> {
  const html = await buildReceiptHtml(data);
  const browser = await launchChromium();
  try {
    const context = await browser.newContext({
      javaScriptEnabled: false,
    });
    const page = await context.newPage();

    await page.route("**/*", (route) => {
      const url = route.request().url();
      if (url.startsWith("data:") || url.startsWith("about:")) {
        route.continue();
      } else {
        route.abort("blockedbyclient");
      }
    });

    await page.setContent(html, { waitUntil: "domcontentloaded" });
    const pdfBuffer = await page.pdf({
      format: "A4",
      printBackground: true,
      margin: { top: "0mm", right: "0mm", bottom: "0mm", left: "0mm" },
    });

    return Buffer.from(pdfBuffer);
  } finally {
    await browser.close();
  }
}

