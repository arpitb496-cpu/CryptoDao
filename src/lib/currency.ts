import { USDC_UNIT } from "@/config/constants";

function decomposeMicroUsdc(microAmount: bigint | number | string) {
  const bigVal = typeof microAmount === "bigint" ? microAmount : BigInt(microAmount);
  const isNegative = bigVal < 0n;
  const absVal = isNegative ? -bigVal : bigVal;

  const whole = absVal / USDC_UNIT;
  const fracPadded = (absVal % USDC_UNIT).toString().padStart(6, "0");

  let end = fracPadded.length;
  while (end > 2 && fracPadded[end - 1] === "0") {
    end--;
  }

  return {
    sign: isNegative ? "-" : "",
    wholeStr: whole.toString(),
    fracStr: fracPadded.slice(0, end),
  };
}

/**
 * Converts micro-USDC integer (6 decimals) into an ungrouped ASCII decimal string
 * without thousands commas (always 2..6 decimals), suitable for CSV exports and inputs.
 */
export function formatMicroUsdcPlain(microAmount: bigint | number | string): string {
  const { sign, wholeStr, fracStr } = decomposeMicroUsdc(microAmount);
  return `${sign}${wholeStr}.${fracStr}`;
}

/**
 * Converts micro-USDC integer (6 decimals) into a display string with thousands
 * separators, always at least 2 decimals and up to 6 decimals with trailing zeros
 * beyond 2 stripped (e.g. 2123450n -> "2.12345", 1000000n -> "1.00", 1n -> "0.000001").
 * Uses pure bigint arithmetic with zero floating-point math.
 */
export function formatMicroUsdc(microAmount: bigint | number | string): string {
  const { sign, wholeStr, fracStr } = decomposeMicroUsdc(microAmount);
  const formattedWhole = wholeStr.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}${formattedWhole}.${fracStr}`;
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

  return formatMicroUsdcPlain(microAmount);
}
