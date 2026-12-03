import { MIN_INVOICE_AMOUNT_USDC } from "@/config/constants";
import {
  formatUsdc,
  parseStrictUsdcInput,
  STRICT_USDC_INPUT_REGEX,
} from "@/lib/currency";

export type PartialAmountValidationError =
  | "empty"
  | "invalid_decimals"
  | "invalid_format"
  | "zero"
  | "below_minimum"
  | "exceeds_remaining"
  | "exceeds_balance";

export interface PartialAmountValidationResult {
  valid: boolean;
  micro: bigint | null;
  reason: PartialAmountValidationError | null;
  minPayMicro: bigint;
}

/**
 * Returns the minimum single payment in micro-USDC: min(1.00 USDC, remainingUsdc).
 */
export function getMinPartialPayMicro(remainingUsdc: bigint): bigint {
  if (remainingUsdc <= 0n) return 0n;
  return remainingUsdc < MIN_INVOICE_AMOUNT_USDC ? remainingUsdc : MIN_INVOICE_AMOUNT_USDC;
}

/**
 * Computes 50% of remainingUsdc rounded UP to 6 decimals (micro-USDC) using bigint,
 * clamped so it is never below getMinPartialPayMicro(remainingUsdc).
 */
export function computeHalfRemainingMicro(remainingUsdc: bigint): bigint {
  if (remainingUsdc <= 0n) return 0n;
  const halfRoundedUp = (remainingUsdc + 1n) / 2n;
  const minPay = getMinPartialPayMicro(remainingUsdc);
  return halfRoundedUp < minPay ? minPay : halfRoundedUp;
}

/**
 * Strictly validates a partial-payment USDC amount string against remaining and wallet balance bounds.
 * Uses pure bigint micro-USDC arithmetic (zero floating point).
 */
export function validatePartialPaymentAmount(params: {
  input: string;
  remainingUsdc: bigint;
  userBalance?: bigint;
  checkBalance?: boolean;
}): PartialAmountValidationResult {
  const { input, remainingUsdc, userBalance, checkBalance = false } = params;
  const minPayMicro = getMinPartialPayMicro(remainingUsdc);

  if (typeof input !== "string") {
    return { valid: false, micro: null, reason: "invalid_format", minPayMicro };
  }

  const trimmed = input.trim();
  if (trimmed === "") {
    return { valid: false, micro: null, reason: "empty", minPayMicro };
  }

  if (!STRICT_USDC_INPUT_REGEX.test(trimmed)) {
    const reason = /^\d+\.\d{7,}$/.test(trimmed) ? "invalid_decimals" : "invalid_format";
    return { valid: false, micro: null, reason, minPayMicro };
  }

  const micro = parseStrictUsdcInput(trimmed);
  if (micro === null) {
    return { valid: false, micro: null, reason: "zero", minPayMicro };
  }

  if (micro > remainingUsdc) {
    return { valid: false, micro, reason: "exceeds_remaining", minPayMicro };
  }

  if (micro < minPayMicro) {
    return { valid: false, micro, reason: "below_minimum", minPayMicro };
  }

  if (checkBalance && userBalance !== undefined && micro > userBalance) {
    return { valid: false, micro, reason: "exceeds_balance", minPayMicro };
  }

  return { valid: true, micro, reason: null, minPayMicro };
}

/**
 * Only PAID or a non-DRAFT invoice with zero remaining balance is treated as fully completed.
 */
export function isInvoiceCompletedStatus(status: string, remainingUsdc: bigint): boolean {
  return status === "PAID" || (remainingUsdc === 0n && status !== "DRAFT");
}

/**
 * An invoice accepts payments when status is SENT or PARTIALLY_PAID and remainingUsdc > 0.
 */
export function isInvoicePayableStatus(status: string, remainingUsdc: bigint): boolean {
  return (status === "SENT" || status === "PARTIALLY_PAID") && remainingUsdc > 0n;
}

export interface PayPublicAmounts {
  remainingUsdc: bigint;
  pendingPaidUsdc: bigint;
  hasPendingPayment: boolean;
  payableRemainingUsdc: bigint;
  overpaidUsdc: bigint;
}

/**
 * Computes remaining, unconfirmed-pending, payable-remaining, and overpaid micro-USDC amounts
 * from stored invoice totals and non-invalidated PaymentEvent sums (without RPC calls).
 */
export function computePayPublicAmounts(params: {
  amountUsdc: bigint;
  paidAmountUsdc: bigint;
  nonInvalidatedEventsSum: bigint;
}): PayPublicAmounts {
  const { amountUsdc, paidAmountUsdc, nonInvalidatedEventsSum } = params;
  const remainingUsdc = amountUsdc > paidAmountUsdc ? amountUsdc - paidAmountUsdc : 0n;
  const pendingPaidUsdc =
    nonInvalidatedEventsSum > paidAmountUsdc
      ? nonInvalidatedEventsSum - paidAmountUsdc
      : 0n;
  const hasPendingPayment = pendingPaidUsdc > 0n;
  const accountedUsdc = paidAmountUsdc + pendingPaidUsdc;
  const payableRemainingUsdc =
    amountUsdc > accountedUsdc ? amountUsdc - accountedUsdc : 0n;
  const overpaidUsdc = paidAmountUsdc > amountUsdc ? paidAmountUsdc - amountUsdc : 0n;

  return {
    remainingUsdc,
    pendingPaidUsdc,
    hasPendingPayment,
    payableRemainingUsdc,
    overpaidUsdc,
  };
}

/**
 * Partitions non-invalidated payment events (ordered oldest-block-first) into those counted
 * inside `paidAmountUsdc` (Settled Payments) vs newer uncounted events (Pending confirmation).
 */
export function partitionReceiptPaymentEvents<T extends { amountUsdc: bigint }>(
  events: readonly T[],
  paidAmountUsdc: bigint
): {
  confirmedEvents: T[];
  pendingEvents: T[];
  confirmedTotalUsdc: bigint;
  pendingTotalUsdc: bigint;
} {
  const confirmedEvents: T[] = [];
  const pendingEvents: T[] = [];
  let confirmedTotalUsdc = 0n;
  let pendingTotalUsdc = 0n;
  let hitPending = false;

  for (const ev of events) {
    if (!hitPending && confirmedTotalUsdc + ev.amountUsdc <= paidAmountUsdc) {
      confirmedEvents.push(ev);
      confirmedTotalUsdc += ev.amountUsdc;
    } else {
      hitPending = true;
      pendingEvents.push(ev);
      pendingTotalUsdc += ev.amountUsdc;
    }
  }

  return {
    confirmedEvents,
    pendingEvents,
    confirmedTotalUsdc,
    pendingTotalUsdc,
  };
}

export interface ReceiptEventShape {
  txHash: string;
  payerAddress: string;
  amountUsdc: bigint;
  blockNumber: bigint | string;
  confirmedAt: Date | string;
}

/**
 * Formats and partitions chronological non-invalidated PaymentEvents into confirmed vs
 * pending-confirmation receipt rows so both public and merchant receipts stay consistent.
 */
export function buildReceiptPdfEventFields<T extends ReceiptEventShape>(
  events: readonly T[],
  paidAmountUsdc: bigint
): {
  confirmedTotalUsdc: bigint;
  paymentEvents: ReceiptEventShape[];
  pendingPaymentEvents: ReceiptEventShape[];
} {
  const { confirmedEvents, pendingEvents, confirmedTotalUsdc } =
    partitionReceiptPaymentEvents(events, paidAmountUsdc);
  const mapRow = (pe: T): ReceiptEventShape => ({
    txHash: pe.txHash,
    payerAddress: pe.payerAddress,
    amountUsdc: pe.amountUsdc,
    blockNumber: pe.blockNumber,
    confirmedAt: pe.confirmedAt,
  });
  return {
    confirmedTotalUsdc,
    paymentEvents: confirmedEvents.map(mapRow),
    pendingPaymentEvents: pendingEvents.map(mapRow),
  };
}

export type PendingTxChainProbe =
  | { state: "receipt_reverted" }
  | { state: "receipt_success" }
  | { state: "pending_in_mempool" }
  | { state: "not_found" }
  | { state: "rpc_error" };

/**
 * Only allows manually clearing a localStorage pending tx lock when the on-chain tx
 * reverted or does not exist on chain. Blocks clearing while pending or already succeeded.
 */
export function evaluatePendingTxClearEligibility(probe: PendingTxChainProbe): {
  allowClear: boolean;
  reason: PendingTxChainProbe["state"];
} {
  const allowClear =
    probe.state === "receipt_reverted" || probe.state === "not_found";
  return { allowClear, reason: probe.state };
}

export type FreshnessCheckResult =
  | {
      ok: true;
      freshRemainingUsdc: bigint;
      freshPayableRemainingUsdc: bigint;
      freshPaidAmountUsdc: bigint;
    }
  | {
      ok: false;
      kind: "already_paid" | "pending_confirmation" | "not_payable" | "stale_remaining";
      status: string;
      freshRemainingUsdc: bigint;
      freshPayableRemainingUsdc: bigint;
    };

/**
 * Re-validates the payer's selected micro-USDC amount against a freshly fetched invoice snapshot
 * before invoking any wallet approval or transaction.
 */
export function evaluatePreSubmitFreshness(params: {
  selectedMicro: bigint;
  freshStatus: string;
  freshRemainingUsdc: string | bigint;
  freshPaidAmountUsdc: string | bigint;
  freshPendingPaidUsdc?: string | bigint;
  freshHasPendingPayment?: boolean;
  freshPayableRemainingUsdc?: string | bigint;
}): FreshnessCheckResult {
  const freshRemaining = BigInt(params.freshRemainingUsdc);
  const freshPaid = BigInt(params.freshPaidAmountUsdc);
  const freshPending =
    params.freshPendingPaidUsdc !== undefined ? BigInt(params.freshPendingPaidUsdc) : 0n;
  const freshHasPending = params.freshHasPendingPayment ?? freshPending > 0n;
  const freshPayableRemaining =
    params.freshPayableRemainingUsdc !== undefined
      ? BigInt(params.freshPayableRemainingUsdc)
      : freshRemaining > freshPending
        ? freshRemaining - freshPending
        : 0n;

  if (isInvoiceCompletedStatus(params.freshStatus, freshRemaining)) {
    return {
      ok: false,
      kind: "already_paid",
      status: params.freshStatus,
      freshRemainingUsdc: freshRemaining,
      freshPayableRemainingUsdc: 0n,
    };
  }

  if (freshHasPending) {
    return {
      ok: false,
      kind: "pending_confirmation",
      status: params.freshStatus,
      freshRemainingUsdc: freshRemaining,
      freshPayableRemainingUsdc: freshPayableRemaining,
    };
  }

  if (!isInvoicePayableStatus(params.freshStatus, freshPayableRemaining)) {
    return {
      ok: false,
      kind: "not_payable",
      status: params.freshStatus,
      freshRemainingUsdc: freshRemaining,
      freshPayableRemainingUsdc: freshPayableRemaining,
    };
  }

  if (params.selectedMicro > freshPayableRemaining) {
    return {
      ok: false,
      kind: "stale_remaining",
      status: params.freshStatus,
      freshRemainingUsdc: freshRemaining,
      freshPayableRemainingUsdc: freshPayableRemaining,
    };
  }

  return {
    ok: true,
    freshRemainingUsdc: freshRemaining,
    freshPayableRemainingUsdc: freshPayableRemaining,
    freshPaidAmountUsdc: freshPaid,
  };
}

export type PollingOutcome =
  | { outcome: "paid_full" }
  | { outcome: "paid_partial"; remainingUsdc: bigint }
  | { outcome: "pending" };

/**
 * Determines whether a `/report` confirmation response settles THIS submitted tx as full or
 * partial settlement. Stays `"pending"` while `txConfirmed !== true`, and for `"PARTIALLY_PAID"`
 * requires `paidAmountUsdc` to increase above `baselinePaidUsdc` so an earlier partial status
 * never prematurely unlocks the pay button for a subsequent payment.
 */
export function evaluateReportConfirmation(params: {
  reportStatus: string;
  freshRemainingUsdc: bigint;
  txConfirmed?: boolean;
  freshPaidAmountUsdc?: bigint;
  baselinePaidUsdc?: bigint | null;
}): PollingOutcome {
  if (params.txConfirmed === false) {
    return { outcome: "pending" };
  }

  const paidIncreased =
    params.baselinePaidUsdc === undefined ||
    params.baselinePaidUsdc === null ||
    (params.freshPaidAmountUsdc !== undefined &&
      params.freshPaidAmountUsdc > params.baselinePaidUsdc);

  // When txConfirmed is omitted by older callers, preserve legacy PAID check;
  // when txConfirmed is true, PAID also requires txConfirmed === true above,
  // while PARTIALLY_PAID always requires paidIncreased (or PAID status).
  if (
    params.reportStatus === "PAID" &&
    (params.txConfirmed === true || params.freshRemainingUsdc === 0n)
  ) {
    if (
      params.txConfirmed === true ||
      paidIncreased
    ) {
      return { outcome: "paid_full" };
    }
    return { outcome: "pending" };
  }

  if (
    params.txConfirmed === true &&
    params.reportStatus === "PARTIALLY_PAID" &&
    paidIncreased &&
    params.freshRemainingUsdc > 0n
  ) {
    return { outcome: "paid_partial", remainingUsdc: params.freshRemainingUsdc };
  }

  if (
    params.txConfirmed === undefined &&
    params.reportStatus === "PARTIALLY_PAID" &&
    paidIncreased &&
    params.freshRemainingUsdc > 0n
  ) {
    return { outcome: "paid_partial", remainingUsdc: params.freshRemainingUsdc };
  }

  return { outcome: "pending" };
}

/**
 * Determines whether a fallback `GET /api/pay/[publicId]` poll confirms full or new partial settlement.
 * Requires `paidAmountUsdc > baselinePaidUsdc` and no pending unconfirmed payment so a second
 * in-flight payment never prematurely unlocks before its tx confirms on chain.
 */
export function evaluatePollInvoiceConfirmation(params: {
  status: string;
  remainingUsdc: bigint;
  paidAmountUsdc: bigint;
  baselinePaidUsdc: bigint | null;
  hasPendingPayment?: boolean;
}): PollingOutcome {
  if (params.hasPendingPayment) {
    return { outcome: "pending" };
  }
  const paidIncreased =
    params.baselinePaidUsdc !== null &&
    params.paidAmountUsdc > params.baselinePaidUsdc;
  if (isInvoiceCompletedStatus(params.status, params.remainingUsdc)) {
    if (params.baselinePaidUsdc === null || paidIncreased) {
      return { outcome: "paid_full" };
    }
    return { outcome: "pending" };
  }
  if (
    params.status === "PARTIALLY_PAID" &&
    params.remainingUsdc > 0n &&
    paidIncreased
  ) {
    return { outcome: "paid_partial", remainingUsdc: params.remainingUsdc };
  }
  return { outcome: "pending" };
}

export type PayStep =
  | "idle"
  | "approving"
  | "paying"
  | "waiting_confirmation"
  | "confirmed";

export interface PartialErrorStrings {
  errEmpty: string;
  errInvalidDecimals: string;
  errInvalidFormat: string;
  errZero: string;
  errBelowMinimum: string;
  errExceedsRemaining: string;
  errExceedsBalance: string;
}

/**
 * Maps raw invoice status enum values to localized human-readable badge labels.
 */
export function formatInvoiceStatusLabel(
  status: string,
  labels: Record<string, string>
): string {
  return labels[status] ?? status;
}

/**
 * Formats a localized inline error message for a partial-payment validation failure.
 */
export function formatPartialAmountErrorMessage(params: {
  reason: PartialAmountValidationError | null;
  minPayMicro: bigint;
  remainingUsdc: bigint;
  userBalance: bigint;
  strings: PartialErrorStrings;
}): string | null {
  const { reason, minPayMicro, remainingUsdc, userBalance, strings } = params;
  if (!reason) return null;
  switch (reason) {
    case "empty":
      return strings.errEmpty;
    case "invalid_decimals":
      return strings.errInvalidDecimals;
    case "invalid_format":
      return strings.errInvalidFormat;
    case "zero":
      return strings.errZero;
    case "below_minimum":
      return strings.errBelowMinimum.replace(
        "{amount}",
        formatUsdc(minPayMicro)
      );
    case "exceeds_remaining":
      return strings.errExceedsRemaining.replace(
        "{amount}",
        formatUsdc(remainingUsdc)
      );
    case "exceeds_balance":
      return strings.errExceedsBalance.replace(
        "{amount}",
        formatUsdc(userBalance)
      );
  }
}

export interface PayViewModelInput {
  status: string | null;
  amountUsdc?: bigint;
  paidAmountUsdc: bigint;
  remainingUsdc: bigint;
  payableRemainingUsdc?: bigint;
  hasPendingPayment?: boolean;
  pendingPaidUsdc?: bigint;
  payAmountInput: string;
  paymentStep: PayStep;
  pendingTxHash: string | null;
  isCheckingFreshness: boolean;
  isConnected: boolean;
  isWrongChain: boolean;
  usdcBalanceRaw: unknown;
  allowanceRaw: unknown;
}

/**
 * Computes all derived UI lock/status/step/validation flags for PayInvoiceClient.
 */
export function derivePayViewModel(input: PayViewModelInput) {
  const {
    status,
    amountUsdc,
    paidAmountUsdc,
    remainingUsdc,
    payableRemainingUsdc,
    hasPendingPayment = false,
    pendingPaidUsdc = 0n,
    payAmountInput,
    paymentStep,
    pendingTxHash,
    isCheckingFreshness,
    isConnected,
    isWrongChain,
    usdcBalanceRaw,
    allowanceRaw,
  } = input;

  const hasInvoice = status !== null;
  const hasBalanceLoaded =
    isConnected && !isWrongChain && typeof usdcBalanceRaw === "bigint";
  const userBalance = typeof usdcBalanceRaw === "bigint" ? usdcBalanceRaw : 0n;
  const currentAllowance = typeof allowanceRaw === "bigint" ? allowanceRaw : 0n;

  const isCancelledOrExpired = status === "CANCELLED" || status === "EXPIRED";
  const isDraft = status === "DRAFT";
  const isAlreadyPaid =
    hasInvoice && isInvoiceCompletedStatus(status, remainingUsdc);
  const isServerPending = hasPendingPayment || pendingPaidUsdc > 0n;
  const effectivePayableRemaining = payableRemainingUsdc ?? remainingUsdc;
  const overpaidUsdc =
    amountUsdc !== undefined && paidAmountUsdc > amountUsdc
      ? paidAmountUsdc - amountUsdc
      : 0n;

  const amountValidation = validatePartialPaymentAmount({
    input: payAmountInput,
    remainingUsdc: effectivePayableRemaining,
    userBalance,
    checkBalance: hasBalanceLoaded,
  });

  const selectedMicro = amountValidation.micro;
  const validSelectedMicro = amountValidation.valid ? amountValidation.micro : null;
  const hasInsufficientBalance =
    hasBalanceLoaded && selectedMicro !== null && selectedMicro > userBalance;

  const hasPendingLock = Boolean(pendingTxHash) || isServerPending;
  const effectivePaymentStep: PayStep =
    hasPendingLock && !isAlreadyPaid ? "waiting_confirmation" : paymentStep;
  const isAmountLocked =
    effectivePaymentStep !== "idle" || hasPendingLock || isCheckingFreshness;

  const isPaid =
    isAlreadyPaid || status === "PAID" || effectivePaymentStep === "confirmed";
  const isCancelled = status === "CANCELLED";
  const isExpired =
    status === "EXPIRED" || (isCancelledOrExpired && !isCancelled);
  const isTerminalOrDraft = isPaid || isCancelled || isExpired || isDraft;

  const isWaitingConfirmation = effectivePaymentStep === "waiting_confirmation";
  const hasConfirmedReceiptPayment =
    hasInvoice &&
    (status === "PAID" || (status === "PARTIALLY_PAID" && paidAmountUsdc > 0n));
  const canDownloadReceipt = !isWaitingConfirmation && hasConfirmedReceiptPayment;

  const step1Done = isConnected && !isWrongChain;
  const step1Active = !isConnected || isWrongChain;
  const step2Done =
    step1Done &&
    validSelectedMicro !== null &&
    currentAllowance >= validSelectedMicro &&
    validSelectedMicro > 0n;
  const step2Active = step1Done && !step2Done;
  const step3Done = isAlreadyPaid || effectivePaymentStep === "confirmed";
  const step3Active = step2Done && !step3Done;

  const showTotalPaidCard = isPaid;
  const showPartialBreakdown = !isPaid && (paidAmountUsdc > 0n || isServerPending);

  return {
    hasBalanceLoaded,
    userBalance,
    currentAllowance,
    isCancelledOrExpired,
    isDraft,
    isAlreadyPaid,
    isServerPending,
    hasPendingLock,
    effectivePayableRemaining,
    overpaidUsdc,
    amountValidation,
    selectedMicro,
    validSelectedMicro,
    hasInsufficientBalance,
    effectivePaymentStep,
    isAmountLocked,
    isPaid,
    isCancelled,
    isExpired,
    isTerminalOrDraft,
    isWaitingConfirmation,
    hasConfirmedReceiptPayment,
    canDownloadReceipt,
    step1Done,
    step1Active,
    step2Done,
    step2Active,
    step3Done,
    step3Active,
    showTotalPaidCard,
    showPartialBreakdown,
  };
}

export interface ExecutePayParams {
  selectedAmount: bigint;
  currentAllowance: bigint;
  routerAddress: `0x${string}`;
  onchainInvoiceId: `0x${string}`;
  merchantWallet: `0x${string}`;
  approve: (router: `0x${string}`, amount: bigint) => Promise<`0x${string}`>;
  pay: (
    onchainInvoiceId: `0x${string}`,
    merchantWallet: `0x${string}`,
    amount: bigint
  ) => Promise<`0x${string}`>;
  waitForTransactionReceipt: (hash: `0x${string}`) => Promise<{ status: string }>;
  refetchAllowance: () => Promise<unknown>;
  onStepChange: (step: "approving" | "paying") => void;
  approvalRevertedMessage: string;
}

/**
 * Executes exact-amount ERC20 approve (only when allowance < selectedAmount)
 * followed by PaymentRouter.pay with the exact selectedAmount.
 */
export async function executePayApprovalAndTransfer(
  params: ExecutePayParams
): Promise<`0x${string}`> {
  if (params.selectedAmount <= 0n) {
    throw new Error("Payment amount must be positive.");
  }

  if (params.currentAllowance < params.selectedAmount) {
    params.onStepChange("approving");
    const approveTx = await params.approve(params.routerAddress, params.selectedAmount);
    const approveReceipt = await params.waitForTransactionReceipt(approveTx);
    if (approveReceipt.status !== "success") {
      throw new Error(params.approvalRevertedMessage);
    }
    await params.refetchAllowance();
  }

  params.onStepChange("paying");
  return await params.pay(
    params.onchainInvoiceId,
    params.merchantWallet,
    params.selectedAmount
  );
}
