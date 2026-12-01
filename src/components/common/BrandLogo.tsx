import React from "react";
import Image from "next/image";

interface BrandLogoProps {
  size?: number;
  className?: string;
  priority?: boolean;
}

/**
 * Renders the canonical CryptoDao vector brand mark without layout shift.
 */
export function BrandLogo({
  size = 32,
  className = "w-8 h-8 sm:w-9 sm:h-9 shrink-0 object-contain",
  priority = false,
}: BrandLogoProps) {
  return (
    <Image
      src="/brand/logo-mark.svg"
      alt="CryptoDao"
      width={size}
      height={size}
      unoptimized
      priority={priority}
      className={className}
    />
  );
}
