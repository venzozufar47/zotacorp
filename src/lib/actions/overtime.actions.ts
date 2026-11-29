"use server";

import { createClient } from "@/lib/supabase/server";
import { getCurrentUser, getCurrentRole } from "@/lib/supabase/cached";

export async function getMyOvertimeRequests() {
  const user = await getCurrentUser();
  if (!user) return [];

  const supabase = await createClient();
  const { data } = await supabase
    .from("overtime_requests")
    .select("*")
    .eq("user_id", user.id)
    .order("date", { ascending: false });

  return data ?? [];
}

export async function getPendingOvertimeRequests(statusFilter: string = "pending") {
  const role = await getCurrentRole();
  if (role !== "admin") return [];

  const supabase = await createClient();
  let query = supabase
    .from("overtime_requests")
    .select(
      `
      *,
      profiles!overtime_requests_user_id_fkey(full_name, email)
    `
    )
    .order("created_at", { ascending: false });

  if (statusFilter !== "all") {
    query = query.eq("status", statusFilter as "pending" | "approved" | "rejected");
  }

  const { data } = await query;
  return data ?? [];
}

export async function reviewOvertimeRequest(
  requestId: string,
  decision: "approved" | "rejected",
  adminNote?: string
) {
  const user = await getCurrentUser();
  if (!user) return { error: "Not authenticated" };

  const role = await getCurrentRole();
  if (role !== "admin") return { error: "Forbidden" };

  const supabase = await createClient();

  // Get the request
  const { data: request } = await supabase
    .from("overtime_requests")
    .select("id, attendance_log_id, status")
    .eq("id", requestId)
    .single();

  if (!request) return { error: "Request not found" };
  if (request.status !== "pending") return { error: "Request already reviewed" };

  // Update the overtime request. `.eq("status", "pending")` = compare-and-set:
  // dua admin yang memutuskan bersamaan tidak boleh sama-sama "menang",
  // karena tulisan kedua ke attendance_logs (yang dipakai slip gaji) bisa
  // berlawanan dengan status permintaan (lihat docs/STATE_MACHINES.md SM-3).
  const { data: claimed, error: updateError } = await supabase
    .from("overtime_requests")
    .update({
      status: decision,
      admin_note: adminNote || null,
      reviewed_by: user.id,
      reviewed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", requestId)
    .eq("status", "pending")
    .select("id");

  if (updateError) return { error: updateError.message };
  if (!claimed || claimed.length === 0) return { error: "Request already reviewed" };

  // Update attendance log overtime_status
  const { error: logError } =
    decision === "rejected"
      ? await supabase
          .from("attendance_logs")
          .update({
            is_overtime: false,
            overtime_minutes: 0,
            overtime_status: "rejected",
            updated_at: new Date().toISOString(),
          })
          .eq("id", request.attendance_log_id)
      : await supabase
          .from("attendance_logs")
          .update({
            overtime_status: "approved",
            updated_at: new Date().toISOString(),
          })
          .eq("id", request.attendance_log_id);
  if (logError) {
    // Kembalikan permintaan ke pending supaya bisa diputuskan ulang; kalau
    // tidak, permintaan tercatat "sudah ditinjau" tetapi slip gaji (yang
    // membaca attendance_logs) tidak pernah melihat keputusannya.
    await supabase
      .from("overtime_requests")
      .update({ status: "pending", reviewed_by: null, reviewed_at: null })
      .eq("id", requestId)
      .eq("status", decision);
    return { error: logError.message };
  }

  // Tanpa revalidatePath: itu membuat respons action ikut merender ulang halaman yang sedang dibuka, sehingga tombol
  // menunggu lama. Semua pemanggil memuat ulang sendiri.
  return {};
}

export async function getPendingOvertimeCount() {
  const user = await getCurrentUser();
  if (!user) return 0;

  const supabase = await createClient();
  const { count } = await supabase
    .from("overtime_requests")
    .select("id", { count: "exact", head: true })
    .eq("status", "pending");

  return count ?? 0;
}
