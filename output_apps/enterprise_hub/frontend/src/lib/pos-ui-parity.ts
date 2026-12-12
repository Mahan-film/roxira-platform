import { parsePosQuantity } from "./pos-money.ts";

export interface PosCartLineDraft {
  uid: number;
  code: string;
  description: string;
  quantity: string;
  unitPrice: string;
}

export function applyScannedStockItem(
  lines: PosCartLineDraft[],
  item: { sku: string; barcode?: string | null; name: string },
  nextUid: () => number,
): PosCartLineDraft[] {
  const code = item.sku.trim() || (item.barcode ?? "").trim();
  const existingIdx = lines.findIndex(
    (l) =>
      (item.sku && l.code.trim() === item.sku.trim()) ||
      (item.barcode && l.code.trim() === item.barcode.trim()),
  );
  if (existingIdx >= 0) {
    return lines.map((l, idx) => {
      if (idx !== existingIdx) return l;
      const currentQty = parsePosQuantity(l.quantity) ?? 0;
      return { ...l, quantity: String(currentQty + 1) };
    });
  }

  const emptyIdx = lines.findIndex((l) => !l.code.trim() && !l.description.trim());
  if (emptyIdx >= 0) {
    return lines.map((l, idx) =>
      idx === emptyIdx
        ? { ...l, code, description: item.name, quantity: "1" }
        : l,
    );
  }

  return [
    ...lines,
    {
      uid: nextUid(),
      code,
      description: item.name,
      quantity: "1",
      unitPrice: "",
    },
  ];
}

export function formatPosSubmitError(err: unknown): string {
  const status =
    typeof err === "object" && err !== null && "statusCode" in err
      ? (err as { statusCode?: unknown }).statusCode
      : undefined;
  const msg = err instanceof Error ? err.message : "";
  if (status === 423 || msg.includes("423") || /locked|قفل|بسته/i.test(msg)) {
    return "دوره مالی انتخاب‌شده قفل است و ثبت فروش در این تاریخ امکان‌پذیر نیست (۴۲۳).";
  }
  if (status === 409 || msg.includes("409")) {
    return msg || "تداخل در ثبت فروش (۴۰۹).";
  }
  return msg || "خطا در ثبت فروش؛ ورودی‌ها را بررسی کنید.";
}
