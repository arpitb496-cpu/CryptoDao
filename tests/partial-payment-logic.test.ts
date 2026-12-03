import { describe, it, expect, vi } from "vitest";
import {
  formatMicroUsdc,
  formatMicroUsdcForInput,
  formatMicroUsdcPlain,
  formatUsdc,
  parseStrictUsdcInput,
} from "@/lib/currency";
import {
  buildReceiptPdfEventFields,
  computeHalfRemainingMicro,
  computePayPublicAmounts,
  derivePayViewModel,
  evaluatePendingTxClearEligibility,
  evaluatePollInvoiceConfirmation,
  evaluatePreSubmitFreshness,
  evaluateReportConfirmation,
  executePayApprovalAndTransfer,
  formatInvoiceStatusLabel,
  formatPartialAmountErrorMessage,
  getMinPartialPayMicro,
  isInvoiceCompletedStatus,
  isInvoicePayableStatus,
  partitionReceiptPaymentEvents,
  validatePartialPaymentAmount,
} from "@/lib/pay/partial-payment";
import { buildReceiptHtml } from "@/lib/pdf/generate-invoice-pdf";
import en from "@/locales/en.json";
import hi from "@/locales/hi.json";

describe("Strict micro-USDC parser (parseStrictUsdcInput)", () => {
  it("parses valid positive integer, 0.01-style, and up to 6-decimal inputs into exact bigint", () => {
    expect(parseStrictUsdcInput("0.01")).toBe(10_000n);
    expect(parseStrictUsdcInput("1")).toBe(1_000_000n);
    expect(parseStrictUsdcInput("10.50")).toBe(10_500_000n);
    expect(parseStrictUsdcInput("0.000001")).toBe(1n);
    expect(parseStrictUsdcInput("123.123456")).toBe(123_123_456n);
    expect(parseStrictUsdcInput(" 004.25 ")).toBe(4_250_000n);
  });

  it("rejects empty, zero, negatives, scientific notation, >6 decimals, and malformed strings", () => {
    const invalidInputs = [
      "",
      "   ",
      "0",
      "0.0",
      "0.000000",
      "-1",
      "-0.01",
      "+5",
      "1e3",
      "1E-2",
      "1.23e4",
      ".5",
      "5.",
      "1.1234567",
      "0.0000001",
      "1,000",
      "10 USDC",
      "NaN",
      "Infinity",
    ];

    for (const val of invalidInputs) {
      expect(parseStrictUsdcInput(val), `Expected null for "${val}"`).toBeNull();
    }
  });
});

describe("Partial payment validation & bigint helpers", () => {
  it("computes minimum as min(1.00 USDC, remainingUsdc)", () => {
    expect(getMinPartialPayMicro(10_000_000n)).toBe(1_000_000n);
    expect(getMinPartialPayMicro(1_000_000n)).toBe(1_000_000n);
    expect(getMinPartialPayMicro(500_000n)).toBe(500_000n);
    expect(getMinPartialPayMicro(10_000n)).toBe(10_000n);
    expect(getMinPartialPayMicro(0n)).toBe(0n);
  });

  it("computes 50% rounded UP to 6 decimals and never below minimum", () => {
    expect(computeHalfRemainingMicro(10_000_000n)).toBe(5_000_000n);
    expect(computeHalfRemainingMicro(5_000_001n)).toBe(2_500_001n);
    expect(computeHalfRemainingMicro(1_500_001n)).toBe(1_000_000n);
    expect(computeHalfRemainingMicro(800_000n)).toBe(800_000n);
    expect(computeHalfRemainingMicro(3n)).toBe(3n);
  });

  it("validates format, 6-decimal, remaining, minimum, and balance bounds strictly", () => {
    const remaining = 10_000_000n; // 10.00 USDC
    const balance = 6_000_000n; // 6.00 USDC

    // Valid within remaining, >= 1.00 USDC, <= balance
    expect(
      validatePartialPaymentAmount({
        input: "5.123456",
        remainingUsdc: remaining,
        userBalance: balance,
        checkBalance: true,
      })
    ).toEqual({
      valid: true,
      micro: 5_123_456n,
      reason: null,
      minPayMicro: 1_000_000n,
    });

    // Exact balance match is allowed
    expect(
      validatePartialPaymentAmount({
        input: "6.00",
        remainingUsdc: remaining,
        userBalance: balance,
        checkBalance: true,
      }).valid
    ).toBe(true);

    // Exact remaining match allowed when wallet has enough balance
    expect(
      validatePartialPaymentAmount({
        input: "10.00",
        remainingUsdc: remaining,
        userBalance: 10_000_000n,
        checkBalance: true,
      }).valid
    ).toBe(true);

    // Below 1.00 USDC minimum when remaining >= 1.00 USDC
    expect(
      validatePartialPaymentAmount({
        input: "0.01",
        remainingUsdc: remaining,
        userBalance: balance,
        checkBalance: true,
      })
    ).toMatchObject({ valid: false, reason: "below_minimum" });

    // Whole 0.01 remainder IS allowed when remaining is 0.01 USDC
    expect(
      validatePartialPaymentAmount({
        input: "0.01",
        remainingUsdc: 10_000n,
        userBalance: balance,
        checkBalance: true,
      })
    ).toEqual({
      valid: true,
      micro: 10_000n,
      reason: null,
      minPayMicro: 10_000n,
    });

    // Exceeds balance
    expect(
      validatePartialPaymentAmount({
        input: "7.00",
        remainingUsdc: remaining,
        userBalance: balance,
        checkBalance: true,
      })
    ).toMatchObject({ valid: false, micro: 7_000_000n, reason: "exceeds_balance" });

    // Disconnected skips wallet balance failure while enforcing format/min/remaining
    expect(
      validatePartialPaymentAmount({
        input: "10.00",
        remainingUsdc: remaining,
        userBalance: 0n,
        checkBalance: false,
      }).valid
    ).toBe(true);

    // Exceeds remaining
    expect(
      validatePartialPaymentAmount({
        input: "10.000001",
        remainingUsdc: remaining,
        userBalance: 50_000_000n,
        checkBalance: true,
      })
    ).toMatchObject({ valid: false, reason: "exceeds_remaining" });

    // Rejects >6 decimals, zero, empty, negative, scientific notation
    expect(
      validatePartialPaymentAmount({ input: "1.1234567", remainingUsdc: remaining }).reason
    ).toBe("invalid_decimals");
    expect(
      validatePartialPaymentAmount({ input: "0", remainingUsdc: remaining }).reason
    ).toBe("zero");
    expect(
      validatePartialPaymentAmount({ input: "", remainingUsdc: remaining }).reason
    ).toBe("empty");
    expect(
      validatePartialPaymentAmount({ input: "-1", remainingUsdc: remaining }).reason
    ).toBe("invalid_format");
    expect(
      validatePartialPaymentAmount({ input: "1e3", remainingUsdc: remaining }).reason
    ).toBe("invalid_format");
  });

  it("formats input and shared micro-USDC display values in pure bigint without truncation or float math", () => {
    const amounts = [1n, 10_000n, 1_000_000n, 1_234_567n, 1_250_000_000n];
    for (const micro of amounts) {
      const inputStr = formatMicroUsdcForInput(micro);
      expect(inputStr).not.toContain(",");
      expect(parseStrictUsdcInput(inputStr)).toBe(micro);
    }

    expect(formatUsdc(0n)).toBe("0.00");
    expect(formatUsdc(1n)).toBe("0.000001");
    expect(formatUsdc(1_000_000n)).toBe("1.00");
    expect(formatUsdc(1_500_000n)).toBe("1.50");
    expect(formatUsdc(2_123_450n)).toBe("2.12345");
    expect(formatUsdc(3_123_450n)).toBe("3.12345");
    expect(formatUsdc(6_000_000n)).toBe("6.00");
    expect(formatUsdc(1_250_000_000n)).toBe("1,250.00");
    expect(formatUsdc(1_123_456n)).toBe("1.123456");
    // Values beyond Number.MAX_SAFE_INTEGER remain exact in pure bigint
    expect(formatMicroUsdc(123_456_789_012_345n)).toBe("123,456,789.012345");
    expect(formatMicroUsdc(9_007_199_254_740_993_123_450n)).toBe(
      "9,007,199,254,740,993.12345"
    );
  });
});

describe("Partial-payment completion, freshness, and polling transitions", () => {
  it("keeps PARTIALLY_PAID with positive remainingUsdc unlocked and payable", () => {
    expect(isInvoiceCompletedStatus("PARTIALLY_PAID", 5_000_000n)).toBe(false);
    expect(isInvoicePayableStatus("PARTIALLY_PAID", 5_000_000n)).toBe(true);

    expect(isInvoiceCompletedStatus("PAID", 0n)).toBe(true);
    expect(isInvoiceCompletedStatus("SENT", 0n)).toBe(true);
    expect(isInvoiceCompletedStatus("DRAFT", 0n)).toBe(false);
    expect(isInvoicePayableStatus("CANCELLED", 5_000_000n)).toBe(false);
    expect(isInvoicePayableStatus("EXPIRED", 5_000_000n)).toBe(false);
    expect(isInvoicePayableStatus("DRAFT", 5_000_000n)).toBe(false);
  });

  it("rejects stale remaining or non-payable invoices before opening wallet", () => {
    expect(
      evaluatePreSubmitFreshness({
        selectedMicro: 5_000_000n,
        freshStatus: "PARTIALLY_PAID",
        freshRemainingUsdc: "3000000",
        freshPaidAmountUsdc: "7000000",
      })
    ).toEqual({
      ok: false,
      kind: "stale_remaining",
      status: "PARTIALLY_PAID",
      freshRemainingUsdc: 3_000_000n,
      freshPayableRemainingUsdc: 3_000_000n,
    });

    expect(
      evaluatePreSubmitFreshness({
        selectedMicro: 5_000_000n,
        freshStatus: "PAID",
        freshRemainingUsdc: "0",
        freshPaidAmountUsdc: "10000000",
      })
    ).toMatchObject({ ok: false, kind: "already_paid" });

    expect(
      evaluatePreSubmitFreshness({
        selectedMicro: 5_000_000n,
        freshStatus: "CANCELLED",
        freshRemainingUsdc: "5000000",
        freshPaidAmountUsdc: "5000000",
      })
    ).toMatchObject({ ok: false, kind: "not_payable" });

    expect(
      evaluatePreSubmitFreshness({
        selectedMicro: 2_876_550n,
        freshStatus: "PARTIALLY_PAID",
        freshRemainingUsdc: "2876550",
        freshPaidAmountUsdc: "3123450",
        freshPendingPaidUsdc: "2876550",
        freshHasPendingPayment: true,
        freshPayableRemainingUsdc: "0",
      })
    ).toEqual({
      ok: false,
      kind: "pending_confirmation",
      status: "PARTIALLY_PAID",
      freshRemainingUsdc: 2_876_550n,
      freshPayableRemainingUsdc: 0n,
    });

    expect(
      evaluatePreSubmitFreshness({
        selectedMicro: 3_000_000n,
        freshStatus: "PARTIALLY_PAID",
        freshRemainingUsdc: "5000000",
        freshPaidAmountUsdc: "5000000",
      })
    ).toEqual({
      ok: true,
      freshRemainingUsdc: 5_000_000n,
      freshPayableRemainingUsdc: 5_000_000n,
      freshPaidAmountUsdc: 5_000_000n,
    });
  });

  it("evaluates report and poll transitions without premature completion on second partial tx or unconfirmed tx", () => {
    // INV-0008: invoice is PARTIALLY_PAID (3.12345 paid), third tx (2.87655) only has 1/3 confs
    expect(
      evaluateReportConfirmation({
        reportStatus: "PARTIALLY_PAID",
        freshRemainingUsdc: 2_876_550n,
        txConfirmed: false,
        freshPaidAmountUsdc: 3_123_450n,
        baselinePaidUsdc: 3_123_450n,
      })
    ).toEqual({ outcome: "pending" });

    // Even if status returned is PAID while this specific tx is unconfirmed, stay pending
    expect(
      evaluateReportConfirmation({
        reportStatus: "PAID",
        freshRemainingUsdc: 0n,
        txConfirmed: false,
        freshPaidAmountUsdc: 6_000_000n,
        baselinePaidUsdc: 3_123_450n,
      })
    ).toEqual({ outcome: "pending" });

    expect(
      evaluateReportConfirmation({
        reportStatus: "PARTIALLY_PAID",
        freshRemainingUsdc: 4_000_000n,
        txConfirmed: true,
        freshPaidAmountUsdc: 6_000_000n,
        baselinePaidUsdc: 3_000_000n,
      })
    ).toEqual({ outcome: "paid_partial", remainingUsdc: 4_000_000n });

    expect(
      evaluateReportConfirmation({
        reportStatus: "PAID",
        freshRemainingUsdc: 0n,
        txConfirmed: true,
        freshPaidAmountUsdc: 10_000_000n,
        baselinePaidUsdc: 6_000_000n,
      })
    ).toEqual({ outcome: "paid_full" });

    // Second partial payment in flight: server still reports baseline paidAmountUsdc -> stay pending
    expect(
      evaluatePollInvoiceConfirmation({
        status: "PARTIALLY_PAID",
        remainingUsdc: 6_000_000n,
        paidAmountUsdc: 4_000_000n,
        baselinePaidUsdc: 4_000_000n,
      })
    ).toEqual({ outcome: "pending" });

    // Server reports another pending unconfirmed payment -> stay pending
    expect(
      evaluatePollInvoiceConfirmation({
        status: "PARTIALLY_PAID",
        remainingUsdc: 3_000_000n,
        paidAmountUsdc: 7_000_000n,
        baselinePaidUsdc: 4_000_000n,
        hasPendingPayment: true,
      })
    ).toEqual({ outcome: "pending" });

    // Once new payment lands and paidAmountUsdc exceeds baseline with no pending -> paid_partial
    expect(
      evaluatePollInvoiceConfirmation({
        status: "PARTIALLY_PAID",
        remainingUsdc: 3_000_000n,
        paidAmountUsdc: 7_000_000n,
        baselinePaidUsdc: 4_000_000n,
        hasPendingPayment: false,
      })
    ).toEqual({ outcome: "paid_partial", remainingUsdc: 3_000_000n });
  });
});

describe("PayInvoiceClient view-model derivation & exact-amount flow", () => {
  it("keeps PARTIALLY_PAID unlocked, shows 3-line breakdown, enables receipt, and evaluates step2Done via selectedMicro", () => {
    const vm = derivePayViewModel({
      status: "PARTIALLY_PAID",
      paidAmountUsdc: 40_000_000n,
      remainingUsdc: 60_000_000n,
      payAmountInput: "25.00",
      paymentStep: "idle",
      pendingTxHash: null,
      isCheckingFreshness: false,
      isConnected: true,
      isWrongChain: false,
      usdcBalanceRaw: 50_000_000n,
      allowanceRaw: 30_000_000n,
    });

    expect(vm.isPaid).toBe(false);
    expect(vm.isAlreadyPaid).toBe(false);
    expect(vm.isTerminalOrDraft).toBe(false);
    expect(vm.isAmountLocked).toBe(false);
    expect(vm.canDownloadReceipt).toBe(true);
    expect(vm.showPartialBreakdown).toBe(true);
    expect(vm.showTotalPaidCard).toBe(false);
    expect(vm.selectedMicro).toBe(25_000_000n);
    expect(vm.hasInsufficientBalance).toBe(false);
    // Allowance 30 >= selected 25 -> step2Done true even though remaining is 60
    expect(vm.step2Done).toBe(true);
  });

  it("locks inputs and quick buttons for approving, paying, waiting_confirmation, or freshness check", () => {
    for (const step of ["approving", "paying", "waiting_confirmation"] as const) {
      const vm = derivePayViewModel({
        status: "SENT",
        paidAmountUsdc: 0n,
        remainingUsdc: 50_000_000n,
        payAmountInput: "25.00",
        paymentStep: step,
        pendingTxHash: null,
        isCheckingFreshness: false,
        isConnected: true,
        isWrongChain: false,
        usdcBalanceRaw: 100_000_000n,
        allowanceRaw: 0n,
      });
      expect(vm.isAmountLocked, `Expected locked during ${step}`).toBe(true);
    }

    const freshnessLocked = derivePayViewModel({
      status: "SENT",
      paidAmountUsdc: 0n,
      remainingUsdc: 50_000_000n,
      payAmountInput: "25.00",
      paymentStep: "idle",
      pendingTxHash: null,
      isCheckingFreshness: true,
      isConnected: true,
      isWrongChain: false,
      usdcBalanceRaw: 100_000_000n,
      allowanceRaw: 0n,
    });
    expect(freshnessLocked.isAmountLocked).toBe(true);
  });

  it("calls approve(router, selectedAmount) and pay(invoiceId, merchant, selectedAmount) when allowance < selectedAmount", async () => {
    const router = "0x1111111111111111111111111111111111111111" as const;
    const invoiceId = ("0x" + "aa".repeat(32)) as `0x${string}`;
    const merchant = "0x2222222222222222222222222222222222222222" as const;
    const approveSpy = vi.fn(async () => ("0x" + "11".repeat(32)) as `0x${string}`);
    const paySpy = vi.fn(async () => ("0x" + "22".repeat(32)) as `0x${string}`);
    const steps: string[] = [];

    const tx = await executePayApprovalAndTransfer({
      selectedAmount: 25_500_000n,
      currentAllowance: 10_000_000n,
      routerAddress: router,
      onchainInvoiceId: invoiceId,
      merchantWallet: merchant,
      approve: approveSpy,
      pay: paySpy,
      waitForTransactionReceipt: async () => ({ status: "success" }),
      refetchAllowance: async () => {},
      onStepChange: (s) => steps.push(s),
      approvalRevertedMessage: "reverted",
    });

    expect(tx).toBe("0x" + "22".repeat(32));
    expect(approveSpy).toHaveBeenCalledTimes(1);
    expect(approveSpy).toHaveBeenCalledWith(router, 25_500_000n);
    expect(paySpy).toHaveBeenCalledTimes(1);
    expect(paySpy).toHaveBeenCalledWith(invoiceId, merchant, 25_500_000n);
    expect(steps).toEqual(["approving", "paying"]);
  });

  it("skips approve completely when existing allowance >= selectedAmount", async () => {
    const router = "0x1111111111111111111111111111111111111111" as const;
    const invoiceId = ("0x" + "aa".repeat(32)) as `0x${string}`;
    const merchant = "0x2222222222222222222222222222222222222222" as const;
    const approveSpy = vi.fn(async () => ("0x" + "11".repeat(32)) as `0x${string}`);
    const paySpy = vi.fn(async () => ("0x" + "22".repeat(32)) as `0x${string}`);
    const steps: string[] = [];

    await executePayApprovalAndTransfer({
      selectedAmount: 25_000_000n,
      currentAllowance: 25_000_000n,
      routerAddress: router,
      onchainInvoiceId: invoiceId,
      merchantWallet: merchant,
      approve: approveSpy,
      pay: paySpy,
      waitForTransactionReceipt: async () => ({ status: "success" }),
      refetchAllowance: async () => {},
      onStepChange: (s) => steps.push(s),
      approvalRevertedMessage: "reverted",
    });

    expect(approveSpy).not.toHaveBeenCalled();
    expect(paySpy).toHaveBeenCalledTimes(1);
    expect(paySpy).toHaveBeenCalledWith(invoiceId, merchant, 25_000_000n);
    expect(steps).toEqual(["paying"]);
  });

  it("formats inline validation errors in both English and Hindi with interpolated amounts", () => {
    expect(
      formatPartialAmountErrorMessage({
        reason: "exceeds_remaining",
        minPayMicro: 1_000_000n,
        remainingUsdc: 60_000_000n,
        userBalance: 100_000_000n,
        strings: en.pay,
      })
    ).toBe("Amount cannot exceed the remaining 60.00 USDC.");

    expect(
      formatPartialAmountErrorMessage({
        reason: "exceeds_remaining",
        minPayMicro: 1_000_000n,
        remainingUsdc: 60_000_000n,
        userBalance: 100_000_000n,
        strings: hi.pay,
      })
    ).toBe("राशि शेष 60.00 USDC से अधिक नहीं हो सकती।");

    expect(
      formatPartialAmountErrorMessage({
        reason: "below_minimum",
        minPayMicro: 1_000_000n,
        remainingUsdc: 60_000_000n,
        userBalance: 100_000_000n,
        strings: hi.pay,
      })
    ).toBe("न्यूनतम भुगतान 1.00 USDC है।");
  });

  it("maps invoice status enums to localized labels in English and Hindi", () => {
    expect(formatInvoiceStatusLabel("PARTIALLY_PAID", en.pay.statusLabels)).toBe("Partially paid");
    expect(formatInvoiceStatusLabel("PAID", en.pay.statusLabels)).toBe("Paid");
    expect(formatInvoiceStatusLabel("SENT", en.pay.statusLabels)).toBe("Sent");
    expect(formatInvoiceStatusLabel("DRAFT", en.pay.statusLabels)).toBe("Draft");

    expect(formatInvoiceStatusLabel("PARTIALLY_PAID", hi.pay.statusLabels)).toBe("आंशिक भुगतान");
    expect(formatInvoiceStatusLabel("PAID", hi.pay.statusLabels)).toBe("भुगतान संपन्न");
    expect(formatInvoiceStatusLabel("SENT", hi.pay.statusLabels)).toBe("भेजा गया");
  });

  it("renders exact 6-decimal payment amounts and human status label in receipt HTML", async () => {
    const html = await buildReceiptHtml({
      invoiceNumber: "INV-2026-011",
      receiptNumber: "RCPT-INV-2026-011",
      publicId: "raseed_receipt_precision_011",
      title: "Advisory Retainer",
      merchantDisplayName: "Studio Merchant",
      merchantWallet: "0x71C7656EC7ab88b098defB751B7401B5f6d8976F",
      totalInvoiceAmountUsdc: 6_000_000n,
      totalPaidAmountUsdc: 3_123_450n,
      status: "PARTIALLY_PAID",
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      paymentEvents: [
        {
          txHash: "0x" + "11".repeat(32),
          payerAddress: "0x3333333333333333333333333333333333333333",
          amountUsdc: 1_000_000n,
          blockNumber: 100n,
          confirmedAt: new Date("2026-12-01T01:00:00.000Z"),
        },
        {
          txHash: "0x" + "22".repeat(32),
          payerAddress: "0x3333333333333333333333333333333333333333",
          amountUsdc: 2_123_450n,
          blockNumber: 105n,
          confirmedAt: new Date("2026-12-02T01:00:00.000Z"),
        },
      ],
    });

    expect(html).toContain("+1.00 USDC");
    expect(html).toContain("+2.12345 USDC");
    expect(html).toContain("3.12345 USDC");
    expect(html).toContain("6.00 USDC");
    expect(html).toContain("Status: Partially paid");
    expect(html).not.toContain("Status: PARTIALLY_PAID");
  });

  it("separates pending confirmation events from Total Paid and renders Overpaid notice when overpaid", async () => {
    const events = [
      {
        txHash: "0x" + "11".repeat(32),
        payerAddress: "0x3333333333333333333333333333333333333333",
        amountUsdc: 2_123_450n,
        blockNumber: 100n,
        confirmedAt: new Date("2026-12-01T01:00:00.000Z"),
      },
      {
        txHash: "0x" + "22".repeat(32),
        payerAddress: "0x3333333333333333333333333333333333333333",
        amountUsdc: 1_000_000n,
        blockNumber: 105n,
        confirmedAt: new Date("2026-12-02T01:00:00.000Z"),
      },
      {
        txHash: "0x" + "33".repeat(32),
        payerAddress: "0x3333333333333333333333333333333333333333",
        amountUsdc: 2_876_550n,
        blockNumber: 110n,
        confirmedAt: new Date("2026-12-02T02:00:00.000Z"),
      },
    ];

    const partitioned = partitionReceiptPaymentEvents(events, 3_123_450n);
    expect(partitioned.confirmedEvents).toHaveLength(2);
    expect(partitioned.confirmedTotalUsdc).toBe(3_123_450n);
    expect(partitioned.pendingEvents).toHaveLength(1);
    expect(partitioned.pendingTotalUsdc).toBe(2_876_550n);

    const fields = buildReceiptPdfEventFields(events, 3_123_450n);
    const pendingHtml = await buildReceiptHtml({
      invoiceNumber: "INV-0008",
      receiptNumber: "REC-0008",
      publicId: "raseed_inv_0008",
      title: "INV-0008 Partial",
      merchantDisplayName: "Merchant",
      merchantWallet: "0x71C7656EC7ab88b098defB751B7401B5f6d8976F",
      totalInvoiceAmountUsdc: 6_000_000n,
      totalPaidAmountUsdc: fields.confirmedTotalUsdc,
      status: "PARTIALLY_PAID",
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      paymentEvents: fields.paymentEvents,
      pendingPaymentEvents: fields.pendingPaymentEvents,
    });

    expect(pendingHtml).toContain("3.12345 USDC");
    expect(pendingHtml).toContain("PENDING CONFIRMATION");
    expect(pendingHtml).toContain("Pending confirmation");
    expect(pendingHtml).toContain("excluded from Total Paid");
    expect(pendingHtml).toContain("+2.87655 USDC");
    expect(pendingHtml).not.toContain("6.00 USDC USDC");

    // Once all 4 transactions confirm (total 8.87655 on a 6.00 invoice)
    const overpaidHtml = await buildReceiptHtml({
      invoiceNumber: "INV-0008",
      receiptNumber: "REC-0008",
      publicId: "raseed_inv_0008",
      title: "INV-0008 Overpaid",
      merchantDisplayName: "Merchant",
      merchantWallet: "0x71C7656EC7ab88b098defB751B7401B5f6d8976F",
      totalInvoiceAmountUsdc: 6_000_000n,
      totalPaidAmountUsdc: 8_876_550n,
      status: "PAID",
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      paymentEvents: [
        ...events,
        {
          txHash: "0x" + "44".repeat(32),
          payerAddress: "0x3333333333333333333333333333333333333333",
          amountUsdc: 2_876_550n,
          blockNumber: 112n,
          confirmedAt: new Date("2026-12-02T03:00:00.000Z"),
        },
      ],
    });

    expect(overpaidHtml).toContain("8.87655 USDC");
    expect(overpaidHtml).toContain("Overpaid by 2.87655 USDC");
    expect(overpaidHtml).not.toContain("PENDING CONFIRMATION");
  });

  it("computes pendingPaidUsdc, payableRemainingUsdc, plain CSV amounts, and guards manual pending clear", () => {
    const publicAmounts = computePayPublicAmounts({
      amountUsdc: 6_000_000n,
      paidAmountUsdc: 3_123_450n,
      nonInvalidatedEventsSum: 6_000_000n,
    });
    expect(publicAmounts).toEqual({
      remainingUsdc: 2_876_550n,
      pendingPaidUsdc: 2_876_550n,
      hasPendingPayment: true,
      payableRemainingUsdc: 0n,
      overpaidUsdc: 0n,
    });

    const vmPending = derivePayViewModel({
      status: "PARTIALLY_PAID",
      amountUsdc: 6_000_000n,
      paidAmountUsdc: 3_123_450n,
      remainingUsdc: publicAmounts.remainingUsdc,
      payableRemainingUsdc: publicAmounts.payableRemainingUsdc,
      hasPendingPayment: publicAmounts.hasPendingPayment,
      pendingPaidUsdc: publicAmounts.pendingPaidUsdc,
      payAmountInput: "2.87655",
      paymentStep: "idle",
      pendingTxHash: null,
      isCheckingFreshness: false,
      isConnected: true,
      isWrongChain: false,
      usdcBalanceRaw: 100_000_000n,
      allowanceRaw: 100_000_000n,
    });
    expect(vmPending.isAmountLocked).toBe(true);
    expect(vmPending.isWaitingConfirmation).toBe(true);
    expect(vmPending.canDownloadReceipt).toBe(false);

    expect(evaluatePendingTxClearEligibility({ state: "receipt_success" }).allowClear).toBe(false);
    expect(evaluatePendingTxClearEligibility({ state: "pending_in_mempool" }).allowClear).toBe(false);
    expect(evaluatePendingTxClearEligibility({ state: "rpc_error" }).allowClear).toBe(false);
    expect(evaluatePendingTxClearEligibility({ state: "receipt_reverted" }).allowClear).toBe(true);
    expect(evaluatePendingTxClearEligibility({ state: "not_found" }).allowClear).toBe(true);

    expect(formatMicroUsdcPlain(1_234_500_000n)).toBe("1234.50");
    expect(formatMicroUsdcPlain(2_123_450_000n)).toBe("2123.45");
    expect(formatMicroUsdcPlain(2_123_450n)).toBe("2.12345");
    expect(formatMicroUsdc(1_234_500_000n)).toBe("1,234.50");
  });
});
