import { USDC_UNIT } from "@/config/constants";

/**
 * Converts micro-USDC integer (6 decimals) into a clean decimal string (e.g. 1000000n -> "1.00").
 */
export function formatMicroUsdc(microAmount: bigint | number | string): string {
  const bigVal = BigInt(microAmount);
  const isNegative = bigVal < 0n;
  const absVal = isNegative ? -bigVal : bigVal;

  const whole = absVal / USDC_UNIT;
  const fraction = absVal % USDC_UNIT;

  const fractionStr = fraction.toString().padStart(6, "0").slice(0, 2);
  const formattedWhole = Number(whole).toLocaleString("en-US");

  return `${isNegative ? "-" : ""}${formattedWhole}.${fractionStr}`;
}

/**
 * Direct alias for formatMicroUsdc for clean invocation
 */
export const formatUsdc = formatMicroUsdc;

/**
 * Parses user input float or integer string into micro-USDC bigint.
 */
export function parseUsdcToMicro(input: string | number): bigint {
  const numStr = typeof input === "number" ? input.toString() : input.trim();
  if (!numStr || isNaN(Number(numStr))) {
    return 0n;
  }

  const parts = numStr.split(".");
  const wholePart = BigInt(parts[0] || "0");
  const rawFrac = (parts[1] || "").slice(0, 6);
  const paddedFrac = rawFrac.padEnd(6, "0");
  const fracPart = BigInt(paddedFrac);

  return wholePart * USDC_UNIT + fracPart;
}

export const STRICT_USDC_INPUT_REGEX = /^\d+(\.\d{1,6})?$/;

/**
 * Strictly parses a positive USDC decimal string into micro-USDC bigint (no floats).
 * Accepts only `^\d+(\.\d{1,6})?$`; returns null for empty strings, zero, negatives,
 * scientific notation, or more than 6 decimal places.
 */
export function parseStrictUsdcInput(input: string): bigint | null {
  if (typeof input !== "string") {
    return null;
  }

  const trimmed = input.trim();
  if (!STRICT_USDC_INPUT_REGEX.test(trimmed)) {
    return null;
  }

  const dotIndex = trimmed.indexOf(".");
  const wholeStr = dotIndex === -1 ? trimmed : trimmed.slice(0, dotIndex);
  const fracStr = dotIndex === -1 ? "" : trimmed.slice(dotIndex + 1);
  const paddedFrac = fracStr.padEnd(6, "0");

  const micro = BigInt(wholeStr) * USDC_UNIT + BigInt(paddedFrac);
  if (micro <= 0n) {
    return null;
  }

  return micro;
}

/**
 * Formats micro-USDC bigint as an exact ungrouped ASCII decimal string (2..6 decimals)
 * suitable for pre-filling amount inputs without commas or float loss.
 */
export function formatMicroUsdcForInput(microAmount: bigint): string {
  if (microAmount <= 0n) {
    return "0.00";
  }

  const whole = microAmount / USDC_UNIT;
  const frac = (microAmount % USDC_UNIT).toString().padStart(6, "0");
  let end = frac.length;
  while (end > 2 && frac[end - 1] === "0") {
    end--;
  }

  return `${whole.toString()}.${frac.slice(0, end)}`;
}

/**
 * Formats micro-USDC bigint for UI display with thousands commas and 2..6 decimals
 * using integer bigint division only.
 */
export function formatExactMicroUsdcDisplay(microAmount: bigint | string): string {
  const bigVal = typeof microAmount === "string" ? BigInt(microAmount) : microAmount;
  const isNegative = bigVal < 0n;
  const absVal = isNegative ? -bigVal : bigVal;

  const whole = absVal / USDC_UNIT;
  const frac = (absVal % USDC_UNIT).toString().padStart(6, "0");
  let end = frac.length;
  while (end > 2 && frac[end - 1] === "0") {
    end--;
  }

  const wholeGrouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${isNegative ? "-" : ""}${wholeGrouped}.${frac.slice(0, end)}`;
}
