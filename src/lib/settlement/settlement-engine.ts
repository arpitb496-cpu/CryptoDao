import { prisma } from "@/lib/db";
import { InvoiceStatus, type PrismaClient, type Prisma } from "@prisma/client";
import { getServerPublicClient } from "@/lib/blockchain/client";
import type { PublicClient } from "viem";

import { DEFAULT_CONFIRMATIONS, getRequiredConfirmations } from "@/config/settlement";
export { DEFAULT_CONFIRMATIONS, getRequiredConfirmations };

export const DUST_MICRO_USDC = 10_000n; // 0.01 USDC = 10,000 micro-units

export interface SettlementResult {
  invoiceId: string;
  previousStatus: InvoiceStatus;
  newStatus: InvoiceStatus;
  paidAmountUsdc: bigint;
  totalEventsCount: number;
  validEventsCount: number;
  invalidatedReorgCount: number;
  isOverpaid: boolean;
  isLate: boolean;
  hasDust: boolean;
  warnings: string[];
  requiredConfirmations: number;
  latestBlockNumber: bigint;
  eventConfirmations: Record<string, number>;
  validTxHashes: string[];
}

async function createAuditLogOnce(
  tx: Prisma.TransactionClient,
  params: {
    merchantId: string;
    invoiceId: string;
    action: string;
    details: Record<string, unknown>;
  }
): Promise<void> {
  const existing =
    typeof tx.auditLog.findFirst === "function"
      ? await tx.auditLog.findFirst({
          where: {
            invoiceId: params.invoiceId,
            action: params.action,
          },
          select: { id: true },
        })
      : null;

  if (existing) {
    return;
  }

  await tx.auditLog.create({
    data: {
      merchantId: params.merchantId,
      invoiceId: params.invoiceId,
      action: params.action,
      details: JSON.stringify(params.details),
    },
  });
}

function getHighestNonInvalidatedBlockNumber(
  events: ReadonlyArray<{ blockNumber: bigint; invalidatedAt?: Date | null }>
): bigint | null {
  let highest: bigint | null = null;
  for (const ev of events) {
    if (!ev.invalidatedAt && (highest === null || ev.blockNumber > highest)) {
      highest = ev.blockNumber;
    }
  }
  return highest;
}

function selectCountedEventsForEffectiveAmount<
  T extends { amountUsdc: bigint; invalidatedAt?: Date | null },
>(events: readonly T[], targetPaidUsdc: bigint): T[] {
  const counted: T[] = [];
  let running = 0n;
  for (const ev of events) {
    if (!ev.invalidatedAt && running + ev.amountUsdc <= targetPaidUsdc) {
      counted.push(ev);
      running += ev.amountUsdc;
    }
  }
  return counted;
}

export async function recomputeInvoiceSettlement(
  invoiceId: string,
  options?: {
    publicClient?: PublicClient;
    confirmations?: number;
    prismaClient?: PrismaClient | Prisma.TransactionClient;
  }
): Promise<SettlementResult> {
  const db = options?.prismaClient || prisma;
  const confirmations = BigInt(
    options?.confirmations ?? getRequiredConfirmations()
  );

  // 1. Fetch current payment event block numbers OUTSIDE any transaction to determine RPC requirements
  const preCheck = await db.invoice.findUnique({
    where: { id: invoiceId },
    select: {
      paymentEvents: {
        select: { blockNumber: true, invalidatedAt: true },
      },
    },
  });

  if (!preCheck) {
    throw new Error(`Invoice ${invoiceId} not found for settlement`);
  }

  const client = options?.publicClient || getServerPublicClient();

  // 2. Pre-fetch chain data strictly BEFORE opening the database transaction
  // (Prevents holding database locks during slow RPC calls or network latency)
  let latestBlockNumber: bigint;
  try {
    latestBlockNumber = await client.getBlockNumber();
  } catch (err) {
    throw new Error(`RPC block check failed during settlement: ${err instanceof Error ? err.message : String(err)}`);
  }

  const highestPreCheckBlock = getHighestNonInvalidatedBlockNumber(preCheck.paymentEvents);
  const canonicalBlockHashes = new Map<bigint, string>();

  // Skip canonical block lookups if the RPC tip is already behind known non-invalidated events
  if (highestPreCheckBlock === null || latestBlockNumber >= highestPreCheckBlock) {
    const uniqueBlockNumbers = Array.from(
      new Set(
        preCheck.paymentEvents
          .filter((e) => e.blockNumber <= latestBlockNumber)
          .map((e) => e.blockNumber)
      )
    );

    for (const blockNumber of uniqueBlockNumbers) {
      try {
        const canonicalBlock = await client.getBlock({ blockNumber });
        canonicalBlockHashes.set(blockNumber, canonicalBlock.hash.toLowerCase());
      } catch (err) {
        throw new Error(`RPC block lookup failed for block ${blockNumber}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // 3. Execute database mutation inside transaction with PostgreSQL row-level lock (FOR UPDATE)
  const executeSettlement = async (tx: Prisma.TransactionClient): Promise<SettlementResult> => {
    // Acquire exclusive row lock on Invoice to prevent race conditions with reports & cron
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`;

    const invoice = await tx.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        paymentEvents: {
          orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }],
        },
        merchant: true,
      },
    });

    if (!invoice) {
      throw new Error(`Invoice ${invoiceId} not found for settlement`);
    }

    const eventConfirmations: Record<string, number> = {};
    for (const event of invoice.paymentEvents) {
      const confirmationsCount =
        latestBlockNumber >= event.blockNumber
          ? latestBlockNumber - event.blockNumber + 1n
          : 0n;
      const normalizedHash = event.txHash.toLowerCase();
      const confCountNum = Number(confirmationsCount);
      if (
        eventConfirmations[normalizedHash] === undefined ||
        confCountNum < eventConfirmations[normalizedHash]
      ) {
        eventConfirmations[normalizedHash] = confCountNum;
      }
    }

    // Stale RPC tip guard: if RPC tip is behind the highest stored non-invalidated event block,
    // never lower paidAmountUsdc or mutate status.
    const highestStoredBlock = getHighestNonInvalidatedBlockNumber(invoice.paymentEvents);
    if (highestStoredBlock !== null && latestBlockNumber < highestStoredBlock) {
      return {
        invoiceId: invoice.id,
        previousStatus: invoice.status,
        newStatus: invoice.status,
        paidAmountUsdc: invoice.paidAmountUsdc,
        totalEventsCount: invoice.paymentEvents.length,
        validEventsCount: 0,
        invalidatedReorgCount: 0,
        isOverpaid: invoice.paidAmountUsdc > invoice.amountUsdc,
        isLate: false,
        hasDust: false,
        warnings: ["STALE_RPC_TIP"],
        requiredConfirmations: Number(confirmations),
        latestBlockNumber,
        eventConfirmations,
        validTxHashes: [],
      };
    }

    const warnings: string[] = [];
    let invalidatedReorgCount = 0;
    const validEvents: typeof invoice.paymentEvents = [];

    // 4. Validate confirmations and canonical block hashes from pre-fetched chain data
    for (const event of invoice.paymentEvents) {
      const confirmationsCount =
        latestBlockNumber >= event.blockNumber
          ? latestBlockNumber - event.blockNumber + 1n
          : 0n;

      if (confirmationsCount < confirmations) {
        // Event has not reached required N confirmations yet: skip from settlement sum for now
        continue;
      }

      const canonicalHash = canonicalBlockHashes.get(event.blockNumber);
      const isCanonical = canonicalHash && canonicalHash === event.blockHash.toLowerCase();

      if (!isCanonical) {
        // Block hash mismatch => Reorg / orphaned chain! Soft-invalidate if not already invalidated
        if (!event.invalidatedAt) {
          await tx.paymentEvent.update({
            where: { id: event.id },
            data: {
              invalidatedAt: new Date(),
              invalidReason: `Canonical block hash mismatch: stored ${event.blockHash}, canonical ${canonicalHash || "unknown"}`,
            },
          });
          await tx.auditLog.create({
            data: {
              merchantId: invoice.merchantId,
              invoiceId: invoice.id,
              action: "REORG_EVENT_INVALIDATED",
              details: JSON.stringify({
                txHash: event.txHash,
                logIndex: event.logIndex,
                storedBlockHash: event.blockHash,
                canonicalBlockHash: canonicalHash,
                blockNumber: event.blockNumber.toString(),
              }),
            },
          });
        }
        invalidatedReorgCount++;
        continue;
      } else if (event.invalidatedAt) {
        // Event was previously invalidated, but is now canonical again! Re-validate it
        await tx.paymentEvent.update({
          where: { id: event.id },
          data: {
            invalidatedAt: null,
            invalidReason: null,
          },
        });
        await tx.auditLog.create({
          data: {
            merchantId: invoice.merchantId,
            invoiceId: invoice.id,
            action: "REORG_EVENT_REVALIDATED",
            details: JSON.stringify({
              txHash: event.txHash,
              logIndex: event.logIndex,
              blockNumber: event.blockNumber.toString(),
            }),
          },
        });
      }

      validEvents.push(event);
    }

    // 5. Financial math & flags (strictly excludes soft-invalidated events)
    let validPaidSum = 0n;
    for (const ev of validEvents) {
      validPaidSum += ev.amountUsdc;
    }

    // When no reorg invalidated an event in this run, paidAmountUsdc must never decrease
    // (protects against a lagging RPC making previously-counted events appear < N confs).
    const effectivePaidSum =
      invalidatedReorgCount === 0 && invoice.paidAmountUsdc > validPaidSum
        ? invoice.paidAmountUsdc
        : validPaidSum;

    const countedEvents =
      effectivePaidSum === validPaidSum
        ? validEvents
        : selectCountedEventsForEffectiveAmount(invoice.paymentEvents, effectivePaidSum);

    let effectiveNonDustPaidSum = 0n;
    let hasDust = false;
    for (const ev of countedEvents) {
      if (ev.amountUsdc < DUST_MICRO_USDC) {
        hasDust = true;
      } else {
        effectiveNonDustPaidSum += ev.amountUsdc;
      }
    }

    const previousStatus = invoice.status;
    let newStatus = invoice.status;
    const isOverpaid = effectivePaidSum > invoice.amountUsdc;
    let isLate = false;

    // Check if any counted payment occurred past due date
    const now = new Date();
    const isPastDue = now > invoice.dueDate;
    if ((countedEvents.length > 0 || effectivePaidSum > 0n) && isPastDue) {
      isLate = true;
    }

    // 6. Status transitions based on settlement rules & effectivePaidSum
    if (invoice.status === InvoiceStatus.CANCELLED) {
      // Payment to cancelled invoice: status remains CANCELLED; flag to merchant
      newStatus = InvoiceStatus.CANCELLED;
      if (countedEvents.length > 0 || effectivePaidSum > 0n) {
        warnings.push("PAYMENT_ON_CANCELLED_INVOICE");
        await createAuditLogOnce(tx, {
          merchantId: invoice.merchantId,
          invoiceId: invoice.id,
          action: "PAYMENT_ON_CANCELLED_INVOICE",
          details: {
            totalReceivedUsdc: effectivePaidSum.toString(),
            eventsCount: countedEvents.length,
          },
        });
      }
    } else {
      if (effectivePaidSum >= invoice.amountUsdc) {
        newStatus = InvoiceStatus.PAID;
      } else if (previousStatus === InvoiceStatus.PAID && invalidatedReorgCount === 0) {
        // Recompute without reorg invalidations must never downgrade PAID
        newStatus = InvoiceStatus.PAID;
      } else if (effectiveNonDustPaidSum >= DUST_MICRO_USDC) {
        // Between dust and amount => PARTIALLY_PAID
        newStatus = InvoiceStatus.PARTIALLY_PAID;
      } else if (
        previousStatus === InvoiceStatus.PARTIALLY_PAID &&
        invalidatedReorgCount === 0
      ) {
        // Recompute without reorg invalidations must never downgrade PARTIALLY_PAID
        newStatus = InvoiceStatus.PARTIALLY_PAID;
      } else if (
        invalidatedReorgCount > 0 &&
        (previousStatus === InvoiceStatus.PAID ||
          previousStatus === InvoiceStatus.PARTIALLY_PAID)
      ) {
        // Real reorg invalidated non-dust events leaving < 0.01 USDC -> downgrade to SENT
        newStatus = InvoiceStatus.SENT;
      } else {
        // Only dust payments (< 10,000 micro-USDC) received: payments < 0.01 USDC NEVER change status on their own
        newStatus = previousStatus;
      }

      // Overpayment flag & idempotent audit log (written once per invoice, not on every poll)
      if (isOverpaid) {
        warnings.push("OVERPAYMENT_RECEIVED");
        await createAuditLogOnce(tx, {
          merchantId: invoice.merchantId,
          invoiceId: invoice.id,
          action: "OVERPAYMENT_RECEIVED",
          details: {
            targetAmountUsdc: invoice.amountUsdc.toString(),
            paidAmountUsdc: effectivePaidSum.toString(),
            overpaidUsdc: (effectivePaidSum - invoice.amountUsdc).toString(),
          },
        });
      }

      // Late payment flag & idempotent audit log
      if (isLate) {
        warnings.push("LATE_PAYMENT_RECEIVED");
        await createAuditLogOnce(tx, {
          merchantId: invoice.merchantId,
          invoiceId: invoice.id,
          action: "LATE_PAYMENT_RECEIVED",
          details: {
            dueDate: invoice.dueDate.toISOString(),
            paidAmountUsdc: effectivePaidSum.toString(),
          },
        });
      }

      // Draft invoice payment flag & idempotent audit log
      if (previousStatus === InvoiceStatus.DRAFT && effectivePaidSum > 0n) {
        warnings.push("PAYMENT_ON_DRAFT_INVOICE");
        await createAuditLogOnce(tx, {
          merchantId: invoice.merchantId,
          invoiceId: invoice.id,
          action: "PAYMENT_ON_DRAFT_INVOICE",
          details: {
            previousStatus: "DRAFT",
            newStatus,
            totalReceivedUsdc: effectivePaidSum.toString(),
            eventsCount: countedEvents.length,
          },
        });
      }
    }

    // 7. Update Invoice record
    await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        paidAmountUsdc: effectivePaidSum,
        status: newStatus,
      },
    });

    const validTxHashes = Array.from(
      new Set(validEvents.map((ev) => ev.txHash.toLowerCase()))
    );

    return {
      invoiceId: invoice.id,
      previousStatus,
      newStatus,
      paidAmountUsdc: effectivePaidSum,
      totalEventsCount: invoice.paymentEvents.length,
      validEventsCount: validEvents.length,
      invalidatedReorgCount,
      isOverpaid,
      isLate,
      hasDust,
      warnings,
      requiredConfirmations: Number(confirmations),
      latestBlockNumber,
      eventConfirmations,
      validTxHashes,
    };
  };

  // If already inside an existing transaction, execute directly
  if (!("$transaction" in db) || typeof db.$transaction !== "function") {
    return await executeSettlement(db as Prisma.TransactionClient);
  }

  // Explicit timeout and maxWait on transaction
  return await (db as PrismaClient).$transaction(executeSettlement, {
    maxWait: 10000,
    timeout: 20000,
  });
}
