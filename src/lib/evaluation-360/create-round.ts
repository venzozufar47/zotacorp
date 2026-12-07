import { createAdminClient } from "@/lib/actions/_supabase-admin";
import { sendPushToUser } from "@/lib/push/web-push";

/**
 * Insert round + peserta + push ke tiap peserta. Dipakai admin (createRound)
 * dan cron evaluasi karyawan baru. Pemanggil yang memeriksa izin.
 */
export async function insertRound(input: {
  title: string;
  participantIds: string[];
  createdBy: string | null;
  probationSubjectId?: string;
}): Promise<{ roundId: string } | { error: string }> {
  const admin = createAdminClient();
  const { title, participantIds } = input;

  const { data: round, error: roundErr } = await admin
    .from("evaluation_360_rounds")
    .insert({
      title,
      created_by: input.createdBy,
      probation_subject_id: input.probationSubjectId ?? null,
    })
    .select("id")
    .single();
  if (roundErr || !round) {
    return { error: roundErr?.message ?? "Gagal membuat round." };
  }
  const roundId = (round as { id: string }).id;

  const { error: partErr } = await admin
    .from("evaluation_360_participants")
    .insert(participantIds.map((userId) => ({ round_id: roundId, user_id: userId })));
  if (partErr) {
    // Rollback — jangan tinggalkan round kosong tanpa peserta (mis. salah
    // satu userId sudah tidak ada / FK gagal).
    await admin.from("evaluation_360_rounds").delete().eq("id", roundId);
    return { error: partErr.message };
  }

  await Promise.all(
    participantIds.map(async (userId) => {
      try {
        await sendPushToUser(userId, {
          title: "Evaluasi 360° menunggu",
          body: `Kamu diminta mengisi evaluasi untuk rekan satu timmu — "${title}".`,
          url: "/evaluasi",
        });
      } catch (err) {
        console.error("[evaluation-360] push notify failed", err);
      }
    })
  );

  return { roundId };
}
