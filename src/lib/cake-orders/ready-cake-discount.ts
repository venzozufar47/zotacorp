/**
 * Diskon Ready Cake dari keranjang kasir. Murni (tanpa database).
 *
 * Harga jual ditulis ke pesanan kuenya sebagai diskon nominal, sehingga rumus total yang ada (dasar + add-on − diskon +
 * ongkir) tetap berlaku dan pembayarannya terbaca lunas. Diskon semula disimpan di `pre_sale_discount` supaya kembali
 * bila penjualannya dibatalkan.
 */
import { computeDiscountIdr } from "./pricing.ts";
import type { CakeDiscountKind } from "./types";

export interface ReadyCakePricing {
  base_price_idr: number;
  add_ons_idr: number;
  delivery_fee_idr: number;
  discount_kind: CakeDiscountKind;
  discount_value: number;
  discount_idr: number;
  total_idr: number;
}

/** Pesan galat bila harga diskon dari kasir tidak sah; null bila boleh. */
export function readyCakePriceError(name: string, listPrice: number, price: number): string | null {
  if (!Number.isInteger(price) || price < 0) return `Harga diskon "${name}" tidak valid`;
  if (price >= listPrice) return `Harga diskon "${name}" harus di bawah harga normal`;
  return null;
}

/** Kolom pesanan saat kue dijual seharga `price` (di bawah total sekarang). */
export function applySaleDiscount(o: ReadyCakePricing, price: number) {
  const discount = o.discount_idr + (o.total_idr - price);
  return {
    pre_sale_discount: { kind: o.discount_kind, value: Number(o.discount_value) },
    discount_kind: "nominal" as const,
    discount_value: discount,
    discount_idr: discount,
    total_idr: price,
    // Gratis: tidak ada pembayaran yang akan menandainya lunas (trigger DB menganggap total 0 belum dibayar).
    ...(price === 0 ? { payment_status: "paid" as const } : {}),
  };
}

/** Kolom pesanan saat penjualannya dibatalkan: diskon semula, total dihitung ulang. */
export function restoreSaleDiscount(
  o: Pick<ReadyCakePricing, "base_price_idr" | "add_ons_idr" | "delivery_fee_idr" | "total_idr">,
  before: { kind: CakeDiscountKind; value: number }
) {
  const sum = o.base_price_idr + o.add_ons_idr;
  const discount = computeDiscountIdr(sum, before.kind, before.value);
  return {
    pre_sale_discount: null,
    discount_kind: before.kind,
    discount_value: before.value,
    discount_idr: discount,
    total_idr: Math.max(0, sum - discount) + o.delivery_fee_idr,
    ...(o.total_idr === 0 ? { payment_status: "unpaid" as const } : {}),
  };
}
