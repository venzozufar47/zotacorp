/** Deteksi nota yang mungkin tercatat dua kali. Murni (tanpa database), dipakai formulir nota pengadaan. */

/** Kata yang terlalu umum untuk menandakan belanja yang sama. */
const COMMON_WORDS = new Set([
  "beli", "bayar", "uang", "bahan", "nota", "pengadaan", "dicatat", "kasir", "shift", "laci", "toko", "cake", "untuk",
]);

const words = (t: string) =>
  new Set(
    t
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !COMMON_WORDS.has(w))
  );

/**
 * Dipanggil untuk dua catatan BERNOMINAL SAMA. Nominal sama saja belum tentu dobel: Rp20.000/Rp10.000 (ongkir, galon)
 * sering muncul berulang. Dianggap mungkin dobel bila nominalnya "tidak bulat" (bukan kelipatan Rp5.000, kebetulan sama
 * jauh lebih jarang) ATAU keterangannya berbagi kata dengan catatan yang sudah ada.
 */
export function likelyDuplicate(amount: number, label: string, existingLabel: string): boolean {
  if (Math.round(amount) % 5000 !== 0) return true;
  const mine = words(label);
  for (const w of words(existingLabel)) if (mine.has(w)) return true;
  return false;
}

/**
 * Keterangan pengeluaran di buku kas untuk dibandingkan dan ditampilkan. `description` didahulukan: `notes` pada nota
 * pengadaan/laci hanya teks otomatis ("Pengeluaran uang laci · dicatat ...") yang tidak menyebut belanjanya.
 */
export function expenseLabel(t: { description?: string | null; notes?: string | null; category?: string | null }): string {
  return t.description?.trim() || t.notes?.trim() || t.category?.trim() || "";
}
