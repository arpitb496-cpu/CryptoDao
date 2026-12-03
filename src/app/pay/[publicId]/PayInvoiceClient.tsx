"use client";

import React, { useState, useEffect, useCallback, useRef } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useAccount, useSwitchChain, useReadContract, useWriteContract, usePublicClient } from "wagmi";
import { ConnectButton } from "@rainbow-me/rainbowkit";
import { ERC20_ABI, PAYMENT_ROUTER_ABI } from "@/config/contracts";
import { avalancheFuji } from "viem/chains";
import { Loader2, Download } from "lucide-react";
import { isConfiguredAddress } from "@/config/network";
import { formatMicroUsdcForInput, formatUsdc } from "@/lib/currency";
import {
  computeHalfRemainingMicro,
  derivePayViewModel,
  evaluatePendingTxClearEligibility,
  evaluatePollInvoiceConfirmation,
  evaluatePreSubmitFreshness,
  evaluateReportConfirmation,
  executePayApprovalAndTransfer,
  formatInvoiceStatusLabel,
  formatPartialAmountErrorMessage,
  isInvoiceCompletedStatus,
  type PendingTxChainProbe,
} from "@/lib/pay/partial-payment";
import en from "@/locales/en.json";
import hi from "@/locales/hi.json";

interface PublicInvoiceData {
  publicId: string;
  onchainInvoiceId: `0x${string}`;
  title: string;
  notes?: string | null;
  currencyDisplay: string;
  amountUsdc: string;
  paidAmountUsdc: string;
  remainingUsdc: string;
  pendingPaidUsdc?: string;
  hasPendingPayment?: boolean;
  payableRemainingUsdc?: string;
  dueDate: string;
  status: string;
  merchant: {
    displayName: string;
    businessName?: string | null;
    walletAddress: `0x${string}`;
  };
  items: Array<{
    description: string;
    quantity: number;
    unitAmountUsdc: string;
  }>;
  network: {
    chainId: number;
    networkName: string;
    routerAddress: `0x${string}` | null;
    routerConfigured?: boolean;
    usdcAddress: `0x${string}`;
    explorerUrl: string;
  };
}

export default function PayInvoiceClient({ publicId }: { publicId: string }) {
  const router = useRouter();
  const [invoice, setInvoice] = useState<PublicInvoiceData | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [lang, setLang] = useState<"en" | "hi">(() => {
    if (typeof window !== "undefined") {
      const l = new URLSearchParams(window.location.search).get("lang");
      if (l === "hi" || l === "en") return l;
    }
    return "en";
  });

  const pendingTxStorageKey = `raseed_pending_tx_${publicId}`;
  const [pendingTxHash, setPendingTxHash] = useState<string | null>(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem(`raseed_pending_tx_${publicId}`);
    }
    return null;
  });
  const [reportStatusMessage, setReportStatusMessage] = useState<string | null>(null);
  const [paymentStep, setPaymentStep] = useState<"idle" | "approving" | "paying" | "waiting_confirmation" | "confirmed">(() => {
    if (typeof window !== "undefined" && localStorage.getItem(`raseed_pending_tx_${publicId}`)) {
      return "waiting_confirmation";
    }
    return "idle";
  });
  const [txHash, setTxHash] = useState<string | null>(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem(`raseed_pending_tx_${publicId}`);
    }
    return null;
  });
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [downloadingReceipt, setDownloadingReceipt] = useState(false);
  const [receiptError, setReceiptError] = useState<string | null>(null);
  const [payAmountInput, setPayAmountInput] = useState<string>("");
  const [partialConfirmationNotice, setPartialConfirmationNotice] = useState<{
    txHash: string;
    remainingUsdc: bigint;
  } | null>(null);
  const [isCheckingFreshness, setIsCheckingFreshness] = useState(false);
  const [isPollTimedOut, setIsPollTimedOut] = useState(false);
  const [isCheckingPendingTx, setIsCheckingPendingTx] = useState(false);
  const [pollRetryTick, setPollRetryTick] = useState(0);
  const hasCustomAmountRef = useRef(false);
  const baselinePaidUsdcRef = useRef<bigint | null>(null);

  const payStrings = (lang === "hi" ? hi : en).pay;

  const { address, isConnected, chain } = useAccount();
  const { switchChain } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();
  const publicClient = usePublicClient();

  const applyFetchedInvoice = useCallback(
    (data: PublicInvoiceData) => {
      setInvoice(data);
      const dataRemaining = BigInt(data.remainingUsdc);
      const dataPayableRemaining =
        data.payableRemainingUsdc !== undefined
          ? BigInt(data.payableRemainingUsdc)
          : dataRemaining;
      const dataHasPending =
        Boolean(data.hasPendingPayment) ||
        (data.pendingPaidUsdc !== undefined && BigInt(data.pendingPaidUsdc) > 0n);
      const isCompleted = isInvoiceCompletedStatus(data.status, dataRemaining);

      if (isCompleted) {
        if (typeof window !== "undefined") {
          localStorage.removeItem(pendingTxStorageKey);
        }
        setPendingTxHash(null);
        setPaymentStep("confirmed");
        setIsPollTimedOut(false);
        setReportStatusMessage(null);
      } else if (dataHasPending) {
        setPaymentStep("waiting_confirmation");
        setReportStatusMessage((prev) => prev ?? payStrings.errPendingConfirmation);
        if (dataPayableRemaining > 0n && !hasCustomAmountRef.current) {
          setPayAmountInput(formatMicroUsdcForInput(dataPayableRemaining));
        }
      } else if (dataPayableRemaining > 0n && !hasCustomAmountRef.current) {
        setPayAmountInput(formatMicroUsdcForInput(dataPayableRemaining));
      }
    },
    [pendingTxStorageKey, payStrings.errPendingConfirmation]
  );

  useEffect(() => {
    let ignore = false;
    async function load() {
      try {
        const res = await fetch(`/api/pay/${publicId}`);
        if (!res.ok) {
          if (!ignore) setNotFound(true);
          return;
        }
        const data = (await res.json()) as PublicInvoiceData;
        if (!ignore) {
          applyFetchedInvoice(data);
        }
      } catch {
        if (!ignore) setNotFound(true);
      } finally {
        if (!ignore) setLoading(false);
      }
    }
    load();
    return () => {
      ignore = true;
    };
  }, [publicId, applyFetchedInvoice]);

  // Read USDC Balance
  const { data: usdcBalanceRaw, refetch: refetchBalance } = useReadContract({
    address: invoice?.network.usdcAddress,
    abi: ERC20_ABI,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    query: { enabled: !!address && !!invoice },
  });

  // Read USDC Allowance for PaymentRouter
  const { data: allowanceRaw, refetch: refetchAllowance } = useReadContract({
    address: invoice?.network.usdcAddress,
    abi: ERC20_ABI,
    functionName: "allowance",
    args: address && invoice?.network.routerAddress ? [address, invoice.network.routerAddress] : undefined,
    query: { enabled: !!address && !!invoice?.network.routerAddress },
  });

  const amountUsdc = invoice ? BigInt(invoice.amountUsdc) : 0n;
  const paidAmountUsdc = invoice ? BigInt(invoice.paidAmountUsdc || "0") : 0n;
  const remainingUsdc = invoice ? BigInt(invoice.remainingUsdc) : 0n;
  const pendingPaidUsdc = invoice?.pendingPaidUsdc ? BigInt(invoice.pendingPaidUsdc) : 0n;
  const hasPendingPayment = Boolean(invoice?.hasPendingPayment) || pendingPaidUsdc > 0n;
  const payableRemainingUsdc =
    invoice?.payableRemainingUsdc !== undefined
      ? BigInt(invoice.payableRemainingUsdc)
      : remainingUsdc > pendingPaidUsdc
        ? remainingUsdc - pendingPaidUsdc
        : 0n;
  const isWrongChain = isConnected && chain?.id !== (invoice?.network.chainId || avalancheFuji.id);

  const {
    userBalance,
    currentAllowance,
    isCancelledOrExpired,
    isDraft,
    isAlreadyPaid,
    hasPendingLock,
    effectivePayableRemaining,
    overpaidUsdc,
    amountValidation,
    selectedMicro,
    hasInsufficientBalance,
    effectivePaymentStep,
    isAmountLocked,
    isPaid,
    isCancelled,
    isExpired,
    isTerminalOrDraft,
    canDownloadReceipt,
    step1Done,
    step1Active,
    step2Done,
    step2Active,
    step3Done,
    step3Active,
    showTotalPaidCard,
    showPartialBreakdown,
  } = derivePayViewModel({
    status: invoice?.status ?? null,
    amountUsdc,
    paidAmountUsdc,
    remainingUsdc,
    payableRemainingUsdc,
    hasPendingPayment,
    pendingPaidUsdc,
    payAmountInput,
    paymentStep,
    pendingTxHash,
    isCheckingFreshness,
    isConnected,
    isWrongChain,
    usdcBalanceRaw,
    allowanceRaw,
  });

  const statusChipStyle = isPaid
    ? { background: "#a4d4c5", color: "#0a0a0a" }
    : (isCancelledOrExpired || isCancelled || isExpired)
    ? { background: "#fee2e2", color: "#991b1b" }
    : { background: "#ffb084", color: "#0a0a0a" };

  const amountErrorText = invoice && !isTerminalOrDraft && !isAmountLocked
    ? formatPartialAmountErrorMessage({
        reason: amountValidation.reason,
        minPayMicro: amountValidation.minPayMicro,
        remainingUsdc: effectivePayableRemaining,
        userBalance,
        strings: payStrings,
      })
    : null;

  const invoiceAmountUsdcRef = useRef<bigint | null>(null);
  useEffect(() => {
    invoiceAmountUsdcRef.current = invoice ? BigInt(invoice.amountUsdc) : null;
  }, [invoice]);

  const formatAddress = (addr?: string) => {
    if (!addr) return "";
    return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
  };

  const clearPendingTx = useCallback((errorMsg?: string) => {
    if (typeof window !== "undefined") {
      localStorage.removeItem(pendingTxStorageKey);
    }
    setPendingTxHash(null);
    setTxHash(null);
    setPaymentStep("idle");
    setIsPollTimedOut(false);
    setReportStatusMessage(null);
    if (errorMsg) {
      setErrorMessage(errorMsg);
    }
  }, [pendingTxStorageKey]);

  const handleCheckAgain = useCallback(async () => {
    setErrorMessage(null);
    setIsPollTimedOut(false);
    const activeTx = txHash || pendingTxHash;
    if (activeTx) {
      setPollRetryTick((tick) => tick + 1);
      return;
    }
    try {
      const res = await fetch(`/api/pay/${publicId}`);
      if (res.ok) {
        const data = (await res.json()) as PublicInvoiceData;
        const dataRemaining = BigInt(data.remainingUsdc);
        const dataPayableRemaining =
          data.payableRemainingUsdc !== undefined
            ? BigInt(data.payableRemainingUsdc)
            : dataRemaining;
        const dataHasPending =
          Boolean(data.hasPendingPayment) ||
          (data.pendingPaidUsdc !== undefined && BigInt(data.pendingPaidUsdc) > 0n);
        setInvoice(data);
        if (isInvoiceCompletedStatus(data.status, dataRemaining)) {
          setPaymentStep("confirmed");
          setReportStatusMessage(null);
        } else if (!dataHasPending) {
          setPaymentStep("idle");
          setReportStatusMessage(null);
          if (dataPayableRemaining > 0n) {
            setPayAmountInput(formatMicroUsdcForInput(dataPayableRemaining));
          }
        }
      }
    } catch {
      setErrorMessage(payStrings.errRefreshFailed);
    }
  }, [txHash, pendingTxHash, publicId, payStrings.errRefreshFailed]);

  const handleManualClearPending = useCallback(async () => {
    const activeTx = txHash || pendingTxHash;
    if (typeof window !== "undefined") {
      const confirmed = window.confirm(payStrings.clearPendingConfirmPrompt);
      if (!confirmed) return;
    }

    if (!activeTx) {
      await handleCheckAgain();
      return;
    }

    setIsCheckingPendingTx(true);
    setErrorMessage(null);
    try {
      let probe: PendingTxChainProbe = { state: "rpc_error" };
      if (publicClient && activeTx.startsWith("0x")) {
        try {
          const receipt = await publicClient.getTransactionReceipt({
            hash: activeTx as `0x${string}`,
          });
          probe = {
            state: receipt.status === "reverted" ? "receipt_reverted" : "receipt_success",
          };
        } catch {
          try {
            const txObj = await publicClient.getTransaction({
              hash: activeTx as `0x${string}`,
            });
            probe = { state: txObj ? "pending_in_mempool" : "not_found" };
          } catch (txErr: unknown) {
            const errName = txErr instanceof Error ? txErr.name : "";
            const errMsg = (
              txErr instanceof Error ? txErr.message : String(txErr)
            ).toLowerCase();
            const isNotFound =
              errName === "TransactionNotFoundError" ||
              errMsg.includes("could not be found") ||
              errMsg.includes("not found");
            probe = { state: isNotFound ? "not_found" : "rpc_error" };
          }
        }
      }

      const clearance = evaluatePendingTxClearEligibility(probe);
      if (!clearance.allowClear) {
        setErrorMessage(
          clearance.reason === "receipt_success"
            ? payStrings.clearPendingBlockedSuccess
            : payStrings.clearPendingBlockedPending
        );
        return;
      }

      clearPendingTx(
        lang === "en"
          ? "Pending transaction cleared after confirming it reverted or was not found on chain."
          : "ऑन-चेन विफलता या अनुपस्थिति की पुष्टि के बाद लंबित स्थिति हटा दी गई।"
      );
    } finally {
      setIsCheckingPendingTx(false);
    }
  }, [
    txHash,
    pendingTxHash,
    payStrings.clearPendingConfirmPrompt,
    payStrings.clearPendingBlockedSuccess,
    payStrings.clearPendingBlockedPending,
    handleCheckAgain,
    publicClient,
    clearPendingTx,
    lang,
  ]);

  useEffect(() => {
    const activeTx = txHash || pendingTxHash;
    if (paymentStep !== "waiting_confirmation" || !activeTx) return;

    let cancelled = false;
    let attempts = 0;
    const maxAttempts = 36;

    const completePartialConfirmation = (updatedRemaining: bigint, updatedInvoice?: PublicInvoiceData) => {
      if (typeof window !== "undefined") {
        localStorage.removeItem(pendingTxStorageKey);
      }
      if (!cancelled) {
        setPendingTxHash(null);
        setTxHash(null);
        setIsPollTimedOut(false);
        setReportStatusMessage(null);
        hasCustomAmountRef.current = false;
        const nextPayable =
          updatedInvoice?.payableRemainingUsdc !== undefined
            ? BigInt(updatedInvoice.payableRemainingUsdc)
            : updatedRemaining;
        setPartialConfirmationNotice({ txHash: activeTx, remainingUsdc: updatedRemaining });
        setPayAmountInput(formatMicroUsdcForInput(nextPayable));
        if (updatedInvoice) {
          setInvoice(updatedInvoice);
        }
        setPaymentStep("idle");
        refetchBalance();
        refetchAllowance();
      }
    };

    const completeFullConfirmation = (updatedInvoice?: PublicInvoiceData) => {
      if (typeof window !== "undefined") {
        localStorage.removeItem(pendingTxStorageKey);
      }
      if (!cancelled) {
        setPendingTxHash(null);
        setIsPollTimedOut(false);
        setPartialConfirmationNotice(null);
        setPaymentStep("confirmed");
        setReportStatusMessage(null);
        if (updatedInvoice) {
          setInvoice(updatedInvoice);
        }
        refetchBalance();
        refetchAllowance();
      }
    };

    if (publicClient && activeTx.startsWith("0x")) {
      publicClient
        .waitForTransactionReceipt({ hash: activeTx as `0x${string}`, timeout: 180_000 })
        .then((receipt: { status: string }) => {
          if (receipt.status !== "success" && !cancelled) {
            clearPendingTx(
              lang === "en"
                ? "Payment transaction reverted on-chain. You may try again."
                : "भुगतान लेनदेन ब्लॉकचेन पर विफल (reverted) हो गया। आप पुनः प्रयास कर सकते हैं।"
            );
          }
        })
        .catch((receiptErr: unknown) => {
          console.debug("Receipt tracking error:", receiptErr);
          const msg = (receiptErr instanceof Error ? receiptErr.message : String(receiptErr)).toLowerCase();
          if (msg.includes("revert") && !cancelled) {
            clearPendingTx(
              lang === "en"
                ? "Payment transaction reverted on-chain. You may try again."
                : "भुगतान लेनदेन ब्लॉकचेन पर विफल (reverted) हो गया। आप पुनः प्रयास कर सकते हैं।"
            );
          }
        });
    }

    const checkAndReport = async () => {
      attempts++;
      try {
        const reportRes = await fetch(`/api/pay/${publicId}/report`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ publicId, txHash: activeTx }),
        });

        if (!reportRes.ok) {
          const errData = await reportRes.json().catch(() => ({}));
          const errMsg = typeof errData.error === "string" ? errData.error : `HTTP ${reportRes.status}`;
          console.debug("Payment report error:", errMsg);

          if (errMsg.toLowerCase().includes("revert") || errMsg.toLowerCase().includes("failed on-chain")) {
            if (!cancelled) {
              clearPendingTx(
                lang === "en"
                  ? "Payment transaction reverted on-chain. You may try again."
                  : "भुगतान लेनदेन ब्लॉकचेन पर विफल (reverted) हो गया। आप पुनः प्रयास कर सकते हैं।"
              );
            }
            return true;
          }

          if (!cancelled) {
            setReportStatusMessage(
              lang === "en"
                ? "Payment sent. We are still confirming it, please keep this page open."
                : "भुगतान भेज दिया गया है। हम अभी भी इसकी पुष्टि कर रहे हैं, कृपया इस पेज को खुला रखें।"
            );
          }
        } else {
          const reportData = await reportRes.json();
          const invRes = await fetch(`/api/pay/${publicId}`);
          let updated: PublicInvoiceData | undefined;
          if (invRes.ok) {
            updated = (await invRes.json()) as PublicInvoiceData;
            if (!cancelled) setInvoice(updated);
          }
          const fallbackRemaining =
            invoiceAmountUsdcRef.current !== null && reportData.paidAmountUsdc
              ? invoiceAmountUsdcRef.current > BigInt(reportData.paidAmountUsdc)
                ? invoiceAmountUsdcRef.current - BigInt(reportData.paidAmountUsdc)
                : 0n
              : 0n;
          const freshRemainingUsdc = updated ? BigInt(updated.remainingUsdc) : fallbackRemaining;
          const freshPaidAmountUsdc = updated
            ? BigInt(updated.paidAmountUsdc || "0")
            : reportData.paidAmountUsdc !== undefined
              ? BigInt(reportData.paidAmountUsdc)
              : undefined;

          const decision = evaluateReportConfirmation({
            reportStatus: reportData.status,
            freshRemainingUsdc,
            txConfirmed: reportData.txConfirmed === true,
            freshPaidAmountUsdc,
            baselinePaidUsdc: baselinePaidUsdcRef.current,
          });

          if (decision.outcome === "paid_full") {
            completeFullConfirmation(updated);
            return true;
          }
          if (decision.outcome === "paid_partial") {
            completePartialConfirmation(decision.remainingUsdc, updated);
            return true;
          }

          if (!cancelled) {
            const confs =
              typeof reportData.confirmationsCount === "number" &&
              typeof reportData.requiredConfirmations === "number"
                ? ` (${reportData.confirmationsCount}/${reportData.requiredConfirmations})`
                : "";
            setReportStatusMessage(
              lang === "en"
                ? `Waiting for blockchain confirmations${confs}. This can take a minute.`
                : `ब्लॉकचेन पुष्टि की प्रतीक्षा की जा रही है${confs}। इसमें एक मिनट लग सकता है।`
            );
          }
        }

        if (!reportRes.ok) {
          const invRes = await fetch(`/api/pay/${publicId}`);
          if (invRes.ok) {
            const updated = (await invRes.json()) as PublicInvoiceData;
            if (!cancelled) setInvoice(updated);
            const updatedHasPending =
              Boolean(updated.hasPendingPayment) ||
              (updated.pendingPaidUsdc !== undefined && BigInt(updated.pendingPaidUsdc) > 0n);
            const pollOutcome = evaluatePollInvoiceConfirmation({
              status: updated.status,
              remainingUsdc: BigInt(updated.remainingUsdc),
              paidAmountUsdc: BigInt(updated.paidAmountUsdc || "0"),
              baselinePaidUsdc: baselinePaidUsdcRef.current,
              hasPendingPayment: updatedHasPending,
            });
            if (pollOutcome.outcome === "paid_full") {
              completeFullConfirmation(updated);
              return true;
            }
            if (pollOutcome.outcome === "paid_partial") {
              completePartialConfirmation(pollOutcome.remainingUsdc, updated);
              return true;
            }
          }
        }
      } catch (networkErr) {
        console.debug("Network polling issue:", networkErr);
        if (!cancelled) {
          setReportStatusMessage(
            lang === "en"
              ? "Waiting for blockchain confirmations. This can take a minute."
              : "ब्लॉकचेन पुष्टि की प्रतीक्षा की जा रही है। इसमें एक मिनट लग सकता है।"
          );
        }
      }

      if (attempts >= maxAttempts && !cancelled) {
        setIsPollTimedOut(true);
        setReportStatusMessage(payStrings.stillConfirmingTimeout);
        return true;
      }
      return false;
    };

    checkAndReport();

    const interval = setInterval(async () => {
      const done = await checkAndReport();
      if (done) clearInterval(interval);
    }, 5000);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [paymentStep, txHash, pendingTxHash, publicId, pendingTxStorageKey, lang, refetchBalance, refetchAllowance, clearPendingTx, publicClient, pollRetryTick, payStrings.stillConfirmingTimeout]);

  const handlePay = async () => {
    if (!invoice || !address || isDraft || isCancelledOrExpired || isAmountLocked || hasPendingLock) return;
    if (!isConfiguredAddress(invoice?.network?.routerAddress)) {
      setErrorMessage(
        lang === "en"
          ? "Contract address not configured in this environment. Payment is disabled."
          : "इस परिवेश में अनुबंध पता कॉन्फ़िगर नहीं है। भुगतान अक्षम है।"
      );
      return;
    }

    if (!amountValidation.valid || amountValidation.micro === null) {
      const inlineErr = formatPartialAmountErrorMessage({
        reason: amountValidation.reason,
        minPayMicro: amountValidation.minPayMicro,
        remainingUsdc,
        userBalance,
        strings: payStrings,
      });
      if (inlineErr) setErrorMessage(inlineErr);
      return;
    }

    const selectedAmount = amountValidation.micro;
    setErrorMessage(null);
    setIsCheckingFreshness(true);

    try {
      let freshData: PublicInvoiceData;
      try {
        const freshRes = await fetch(`/api/pay/${publicId}`);
        if (!freshRes.ok) {
          setErrorMessage(payStrings.errRefreshFailed);
          return;
        }
        freshData = (await freshRes.json()) as PublicInvoiceData;
      } catch {
        setErrorMessage(payStrings.errRefreshFailed);
        return;
      }

      setInvoice(freshData);

      const freshness = evaluatePreSubmitFreshness({
        selectedMicro: selectedAmount,
        freshStatus: freshData.status,
        freshRemainingUsdc: freshData.remainingUsdc,
        freshPaidAmountUsdc: freshData.paidAmountUsdc,
        freshPendingPaidUsdc: freshData.pendingPaidUsdc,
        freshHasPendingPayment: freshData.hasPendingPayment,
        freshPayableRemainingUsdc: freshData.payableRemainingUsdc,
      });

      if (!freshness.ok) {
        if (freshness.kind === "already_paid") {
          if (typeof window !== "undefined") {
            localStorage.removeItem(pendingTxStorageKey);
          }
          setPendingTxHash(null);
          setPartialConfirmationNotice(null);
          setPaymentStep("confirmed");
          setErrorMessage(
            payStrings.errInvoiceNotPayable.replace(
              "{status}",
              formatInvoiceStatusLabel(freshData.status, payStrings.statusLabels)
            )
          );
        } else if (freshness.kind === "pending_confirmation") {
          setPaymentStep("waiting_confirmation");
          setReportStatusMessage(payStrings.errPendingConfirmation);
          setErrorMessage(payStrings.errPendingConfirmation);
        } else if (freshness.kind === "not_payable") {
          setErrorMessage(
            payStrings.errInvoiceNotPayable.replace(
              "{status}",
              formatInvoiceStatusLabel(freshData.status, payStrings.statusLabels)
            )
          );
        } else {
          hasCustomAmountRef.current = false;
          setPayAmountInput(formatMicroUsdcForInput(freshness.freshPayableRemainingUsdc));
          setErrorMessage(
            payStrings.errStaleRemaining.replace(
              "{amount}",
              formatUsdc(freshness.freshPayableRemainingUsdc)
            )
          );
        }
        return;
      }

      if (!isConfiguredAddress(freshData.network?.routerAddress)) {
        setErrorMessage(
          lang === "en"
            ? "Contract address not configured in this environment. Payment is disabled."
            : "इस परिवेश में अनुबंध पता कॉन्फ़िगर नहीं है। भुगतान अक्षम है।"
        );
        return;
      }

      setIsCheckingFreshness(false);
      setPartialConfirmationNotice(null);
      baselinePaidUsdcRef.current = freshness.freshPaidAmountUsdc;

      const payTx = await executePayApprovalAndTransfer({
        selectedAmount,
        currentAllowance,
        routerAddress: freshData.network.routerAddress,
        onchainInvoiceId: freshData.onchainInvoiceId,
        merchantWallet: freshData.merchant.walletAddress,
        approve: (router, amount) =>
          writeContractAsync({
            address: freshData.network.usdcAddress,
            abi: ERC20_ABI,
            functionName: "approve",
            args: [router, amount],
          }),
        pay: (invoiceId, merchant, amount) =>
          writeContractAsync({
            address: freshData.network.routerAddress as `0x${string}`,
            abi: PAYMENT_ROUTER_ABI,
            functionName: "pay",
            args: [invoiceId, merchant, amount],
          }),
        waitForTransactionReceipt: (hash) => {
          if (!publicClient) {
            throw new Error("Blockchain client is unavailable.");
          }
          return publicClient.waitForTransactionReceipt({ hash });
        },
        refetchAllowance,
        onStepChange: setPaymentStep,
        approvalRevertedMessage:
          lang === "en"
            ? "USDC approval transaction reverted on-chain."
            : "USDC स्वीकृति लेनदेन ब्लॉकचेन पर विफल (reverted) हो गया।",
      });

      setTxHash(payTx);
      setPendingTxHash(payTx);
      if (typeof window !== "undefined") {
        localStorage.setItem(pendingTxStorageKey, payTx);
      }

      setPaymentStep("waiting_confirmation");

      if (publicClient) {
        publicClient
          .waitForTransactionReceipt({ hash: payTx })
          .then((receipt: { status: string }) => {
            if (receipt.status !== "success") {
              clearPendingTx(
                lang === "en"
                  ? "Payment transaction reverted on-chain. You may try again."
                  : "भुगतान लेनदेन ब्लॉकचेन पर विफल (reverted) हो गया। आप पुनः प्रयास कर सकते हैं।"
              );
            }
          })
          .catch((receiptErr: unknown) => {
            console.warn("Receipt tracking error:", receiptErr);
          });
      }
    } catch (err: unknown) {
      console.error("Payment flow failed:", err);
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("User rejected") || msg.includes("denied")) {
        setErrorMessage(
          lang === "en" ? "Transaction cancelled in wallet." : "वॉलेट में लेनदेन रद्द कर दिया गया।"
        );
      } else {
        setErrorMessage(msg.slice(0, 160));
      }
      setPaymentStep("idle");
    } finally {
      setIsCheckingFreshness(false);
    }
  };

  const handleDownloadReceipt = async () => {
    if (!invoice || downloadingReceipt) return;
    setDownloadingReceipt(true);
    setReceiptError(null);

    const fetchReceiptOnce = async () => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 30_000);
      try {
        const res = await fetch(`/api/pay/${encodeURIComponent(publicId)}/receipt`, {
          signal: controller.signal,
        });
        if (!res.ok) {
          const err = new Error(`HTTP ${res.status}`) as Error & { retryable?: boolean };
          err.retryable = res.status >= 500;
          throw err;
        }
        return res;
      } catch (err: unknown) {
        if (err && typeof err === "object" && "retryable" in err) {
          throw err;
        }
        const retryErr = (err instanceof Error ? err : new Error(String(err))) as Error & {
          retryable?: boolean;
        };
        retryErr.retryable = true;
        throw retryErr;
      } finally {
        clearTimeout(timeoutId);
      }
    };

    try {
      let res: Response;
      try {
        res = await fetchReceiptOnce();
      } catch (firstErr: unknown) {
        const isRetryable = Boolean(
          firstErr &&
            typeof firstErr === "object" &&
            "retryable" in firstErr &&
            (firstErr as { retryable?: boolean }).retryable
        );
        if (!isRetryable) throw firstErr;
        res = await fetchReceiptOnce();
      }

      const blob = await res.blob();
      const disposition = res.headers.get("Content-Disposition") || "";
      const filenameMatch = disposition.match(/filename="([^"]+)"/);
      const filename = filenameMatch?.[1] || `Receipt-${publicId}.pdf`;

      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {
      setReceiptError(payStrings.downloadReceiptFailed);
    } finally {
      setDownloadingReceipt(false);
    }
  };

  const renderReceiptDownloadButton = (surface: "dark" | "light") => {
    const buttonClasses =
      surface === "dark"
        ? "bg-[#fffaf0] hover:bg-[#f5f0e0] text-[#0a0a0a]"
        : "bg-[#0a0a0a] hover:bg-[#1f1f1f] text-[#fffaf0]";
    const errorClass = surface === "dark" ? "text-[#ffb084]" : "text-[#991b1b]";

    return (
      <div className="pt-2 flex flex-col items-center gap-2 w-full">
        <button
          type="button"
          data-testid="download-receipt-btn"
          onClick={handleDownloadReceipt}
          disabled={downloadingReceipt}
          className={`inline-flex items-center justify-center gap-2 min-h-[44px] px-5 py-2.5 rounded-full text-xs font-medium cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed transition-colors ${buttonClasses}`}
        >
          {downloadingReceipt ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <Download className="w-4 h-4" />
          )}
          <span>
            {downloadingReceipt
              ? payStrings.downloadingReceipt
              : payStrings.downloadReceipt}
          </span>
        </button>
        {receiptError && (
          <p role="alert" className={`text-xs m-0 ${errorClass}`}>
            {receiptError}
          </p>
        )}
      </div>
    );
  };

  if (loading) {
    return (
      <div className="w-full min-h-screen bg-[#fffaf0] text-[#0a0a0a] flex items-center justify-center p-6">
        <div className="flex flex-col items-center gap-3">
          <Loader2 className="w-7 h-7 text-[#0a0a0a] animate-spin" />
          <p className="text-xs text-[#6a6a6a]">Loading invoice...</p>
        </div>
      </div>
    );
  }

  if (notFound || !invoice) {
    return (
      <div className="w-full min-h-screen bg-[#fffaf0] text-[#0a0a0a] flex flex-col items-center justify-center p-6 text-center">
        <div className="w-full max-w-md bg-[#faf5e8] border border-[#0a0a0a] rounded-[24px] p-8 flex flex-col items-center">
          <div className="w-16 h-16 rounded-[18px] bg-[#fee2e2] text-[#991b1b] flex items-center justify-center text-2xl font-medium mb-4">
            404
          </div>
          <h1 className="text-2xl font-display font-medium text-[#0a0a0a] mb-2">
            {lang === "en" ? "Invoice Not Found" : "चालान नहीं मिला"}
          </h1>
          <p className="text-sm text-[#3a3a3a] mb-6">
            {lang === "en"
              ? "The requested payment link is invalid or has been deleted."
              : "अनुरोधित भुगतान लिंक अमान्य है या हटा दिया गया है।"}
          </p>
          <Link href="/" className="clay-btn-primary">
            {lang === "en" ? "Return home" : "होम पेज पर लौटें"}
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="w-full min-h-screen bg-[#fffaf0] text-[#0a0a0a] relative flex flex-col box-border">
      <div
        className="w-full max-w-[520px] mx-auto flex-1 flex flex-col gap-4 px-5 pt-7"
        style={{ paddingBottom: isTerminalOrDraft ? 36 : 180 }}
      >
        {/* Header Row */}
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => {
              if (typeof window !== "undefined" && window.history.length > 1) {
                window.history.back();
              } else {
                router.push("/");
              }
            }}
            aria-label="Back"
            className="w-11 h-11 rounded-[14px] bg-[#faf5e8] border border-[#e5e5e5] hover:border-[#0a0a0a] flex items-center justify-center cursor-pointer shrink-0 transition-colors"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#0a0a0a" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M15 5l-7 7 7 7" />
            </svg>
          </button>
          <div className="font-display font-medium text-xl flex-1 text-[#0a0a0a]">
            {lang === "en" ? "Pay invoice" : "चालान का भुगतान करें"}
          </div>
          <div
            data-testid="pay-testnet-notice"
            className="text-xs font-medium px-3 py-1.5 rounded-full bg-[#ffb084] text-[#0a0a0a] border border-[#0a0a0a]/10 whitespace-nowrap"
          >
            {lang === "en" ? "Testnet · no real money" : "टेस्टनेट · वास्तविक धन नहीं"}
          </div>
        </div>

        {/* 3-Step Indicator */}
        {!isTerminalOrDraft && (
          <div className="flex items-center gap-2 text-xs py-1">
            <div
              className="flex items-center gap-1.5"
              style={{
                color: step1Done ? "#173f32" : step1Active ? "#0a0a0a" : "#6a6a6a",
                fontWeight: step1Active ? 600 : 500,
              }}
            >
              <span
                className="w-6 h-6 rounded-full inline-flex items-center justify-center text-xs"
                style={{
                  background: step1Done ? "#a4d4c5" : step1Active ? "#0a0a0a" : "transparent",
                  color: step1Active ? "#fffaf0" : "#0a0a0a",
                  border: !step1Done && !step1Active ? "1px solid #9a9a9a" : "none",
                }}
              >
                {step1Done ? "✓" : "1"}
              </span>
              {lang === "en" ? "Connect" : "कनेक्ट"}
            </div>

            <div className="flex-1 h-[1.5px]" style={{ background: step1Done ? "#173f32" : "#e5e5e5" }} />

            <div
              className="flex items-center gap-1.5"
              style={{
                color: step2Done ? "#173f32" : step2Active ? "#0a0a0a" : "#6a6a6a",
                fontWeight: step2Active ? 600 : 500,
              }}
            >
              <span
                className="w-6 h-6 rounded-full inline-flex items-center justify-center text-xs"
                style={{
                  background: step2Done ? "#a4d4c5" : step2Active ? "#0a0a0a" : "transparent",
                  color: step2Active ? "#fffaf0" : "#0a0a0a",
                  border: !step2Done && !step2Active ? "1px solid #9a9a9a" : "none",
                }}
              >
                {step2Done ? "✓" : "2"}
              </span>
              {lang === "en" ? "Approve" : "स्वीकृति"}
            </div>

            <div className="flex-1 h-[1.5px]" style={{ background: step2Done ? "#173f32" : "#e5e5e5" }} />

            <div
              className="flex items-center gap-1.5"
              style={{
                color: step3Done ? "#173f32" : step3Active ? "#0a0a0a" : "#6a6a6a",
                fontWeight: step3Active ? 600 : 500,
              }}
            >
              <span
                className="w-6 h-6 rounded-full inline-flex items-center justify-center text-xs"
                style={{
                  background: step3Done ? "#a4d4c5" : step3Active ? "#0a0a0a" : "transparent",
                  color: step3Active ? "#fffaf0" : "#0a0a0a",
                  border: !step3Done && !step3Active ? "1px solid #9a9a9a" : "none",
                }}
              >
                {step3Done ? "✓" : "3"}
              </span>
              {lang === "en" ? "Pay" : "भुगतान"}
            </div>
          </div>
        )}

        {/* State Banners */}
        {isPaid ? (
          <div
            data-testid="payment-confirmed-notice"
            className="p-6 rounded-[22px] bg-[#1a3a3a] text-[#fffaf0] text-center flex flex-col items-center gap-2.5"
          >
            <div className="w-11 h-11 rounded-full bg-[#a4d4c5] text-[#0a0a0a] flex items-center justify-center font-bold">
              ✓
            </div>
            <div className="font-display font-medium text-lg text-white">
              {lang === "en" ? "This invoice has been paid" : "इस चालान का भुगतान हो चुका है"}
            </div>
            <p className="text-xs text-[#f0f0f0] m-0">
              {lang === "en"
                ? "Payment has been confirmed on Avalanche Fuji."
                : "Avalanche Fuji पर भुगतान की पुष्टि हो चुकी है।"}
            </p>
            {overpaidUsdc > 0n && (
              <div
                data-testid="pay-overpaid-banner"
                className="px-3 py-1 rounded-full bg-[#ffb084] text-[#0a0a0a] text-xs font-semibold"
              >
                {payStrings.overpaidBy.replace("{amount}", formatUsdc(overpaidUsdc))}
              </div>
            )}
            {txHash ? (
              <a
                href={`${invoice.network.explorerUrl}/tx/${txHash}`}
                target="_blank"
                rel="noreferrer"
                className="text-xs font-medium text-[#a4d4c5] underline mt-1"
              >
                {lang === "en" ? "View Transaction on Snowtrace ↗" : "Snowtrace पर लेनदेन देखें ↗"}
              </a>
            ) : isConfiguredAddress(invoice.network?.routerAddress) ? (
              <a
                href={`${invoice.network.explorerUrl}/address/${invoice.network.routerAddress}`}
                target="_blank"
                rel="noreferrer"
                className="text-xs font-medium text-[#a4d4c5] underline mt-1"
              >
                {lang === "en" ? "View PaymentRouter on Snowtrace ↗" : "Snowtrace पर PaymentRouter देखें ↗"}
              </a>
            ) : null}
            {canDownloadReceipt && renderReceiptDownloadButton("dark")}
          </div>
        ) : isCancelledOrExpired ? (
          <div className="p-6 rounded-[22px] bg-[#fee2e2] border border-[#fecaca] text-[#991b1b] text-center flex flex-col items-center gap-2">
            <div className="w-11 h-11 rounded-full bg-[#991b1b] text-white flex items-center justify-center text-lg font-bold">
              ✕
            </div>
            <div className="font-display font-medium text-lg">
              {isCancelled
                ? (lang === "en" ? "This invoice has been cancelled" : "यह चालान रद्द कर दिया गया है")
                : (lang === "en" ? "This invoice has expired" : "यह चालान समाप्त हो चुका है")}
            </div>
            <p className="text-xs m-0">
              {lang === "en"
                ? "This invoice is no longer active and cannot accept new payments."
                : "यह चालान अब सक्रिय नहीं है और नया भुगतान स्वीकार नहीं कर सकता।"}
            </p>
            {!isCancelled && canDownloadReceipt && renderReceiptDownloadButton("light")}
          </div>
        ) : isDraft ? (
          <div
            data-testid="draft-blocked-notice"
            className="p-5 rounded-[22px] bg-[#ffb084] border border-[#0a0a0a]/15 text-[#0a0a0a] text-center flex flex-col items-center gap-2"
          >
            <div className="w-10 h-10 rounded-full bg-[#0a0a0a] text-[#fffaf0] flex items-center justify-center text-base font-bold">
              !
            </div>
            <div className="font-display font-medium text-base">
              {lang === "en" ? "Invoice Not Yet Issued" : "चालान अभी जारी नहीं किया गया है"}
            </div>
            <p className="text-xs m-0 text-[#1a1a1a]">
              {lang === "en"
                ? "This invoice is in draft status and has not yet been issued by the merchant. Payments cannot be accepted until issued."
                : "यह चालान अभी ड्राफ्ट स्थिति में है और जारी नहीं किया गया है। जारी होने तक भुगतान स्वीकार नहीं किया जा सकता।"}
            </p>
          </div>
        ) : effectivePaymentStep === "waiting_confirmation" ? (
          <div
            data-testid="payment-waiting-notice"
            className="p-5 rounded-[20px] bg-[#f5f0e0] border border-[#0a0a0a] text-[#0a0a0a] text-center flex flex-col items-center gap-2"
          >
            {isPollTimedOut ? (
              <div className="w-8 h-8 rounded-full bg-[#ffb084] text-[#0a0a0a] flex items-center justify-center text-sm font-bold">
                !
              </div>
            ) : (
              <div className="animate-spin w-7 h-7 border-[3px] border-[#0a0a0a] border-t-transparent rounded-full" />
            )}
            <div className="font-medium text-sm">
              {isPollTimedOut
                ? payStrings.stillConfirmingTimeout
                : lang === "en"
                  ? "Submitted, waiting for confirmations..."
                  : "प्रस्तुत किया गया, पुष्टि की प्रतीक्षा की जा रही है..."}
            </div>
            <div data-testid="report-status-message" className="text-xs text-[#3a3a3a]">
              {reportStatusMessage || (lang === "en" ? "Waiting for blockchain confirmations. This can take a minute." : "ब्लॉकचेन पुष्टि की प्रतीक्षा की जा रही है। इसमें एक मिनट लग सकता है।")}
            </div>
            {(txHash || pendingTxHash) && (
              <a
                href={`${invoice.network.explorerUrl}/tx/${txHash || pendingTxHash}`}
                target="_blank"
                rel="noreferrer"
                className="text-xs font-medium text-[#0a0a0a] underline"
              >
                {lang === "en" ? "View Transaction on Snowtrace ↗" : "Snowtrace पर लेनदेन देखें ↗"}
              </a>
            )}
            <button
              type="button"
              onClick={handleCheckAgain}
              data-testid="check-again-btn"
              className="px-4 py-2 rounded-full bg-[#0a0a0a] text-[#fffaf0] text-xs font-medium cursor-pointer hover:bg-[#1f1f1f] transition-colors"
            >
              {payStrings.checkAgainBtn}
            </button>
            {(txHash || pendingTxHash) && (
              <button
                type="button"
                disabled={isCheckingPendingTx}
                onClick={handleManualClearPending}
                className="text-xs font-medium text-[#b64d31] underline bg-transparent border-0 cursor-pointer min-h-[44px] disabled:opacity-50"
                data-testid="clear-pending-tx-btn"
              >
                {lang === "en"
                  ? "Stuck? Clear pending status to retry"
                  : "अटका हुआ है? पुनः प्रयास करने के लिए लंबित स्थिति हटाएं"}
              </button>
            )}
          </div>
        ) : partialConfirmationNotice ? (
          <div
            data-testid="partial-payment-received-notice"
            className="p-5 rounded-[22px] bg-[#a4d4c5]/35 border border-[#173f32] text-[#0a0a0a] text-center flex flex-col items-center gap-2"
          >
            <div className="w-9 h-9 rounded-full bg-[#173f32] text-[#fffaf0] flex items-center justify-center text-sm font-bold">
              ✓
            </div>
            <div className="font-medium text-sm text-[#173f32]">
              {payStrings.paymentReceivedRemaining.replace(
                "{amount}",
                formatUsdc(partialConfirmationNotice.remainingUsdc)
              )}
            </div>
            <a
              href={`${invoice.network.explorerUrl}/tx/${partialConfirmationNotice.txHash}`}
              target="_blank"
              rel="noreferrer"
              className="text-xs font-medium text-[#173f32] underline"
            >
              {lang === "en" ? "View Transaction on Snowtrace ↗" : "Snowtrace पर लेनदेन देखें ↗"}
            </a>
            {canDownloadReceipt && renderReceiptDownloadButton("light")}
          </div>
        ) : canDownloadReceipt ? (
          <div
            data-testid="partial-receipt-notice"
            className="p-5 rounded-[22px] bg-[#faf5e8] border border-[#0a0a0a] text-center flex flex-col items-center gap-2.5"
          >
            <p className="text-xs text-[#3a3a3a] m-0">
              {payStrings.partialPaymentConfirmed}
            </p>
            {renderReceiptDownloadButton("light")}
          </div>
        ) : null}

        {errorMessage && (
          <div className="p-3.5 rounded-[14px] bg-[#fee2e2] border border-[#fecaca] text-[#991b1b] text-xs">
            {errorMessage}
          </div>
        )}

        {/* Payment Card */}
        <div className="p-6 rounded-[24px] bg-[#faf5e8] border border-[#0a0a0a] flex flex-col gap-3.5">
          <div className="flex justify-between items-center">
            <div className="nyc-kicker">
              {lang === "en" ? "Payment to" : "भुगतान प्राप्तकर्ता"}
            </div>
            <div
              data-testid="pay-status-badge"
              className="text-xs font-medium px-3 py-1 rounded-[9px]"
              style={statusChipStyle}
            >
              {formatInvoiceStatusLabel(invoice.status, payStrings.statusLabels)}
            </div>
          </div>
          <div className="text-lg font-mono font-medium text-[#0a0a0a]">
            {formatAddress(invoice.merchant.walletAddress)}
          </div>
          <div className="h-[1px] bg-[#e5e5e5]" />
          {invoice.items && invoice.items.length > 0 ? (
            <div className="flex flex-col gap-2">
              {invoice.items.map((it, idx) => (
                <div key={idx} className="flex justify-between items-center text-sm">
                  <span className="text-[#3a3a3a]">
                    {it.description}{it.quantity > 1 ? ` × ${it.quantity}` : ""}
                  </span>
                  <span className="font-mono font-medium text-[#0a0a0a]">
                    {formatUsdc(BigInt(it.unitAmountUsdc) * BigInt(it.quantity))} USDC
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div className="flex justify-between items-center text-sm">
              <span className="text-[#3a3a3a]">{invoice.title}</span>
              <span className="font-mono font-medium text-[#0a0a0a]">
                {formatUsdc(invoice.amountUsdc)} USDC
              </span>
            </div>
          )}

          {showTotalPaidCard ? (
            <div className="pt-3 border-t border-[#e5e5e5] flex flex-col gap-2">
              {overpaidUsdc > 0n && (
                <div className="flex items-center justify-between text-xs">
                  <span className="text-[#6a6a6a]">{payStrings.invoiceTotal}</span>
                  <span className="font-mono text-[#0a0a0a]">{formatUsdc(invoice.amountUsdc)} USDC</span>
                </div>
              )}
              <div className="flex items-baseline justify-between">
                <span className="text-sm text-[#3a3a3a]">
                  {payStrings.totalPaidLabel}
                </span>
                <span>
                  <span className="text-4xl font-light font-mono tabular-nums tracking-[-0.04em] text-[#0a0a0a]">
                    {formatUsdc(paidAmountUsdc)}
                  </span>{" "}
                  <span className="text-sm font-medium text-[#b64d31]">USDC</span>
                </span>
              </div>
              {overpaidUsdc > 0n && (
                <div
                  data-testid="pay-card-overpaid"
                  className="text-xs font-semibold text-[#b64d31] text-right"
                >
                  {payStrings.overpaidBy.replace("{amount}", formatUsdc(overpaidUsdc))}
                </div>
              )}
            </div>
          ) : showPartialBreakdown ? (
            <div
              className="pt-3 border-t border-[#e5e5e5] flex flex-col gap-2"
              data-testid="payment-breakdown"
            >
              <div className="flex items-center justify-between text-sm">
                <span className="text-[#6a6a6a]">{payStrings.invoiceTotal}</span>
                <span className="font-mono text-[#0a0a0a]">{formatUsdc(invoice.amountUsdc)} USDC</span>
              </div>
              <div className="flex items-center justify-between text-sm">
                <span className="text-[#6a6a6a]">{payStrings.paidSoFar}</span>
                <span className="font-mono text-[#173f32]">{formatUsdc(paidAmountUsdc)} USDC</span>
              </div>
              {pendingPaidUsdc > 0n && (
                <div className="flex items-center justify-between text-sm" data-testid="pay-pending-amount">
                  <span className="text-[#b64d31]">{payStrings.pendingConfirmationLabel}</span>
                  <span className="font-mono font-medium text-[#b64d31]">
                    {formatUsdc(pendingPaidUsdc)} USDC
                  </span>
                </div>
              )}
              <div className="flex items-baseline justify-between pt-2 border-t border-[#e5e5e5]/70">
                <span className="text-sm font-bold text-[#0a0a0a]">{payStrings.remaining}</span>
                <span>
                  <span className="text-3xl sm:text-4xl font-bold font-mono tabular-nums tracking-[-0.04em] text-[#0a0a0a]">
                    {formatUsdc(remainingUsdc)}
                  </span>{" "}
                  <span className="text-sm font-bold text-[#b64d31]">USDC</span>
                </span>
              </div>
            </div>
          ) : (
            <div className="flex items-baseline justify-between pt-3 border-t border-[#e5e5e5]">
              <span className="text-sm text-[#3a3a3a]">
                {lang === "en" ? "Total due" : "कुल देय राशि"}
              </span>
              <span>
                <span className="text-4xl font-light font-mono tabular-nums tracking-[-0.04em] text-[#0a0a0a]">
                  {formatUsdc(effectivePayableRemaining)}
                </span>{" "}
                <span className="text-sm font-medium text-[#b64d31]">USDC</span>
              </span>
            </div>
          )}

          {!isTerminalOrDraft && (
            <div className="pt-3.5 border-t border-[#e5e5e5] flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="pay-amount-input" className="text-xs font-medium text-[#3a3a3a]">
                  {payStrings.payAmountLabel}
                </label>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="quick-full-btn"
                    disabled={isAmountLocked}
                    onClick={() => {
                      hasCustomAmountRef.current = false;
                      setErrorMessage(null);
                      setPayAmountInput(formatMicroUsdcForInput(effectivePayableRemaining));
                    }}
                    className="px-2.5 py-1 rounded-full text-[11px] font-medium border border-[#0a0a0a]/20 bg-[#fffaf0] hover:bg-[#f0ead6] text-[#0a0a0a] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                  >
                    {payStrings.fullRemaining}
                  </button>
                  <button
                    type="button"
                    data-testid="quick-half-btn"
                    disabled={isAmountLocked}
                    onClick={() => {
                      hasCustomAmountRef.current = true;
                      setErrorMessage(null);
                      const halfMicro = computeHalfRemainingMicro(effectivePayableRemaining);
                      setPayAmountInput(formatMicroUsdcForInput(halfMicro));
                    }}
                    className="px-2.5 py-1 rounded-full text-[11px] font-medium border border-[#0a0a0a]/20 bg-[#fffaf0] hover:bg-[#f0ead6] text-[#0a0a0a] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                  >
                    {payStrings.halfPercent}
                  </button>
                </div>
              </div>
              <div className="relative flex items-center">
                <input
                  id="pay-amount-input"
                  data-testid="pay-amount-input"
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  disabled={isAmountLocked}
                  value={payAmountInput}
                  onChange={(e) => {
                    hasCustomAmountRef.current = true;
                    setErrorMessage(null);
                    setPayAmountInput(e.target.value);
                  }}
                  aria-invalid={!amountValidation.valid}
                  className="w-full px-3.5 py-2.5 pr-16 rounded-[12px] bg-[#fffaf0] border border-[#0a0a0a]/25 focus:border-[#0a0a0a] focus:outline-none font-mono text-base font-medium text-[#0a0a0a] disabled:opacity-55 disabled:cursor-not-allowed"
                />
                <span className="absolute right-3.5 text-xs font-medium text-[#b64d31] pointer-events-none">
                  USDC
                </span>
              </div>
              {amountErrorText && (
                <p
                  role="alert"
                  data-testid="pay-amount-error"
                  className="text-xs text-[#991b1b] m-0"
                >
                  {amountErrorText}
                </p>
              )}
            </div>
          )}
        </div>

        {/* Mint Approval Box */}
        {!isTerminalOrDraft && (
          <div className="flex gap-3 items-start p-4 rounded-[18px] bg-[#a4d4c5]/45 border border-[#173f32]/20">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#173f32" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0 mt-0.5">
              <path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" />
              <path d="M9 12l2 2 4-4" />
            </svg>
            <div className="text-xs leading-relaxed text-[#173f32]" data-testid="exact-approval-notice">
              {selectedMicro !== null && selectedMicro > 0n ? (
                lang === "en" ? (
                  <>You approve exactly <b>{formatUsdc(selectedMicro)} USDC</b>, never unlimited. Funds go straight to the merchant.</>
                ) : (
                  <>आप केवल सटीक <b>{formatUsdc(selectedMicro)} USDC</b> स्वीकृत करते हैं, कभी असीमित नहीं। धन सीधे व्यापारी को जाता है।</>
                )
              ) : lang === "en" ? (
                <>You approve only the exact USDC amount entered above, never unlimited. Funds go straight to the merchant.</>
              ) : (
                <>आप ऊपर दर्ज सटीक USDC राशि ही स्वीकृत करते हैं, कभी असीमित नहीं। धन सीधे व्यापारी को जाता है।</>
              )}
            </div>
          </div>
        )}

        {/* Protocol Verification Note */}
        <div className="text-xs leading-relaxed text-[#6a6a6a] px-1">
          {isConfiguredAddress(invoice.network?.routerAddress) ? (
            lang === "en"
              ? `Routed by PaymentRouter ${formatAddress(invoice.network.routerAddress)}. Source code published on Snowtrace (similar-match verification). It never holds funds. Protocol fee: 0%. Not audited.`
              : `PaymentRouter ${formatAddress(invoice.network.routerAddress)} द्वारा रूट किया गया। Snowtrace पर स्रोत कोड प्रकाशित (समान-मिलान सत्यापन)। यह कभी फंड नहीं रखता। प्रोटोकॉल शुल्क: 0%। ऑडिट नहीं किया गया।`
          ) : (
            lang === "en"
              ? "Contract address not configured in this environment."
              : "इस परिवेश में अनुबंध पता कॉन्फ़िगर नहीं है।"
          )}
        </div>

        {/* Bottom Legal & Language Links */}
        <div className="py-4 text-center text-xs text-[#6a6a6a] flex items-center justify-center gap-2.5">
          <Link href="/legal/privacy" className="hover:text-[#0a0a0a] hover:underline">Privacy</Link>
          <span>·</span>
          <Link href="/legal/terms" className="hover:text-[#0a0a0a] hover:underline">Terms</Link>
          <span>·</span>
          <Link href="/security" className="hover:text-[#0a0a0a] hover:underline">Security</Link>
          <span>·</span>
          <Link href="/about/how-it-works" className="hover:text-[#0a0a0a] hover:underline">Docs</Link>
          <span>·</span>
          <button
            type="button"
            onClick={() => setLang(l => (l === "en" ? "hi" : "en"))}
            className="text-[#0a0a0a] font-medium underline bg-transparent border-0 cursor-pointer p-0 text-xs"
            aria-label="Toggle language"
          >
            {lang === "en" ? "हिन्दी" : "English"}
          </button>
        </div>
      </div>

      {/* Sticky Bottom Black Payment Button */}
      {!isTerminalOrDraft && (
        <div
          data-testid="sticky-pay-footer"
          className="fixed left-0 right-0 bottom-0 z-40 w-full bg-[#fffaf0]/95 backdrop-blur-sm border-t border-[#e5e5e5] pt-3 pb-[max(1.25rem,env(safe-area-inset-bottom))]"
        >
          <div className="w-full max-w-[520px] mx-auto px-5 flex flex-col gap-2">
            <div>
            {!isConnected ? (
              <ConnectButton.Custom>
                {({ openConnectModal }) => (
                  <button
                    type="button"
                    onClick={openConnectModal}
                    className="w-full min-h-[56px] flex items-center justify-center rounded-full bg-[#0a0a0a] hover:bg-[#1f1f1f] text-[#fffaf0] font-medium text-base shadow-[0_14px_28px_rgba(10,10,10,0.3)] cursor-pointer transition-all"
                  >
                    {lang === "en" ? "Connect wallet to pay" : "भुगतान के लिए वॉलेट कनेक्ट करें"}
                  </button>
                )}
              </ConnectButton.Custom>
            ) : isWrongChain ? (
              <button
                type="button"
                onClick={() => switchChain({ chainId: avalancheFuji.id })}
                className="w-full min-h-[56px] flex items-center justify-center rounded-full bg-[#0a0a0a] hover:bg-[#1f1f1f] text-[#fffaf0] font-medium text-base shadow-[0_14px_28px_rgba(10,10,10,0.3)] cursor-pointer transition-all"
              >
                {lang === "en" ? "Switch to Avalanche Fuji" : "Avalanche Fuji पर स्विच करें"}
              </button>
            ) : (
              <button
                type="button"
                data-testid="pay-submit-btn"
                onClick={handlePay}
                disabled={
                  isAmountLocked ||
                  !isConfiguredAddress(invoice?.network?.routerAddress) ||
                  !amountValidation.valid
                }
                className="w-full min-h-[56px] flex items-center justify-center rounded-full bg-[#0a0a0a] hover:bg-[#1f1f1f] text-[#fffaf0] font-medium text-base shadow-[0_14px_28px_rgba(10,10,10,0.3)] cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed transition-all"
              >
                {effectivePaymentStep === "approving"
                  ? (lang === "en" ? "Approving USDC..." : "स्वीकृत किया जा रहा है...")
                  : effectivePaymentStep === "paying"
                  ? (lang === "en" ? "Paying on-chain..." : "भुगतान किया जा रहा है...")
                  : effectivePaymentStep === "waiting_confirmation" || hasPendingLock
                  ? payStrings.pendingConfirmationLabel
                  : isAlreadyPaid || (effectivePaymentStep as string) === "confirmed"
                  ? (lang === "en" ? "Payment completed" : "भुगतान संपन्न")
                  : hasInsufficientBalance && amountValidation.reason === "exceeds_balance"
                  ? (lang === "en" ? "Insufficient USDC balance" : "अपर्याप्त USDC शेष")
                  : isDraft
                  ? (lang === "en" ? "Invoice not yet issued" : "चालान अभी जारी नहीं हुआ")
                  : isCancelledOrExpired
                  ? (lang === "en" ? "Invoice inactive" : "चालान निष्क्रिय")
                  : selectedMicro === null || !amountValidation.valid
                  ? (lang === "en" ? "Enter valid USDC amount" : "मान्य USDC राशि दर्ज करें")
                  : currentAllowance >= selectedMicro
                  ? (lang === "en"
                      ? `Pay ${formatUsdc(selectedMicro)} USDC`
                      : `${formatUsdc(selectedMicro)} USDC का भुगतान करें`)
                  : (lang === "en"
                      ? `Approve and pay ${formatUsdc(selectedMicro)} USDC`
                      : `${formatUsdc(selectedMicro)} USDC स्वीकृत कर भुगतान करें`)}
              </button>
            )}
            {!isConfiguredAddress(invoice?.network?.routerAddress) && (
              <div className="text-center text-xs text-[#991b1b] font-medium mt-1.5">
                {lang === "en"
                  ? "Contract address not configured in this environment. Payment is disabled."
                  : "इस परिवेश में अनुबंध पता कॉन्फ़िगर नहीं है। भुगतान अक्षम है।"}
              </div>
            )}
          </div>
            <div className="text-center text-xs text-[#6a6a6a]">
              Avalanche Fuji · chain 43113
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
