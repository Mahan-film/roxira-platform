import { minorToRialString } from "./minor-money.ts";
import type { SalesReportForeignNet, SalesReportGroupBy } from "./api/invoicing-client.ts";

export const SALES_GROUP_BY_LABELS: Record<SalesReportGroupBy, string> = {
  item: "به تفکیک کالا",
  customer: "به تفکیک مشتری",
  salesperson: "به تفکیک فروشنده",
};

export const SALES_KEY_COLUMN_LABELS: Record<SalesReportGroupBy, string> = {
  item: "کالا",
  customer: "مشتری",
  salesperson: "فروشنده",
};

/** Parse a signed rial decimal amount (up to 2 fractional digits) into exact bigint minor units. */
export function parseRialMinor(value: number | string): bigint {
  const raw = typeof value === "number" ? (Number.isFinite(value) ? value.toFixed(2) : "") : value.trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!match) {
    throw new Error(`Invalid rial amount: ${String(value)}`);
  }
  const [, sign, integer, fraction = ""] = match;
  const minor = BigInt(integer) * BigInt(100) + BigInt(fraction.slice(0, 2).padEnd(2, "0"));
  return sign === "-" ? -minor : minor;
}

/** Sum rial amounts in exact bigint minor units and return a canonical rial decimal string. */
export function sumRialAmounts(values: ReadonlyArray<number | string>): string {
  let total = BigInt(0);
  for (const value of values) {
    total += parseRialMinor(value);
  }
  return minorToRialString(total.toString());
}

/** Format non-IRR currency totals into a readable string, or a dash when empty. */
export function formatForeignNets(foreign: ReadonlyArray<SalesReportForeignNet>): string {
  if (!foreign || foreign.length === 0) return "—";
  return foreign.map((entry) => `${entry.net} ${entry.currency}`).join("، ");
}
