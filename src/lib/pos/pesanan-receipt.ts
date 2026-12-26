/**
 * Isi struk sebuah pesanan (nama, item, diskon, total, metode), dipakai bersama oleh struk "Belum bayar" dari kartu
 * Pesanan dan struk pelunasan, supaya keduanya selalu cocok. Murni; bagian tetap struk ada di receipt-flow.ts.
 */
import type { ReceiptData, ReceiptFulfillment, ReceiptMethod } from "./receipt";
import { drinkOptionLabels } from "./sugar-levels.ts";

export interface PesananReceiptSource {
  id: string;
  customerName: string | null;
  fulfillmentType: ReceiptFulfillment;
  /** Yang harus dibayar (setelah diskon). */
  total: number;
  /** Jumlah harga item sebelum diskon kampanye. */
  grossTotal: number;
  discountAmount: number;
  items: {
    productName: string;
    variantName: string | null;
    sugarLevel: string | null;
    iceLevel: string | null;
    qty: number;
    subtotal: number;
  }[];
}

export function pesananReceiptBody(
  p: PesananReceiptSource,
  pay: { method: ReceiptMethod; cashReceived?: number | null }
): Pick<
  ReceiptData,
  "customerName" | "fulfillment" | "items" | "grossTotal" | "discountAmount" | "total" | "method" | "cashReceived" | "change" | "saleShortId"
> {
  const cash = pay.method === "cash" ? (pay.cashReceived ?? null) : null;
  return {
    customerName: p.customerName,
    fulfillment: p.fulfillmentType,
    items: p.items.map((it) => {
      const options = drinkOptionLabels(it.sugarLevel, it.iceLevel);
      return {
        name: it.variantName ? `${it.productName} — ${it.variantName}` : it.productName,
        qty: it.qty,
        subtotal: it.subtotal,
        note: options.join(", ") || null,
        options,
      };
    }),
    grossTotal: p.grossTotal,
    discountAmount: p.discountAmount,
    total: p.total,
    method: pay.method,
    cashReceived: cash,
    change: cash == null ? null : cash - p.total,
    saleShortId: p.id.slice(0, 8),
  };
}
