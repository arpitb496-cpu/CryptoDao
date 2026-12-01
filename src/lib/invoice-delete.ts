import { InvoiceStatus } from "@prisma/client";
import { evaluateInvoiceStatus } from "@/lib/invoice-utils";

export type DeleteWarning = "none" | "has_payment";

export interface InvoiceDeletePolicyInput {
  status: InvoiceStatus | string;
  dueDate?: Date | string;
  paymentEventCount: number;
  isTestnet: boolean;
}

export interface InvoiceDeletePolicyResult {
  canDelete: boolean;
  deleteWarning: DeleteWarning;
  reason?: string;
}

/**
 * Shared server-side invoice deletion policy used by both GET /api/invoices
 * and DELETE /api/invoices/[id].
 */
export function evaluateInvoiceDeletePolicy({
  status,
  dueDate,
  paymentEventCount,
  isTestnet,
}: InvoiceDeletePolicyInput): InvoiceDeletePolicyResult {
  const effectiveStatus = dueDate
    ? evaluateInvoiceStatus(status as InvoiceStatus, dueDate)
    : (status as InvoiceStatus);

  const hasPayment =
    paymentEventCount > 0 ||
    effectiveStatus === InvoiceStatus.PAID ||
    effectiveStatus === InvoiceStatus.PARTIALLY_PAID;

  const deleteWarning: DeleteWarning = hasPayment ? "has_payment" : "none";

  const isUnpaidTerminalOrDraft =
    (effectiveStatus === InvoiceStatus.DRAFT ||
      effectiveStatus === InvoiceStatus.CANCELLED ||
      effectiveStatus === InvoiceStatus.EXPIRED) &&
    paymentEventCount === 0;

  if (isUnpaidTerminalOrDraft) {
    return { canDelete: true, deleteWarning: "none" };
  }

  if (isTestnet) {
    return { canDelete: true, deleteWarning };
  }

  if (effectiveStatus === InvoiceStatus.SENT && !hasPayment) {
    return {
      canDelete: false,
      deleteWarning: "none",
      reason: "Cannot delete a sent invoice on mainnet. Cancel it first.",
    };
  }

  return {
    canDelete: false,
    deleteWarning,
    reason: "Cannot delete an invoice that has recorded payments on mainnet.",
  };
}
