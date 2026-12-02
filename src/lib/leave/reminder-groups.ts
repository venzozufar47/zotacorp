/**
 * Hitung berapa izin dan bukti telat yang menunggu per kepala. Satu karyawan
 * boleh punya beberapa kepala; masing-masing menerima hitungannya sendiri.
 */
export function groupPendingByLeader(
  pending: { userId: string }[],
  links: { leader_id: string; member_id: string }[]
): Map<string, number> {
  const leadersOf = new Map<string, string[]>();
  for (const l of links) {
    const arr = leadersOf.get(l.member_id) ?? [];
    arr.push(l.leader_id);
    leadersOf.set(l.member_id, arr);
  }
  const out = new Map<string, number>();
  for (const p of pending) {
    for (const leaderId of leadersOf.get(p.userId) ?? []) {
      out.set(leaderId, (out.get(leaderId) ?? 0) + 1);
    }
  }
  return out;
}
