/**
 * Bonus tetap bulanan yang mengikuti posisi (`profiles.position`), seperti bonus
 * cake: siapa pun yang memegang posisinya mendapat bonusnya.
 *
 * Masuk ke `payslips.monthly_bonus` saat slip dihitung dan bidang itu masih 0.
 * Angka manual yang diisi admin tidak ditimpa. Untuk menghentikan bonus,
 * kosongkan posisi karyawannya.
 */
const POSITION_FIXED_BONUS: Record<string, { amount: number; note: string }> = {
  "KOL & Performance Marketing": {
    amount: 1_000_000,
    note: "Bonus tetap posisi KOL & Performance Marketing",
  },
  "Manager Yeobo Space": {
    amount: 900_000,
    note: "Bonus tetap posisi Manager Yeobo Space",
  },
};

export function positionBonusFor(position: string | null | undefined) {
  return POSITION_FIXED_BONUS[position ?? ""];
}
