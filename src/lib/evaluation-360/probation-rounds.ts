import { createAdminClient } from "@/lib/actions/_supabase-admin";
import { todayIso } from "@/lib/employees/lifecycle";
import { sendPushToAdmins } from "@/lib/push/web-push";
import { insertRound } from "./create-round";
import { isDue, probationEndedFor, sameBranchIds } from "./probation-due";

/**
 * Buat round 360° untuk tiap karyawan yang genap 1 bulan bekerja; pesertanya
 * seluruh karyawan secabang. Aman diulang: satu round otomatis per karyawan.
 * Yang belum bisa dibuat (tanpa lokasi absen) diingatkan ke admin tiap hari
 * sampai beres. Sekalian mematikan probation yang sudah 90 hari.
 */
export async function runProbationEvaluations() {
  const admin = createAdminClient();
  const [people, links, rounds] = await Promise.all([
    admin
      .from("profiles")
      .select("id, full_name, nickname, job_role, first_day_of_work")
      .eq("role", "employee")
      .eq("is_active", true)
      .eq("is_test_account", false)
      .is("resigned_at", null),
    admin.from("employee_locations").select("employee_id, location_id"),
    admin
      .from("evaluation_360_rounds")
      .select("probation_subject_id")
      .not("probation_subject_id", "is", null),
  ]);
  const failed = people.error ?? links.error ?? rounds.error;
  if (failed) throw new Error(failed.message);

  const today = todayIso();
  const ended = await admin
    .from("profiles")
    .update({ is_probation: false })
    .eq("role", "employee")
    .eq("is_probation", true)
    .lte("first_day_of_work", probationEndedFor(today))
    .select("id");
  if (ended.error) throw new Error(ended.error.message);

  const activeIds = new Set((people.data ?? []).map((p) => p.id));
  const done = new Set((rounds.data ?? []).map((r) => r.probation_subject_id));
  const due = (people.data ?? []).filter(
    (p) =>
      p.job_role !== "Freelance" &&
      !!p.first_day_of_work &&
      isDue(p.first_day_of_work, today) &&
      !done.has(p.id)
  );

  const created: string[] = [];
  const blocked: string[] = [];
  for (const p of due) {
    const name = p.nickname || p.full_name || "—";
    const participantIds = sameBranchIds(p.id, links.data ?? []).filter((id) =>
      activeIds.has(id)
    );
    if (participantIds.length < 2) {
      blocked.push(name);
      continue;
    }
    const res = await insertRound({
      title: `Evaluasi 1 bulan: ${name}`,
      participantIds,
      createdBy: null,
      probationSubjectId: p.id,
    });
    if ("error" in res) throw new Error(res.error);
    created.push(name);
  }

  if (created.length > 0) {
    await sendPushToAdmins({
      title: "Evaluasi 360° dibuat otomatis",
      body: `Genap 1 bulan: ${created.join(", ")}.`,
      url: "/admin/evaluasi-360",
    });
  }
  if (blocked.length > 0) {
    await sendPushToAdmins({
      title: "Evaluasi 360° belum bisa dibuat",
      body: `${blocked.join(", ")}: atur lokasi absen (cabang) dulu.`,
      url: "/admin/employees",
    });
  }

  return { created, blocked, probationEnded: ended.data?.length ?? 0 };
}
