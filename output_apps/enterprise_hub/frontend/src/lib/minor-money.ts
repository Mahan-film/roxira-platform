/**
 * Rial amounts travel as integer "minor units" (hundredths of a rial, MONEY_SCALE = 2 in the backend).
 * These helpers convert between the minor string the API uses and the rial text a person types or reads.
 * BigInt only: no float math on money.
 */

/** Integer minor-unit string to a plain rial decimal string, e.g. "12345" to "123.45" and "-500" to "-5". */
export function minorToRialString(minor: string): string {
  if (!/^-?\d+$/.test(minor)) return "";
  const negative = minor.startsWith("-");
  const abs = BigInt(negative ? minor.slice(1) : minor);
  const hundred = BigInt(100);
  const integer = abs / hundred;
  const frac = abs % hundred;
  const fracText = frac === BigInt(0) ? "" : `.${frac.toString().padStart(2, "0").replace(/0+$/, "")}`;
  return `${negative && abs !== BigInt(0) ? "-" : ""}${integer}${fracText}`;
}

/** Rial text (digits in any script, up to two decimals) to an integer minor-unit string, or null when invalid. */
export function rialToMinorString(input: string): string | null {
  const text = input
    .trim()
    .replace(/[۰-۹٠-٩]/g, (ch) => String("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩".indexOf(ch) % 10))
    .replace(/[٫]/g, ".")
    .replace(/[,٬]/g, "");
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) return null;
  const minor = BigInt(match[1]) * BigInt(100) + BigInt((match[2] ?? "").padEnd(2, "0") || "0");
  return minor.toString();
}
