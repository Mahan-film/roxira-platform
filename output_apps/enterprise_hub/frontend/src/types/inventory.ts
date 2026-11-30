/**
 * تایپ‌های مشترک ماژول انبارداری سازمانی چند‌انباره و قیمت‌گذاری FIFO.
 * این تایپ‌ها دقیقاً منطبق بر DTOهای Swagger بک‌اند NestJS در
 * `modules/inventory/dto` هستند (Contract-First Synchronization — Rule #4).
 */

export enum StockMovementType {
  INBOUND = "INBOUND",
  OUTBOUND = "OUTBOUND",
}

export const STOCK_MOVEMENT_TYPE_LABELS: Record<StockMovementType, string> = {
  [StockMovementType.INBOUND]: "ورود کالا",
  [StockMovementType.OUTBOUND]: "خروج کالا",
};

export interface Warehouse {
  id: number;
  name: string;
  locationCode: string;
  storeId: number | null;
  isActive: boolean;
  createdAt: string;
}

export interface Store {
  id: number;
  code: string;
  name: string;
  address: string | null;
  isActive: boolean;
  warehouseCount: number;
  createdAt: string;
}

export interface CreateStoreDto {
  code: string;
  name: string;
  address?: string;
}

export type UpdateStoreDto = Partial<CreateStoreDto> & { isActive?: boolean };

export type UpdateWarehouseDto = Partial<CreateWarehouseDto> & {
  isActive?: boolean;
};

export type StockDocumentType =
  | "OPENING"
  | "PURCHASE_RECEIPT"
  | "SALES_DELIVERY"
  | "ADJUSTMENT"
  | "TRANSFER";

export const STOCK_DOCUMENT_TYPE_LABELS: Record<StockDocumentType, string> = {
  OPENING: "رسید افتتاحیه",
  PURCHASE_RECEIPT: "رسید خرید",
  SALES_DELIVERY: "حواله فروش",
  ADJUSTMENT: "تعدیل موجودی",
  TRANSFER: "انتقال بین انبارها",
};

export interface StockDocumentLine {
  id: number;
  sku: string;
  quantity: number;
  unitCost: number;
  value: number;
  batchNumber: string | null;
}

export interface StockDocument {
  id: number;
  docNumber: string;
  docType: StockDocumentType;
  status: "DRAFT" | "POSTED";
  docDate: string;
  fromWarehouseId: number | null;
  toWarehouseId: number | null;
  reference: string | null;
  note: string | null;
  totalValue: number;
  createdAt: string;
  lines?: StockDocumentLine[];
}

export interface CreateTransferDto {
  fromWarehouseId: number;
  toWarehouseId: number;
  docDate?: string;
  reference?: string;
  note?: string;
  lines: Array<{ sku: string; quantity: number }>;
}

export interface CreateWarehouseDto {
  storeId?: number;
  name: string;
  locationCode: string;
}

export interface StockItem {
  id: number;
  sku: string;
  barcode: string;
  name: string;
  primaryUnit?: string;
  secondaryUnit?: string | null;
  quantity: number;
  reservedQuantity?: number;
  availableQuantity?: number;
  minQuantity: number;
  isLowStock: boolean;
  batchNumber: string | null;
  fifoValuation: number;
}

export interface CreateStockItemDto {
  sku: string;
  barcode: string;
  name: string;
  batchNumber?: string;
  minQuantity?: number;
  quantity?: number;
}

export interface UpdateStockItemDto {
  barcode?: string;
  name?: string;
  batchNumber?: string;
  minQuantity?: number;
}

export interface QueryStockItemDto {
  page?: number;
  limit?: number;
  search?: string;
  lowStockOnly?: boolean;
  noStockOnly?: boolean;
}

export interface CreateReceiptDto {
  toWarehouseId: number;
  docDate?: string;
  reference?: string;
  note?: string;
  lines: Array<{ sku: string; quantity: number; unitCost: number; batchNumber?: string }>;
}

export interface CreateDeliveryDto {
  fromWarehouseId: number;
  docDate?: string;
  reference?: string;
  note?: string;
  lines: Array<{ sku: string; quantity: number }>;
}

export interface CreateAdjustmentDto {
  warehouseId: number;
  reason: string;
  docDate?: string;
  lines: Array<{ sku: string; quantity: number; unitCost?: number }>;
}

export interface PaginatedStockItemResponse {
  data: StockItem[];
  total: number;
  page: number;
  limit: number;
  lowStockCount: number;
  /** Items with nothing on the shelf (no open FIFO layer). */
  noStockCount: number;
}

export interface FifoBatch {
  id: number;
  sku: string;
  batchNumber: string;
  quantityRemaining: number;
  unitPurchaseCost: number;
  remainingValue: number;
  receivedDate: string;
  warehouseId: number | null;
  warehouseName: string | null;
}

export interface InboundStockDto {
  sku: string;
  quantity: number;
  unitPurchaseCost: number;
  warehouseId?: number;
  batchNumber?: string;
  reference?: string;
}

export interface OutboundStockDto {
  sku: string;
  quantity: number;
  warehouseId?: number;
  reference?: string;
}

export interface MovementLayer {
  batchId: number;
  batchNumber: string;
  quantity: number;
  unitPurchaseCost: number;
  value: number;
  warehouseId: number | null;
}

export interface StockMovementResult {
  type: StockMovementType;
  sku: string;
  quantity: number;
  quantityAfter: number;
  totalCost: number;
  layers: MovementLayer[];
  processedAt: string;
}

export interface WarehouseStockRow {
  sku: string;
  name: string;
  quantity: number;
  fifoValue: number;
  openBatchCount: number;
}

export interface WarehouseStockResponse {
  warehouseId: number;
  warehouseName: string;
  locationCode: string;
  totalValue: number;
  itemCount: number;
  rows: WarehouseStockRow[];
}

export interface FifoValuationRow {
  sku: string;
  name: string;
  quantity: number;
  batchQuantity: number;
  fifoValue: number;
  weightedAverageUnitCost: number;
  openBatchCount: number;
  isLowStock: boolean;
}

export interface FifoValuationResponse {
  itemCount: number;
  lowStockCount: number;
  totalInventoryValue: number;
  totalOpenBatches: number;
  rows: FifoValuationRow[];
}

export interface OpeningProblem {
  sku: string;
  code: "UNKNOWN_SKU" | "DUPLICATE_SKU" | "BAD_QUANTITY" | "MISSING_COST" | "ALREADY_HAS_STOCK";
  message: string;
}

export interface OpeningReview {
  documentId: number;
  docNumber: string;
  status: "DRAFT" | "POSTED";
  docDate: string;
  warehouseId: number;
  lineCount: number;
  totalValue: number;
  itemsStillWithoutStock: number;
  problems: OpeningProblem[];
  reviewed: boolean;
  canPost: boolean;
}

export interface OpeningLine {
  sku: string;
  quantity: number;
  unitCost: number;
}

export interface CardexQueryDto {
  sku: string;
  warehouseId?: number;
  from?: string;
  to?: string;
  format?: "xlsx" | "pdf";
}

export interface CardexMovementRow {
  date: string;
  document: string;
  inQty: string;
  outQty: string;
  unitCost: string;
  runningQty: string;
  runningValue: string;
}

export interface CardexReportResponse {
  sku: string;
  itemName: string;
  warehouseId: number | null;
  from: string | null;
  to: string | null;
  opening: { quantity: string; value: string };
  rows: CardexMovementRow[];
  closing: { quantity: string; value: string };
  shortageQty: string;
}

export interface StockBalanceQueryDto {
  asOf?: string;
  view?: "balance" | "reorder";
  format?: "xlsx" | "pdf";
}

export interface StockBalanceLine {
  itemId: string;
  warehouseId: string;
  quantity: string;
  value: string;
  shortageQty: string;
}

export interface StockBalanceItem {
  itemId: string;
  quantity: string;
  value: string;
  shortageQty: string;
}

export interface ReorderAlert {
  itemId: string;
  quantity: string;
  reorderPoint: string;
  shortfall: string;
}

export interface StockBalanceReportResponse {
  asOf: string;
  lines: StockBalanceLine[];
  items: StockBalanceItem[];
  alerts: ReorderAlert[];
}
