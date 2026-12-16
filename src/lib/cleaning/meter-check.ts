/**
 * Saringan salah baca angka meteran, tanpa memanggil AI lagi.
 *
 * Saldo meteran prabayar hanya turun, kecuali saat token diisi. Bacaan yang NAIK bisa isi ulang,
 * bisa salah baca (63,32 terbaca 633,32), jadi tidak boleh memblokir; cukup diminta dilihat manusia.
 * Isi ulang sering terjadi, maka hanya dua kenaikan yang ditandai: saat saldo sebelumnya sudah
 * dekat batas (salah baca di sini menyembunyikan token habis), dan lonjakan yang tak wajar.
 */

/** Saldo sebelumnya di bawah batas × ini dianggap "dekat batas". */
const NEAR_MIN_FACTOR = 1.1;
/** Kenaikan sebesar ini (kWh) lebih mungkin digit tambahan daripada isi ulang. */
const ABSURD_JUMP_KWH = 1000;

/**
 * @param previous bacaan titik yang sama, terbaru dulu. Dipakai dua terakhir: yang terkecil, supaya
 * satu bacaan yang salah tidak meloloskan bacaan salah berikutnya.
 */
export function isMeterReadingSuspicious(kwh: number, previous: number[], minKwh: number): boolean {
  if (previous.length === 0) return false;
  const base = Math.min(...previous.slice(0, 2));
  return kwh > base && (base < minKwh * NEAR_MIN_FACTOR || kwh > base + ABSURD_JUMP_KWH);
}
