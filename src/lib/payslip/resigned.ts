/**
 * Kapan slip karyawan yang sudah resign tetap ikut penggajian bulan itu. Murni, tanpa database.
 *
 * Tampil selama slipnya bernominal dan belum dibayar, supaya gaji terakhirnya tidak terlewat. Setelah lunas tetap tampil
 * bila ia resign di bulan slip atau bulan sesudahnya (saat penggajian itu dikerjakan), supaya salah klik "lunas" masih
 * bisa dibatalkan.
 */
export function resignedSlipStays(
  slip: { net_total: number | string | null; payment_status?: string | null; month: number; year: number },
  resignedAt: string | null
): boolean {
  if (Number(slip.net_total ?? 0) <= 0) return false;
  if (slip.payment_status !== "paid") return true;
  if (!resignedAt) return false;
  const d = new Date(new Date(resignedAt).getTime() + 7 * 3_600_000); // jam WIB
  const gap = d.getUTCFullYear() * 12 + d.getUTCMonth() + 1 - (slip.year * 12 + slip.month);
  return gap === 0 || gap === 1;
}
