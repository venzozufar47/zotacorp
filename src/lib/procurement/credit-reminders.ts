import "server-only";
import { createAdminClient } from "@/lib/actions/_supabase-admin";
import { sendPushToAdmins, sendPushToUser } from "@/lib/push/web-push";
import { formatRp } from "@/lib/cashflow/format";
import { jakartaDateString } from "@/lib/utils/jakarta";
import { dueStatus, shortDate } from "./credit";
import { offWorkdayUserIds } from "./workday";

/** Owner diberi tahu tepat sekali: pada hari ke-4 setelah jatuh tempo (cron harian). */
export const OWNER_ALERT_OVERDUE_DAYS = 4;

export interface CreditReminderSummary {
  brands: number;
  notified: number;
  ownerAlerts: number;
}

/**
 * Pengingat nota bayar-nanti. Petugas pengadaan cabang yang hari ini bekerja: pagi H-2, pagi hari-H, lalu tiap pagi
 * selama lewat jatuh tempo (satu pesan per cabang, merangkum semua). Owner: sekali per nota, saat lewat 4 hari.
 */
export async function runCreditReminders(): Promise<CreditReminderSummary> {
  const admin = createAdminClient();
  const today = jakartaDateString(new Date());
  const summary: CreditReminderSummary = { brands: 0, notified: 0, ownerAlerts: 0 };

  const { data } = await admin
    .from("procurement_purchases" as never)
    .select("id, business_unit, vendor, total, due_date")
    .eq("money_source", "utang")
    .limit(1000);
  const rows = ((data ?? []) as { id: string; business_unit: string; vendor: string | null; total: number | string; due_date: string }[]).map((r) => ({
    ...r,
    total: Number(r.total),
    st: dueStatus(r.due_date, today),
  }));
  if (rows.length === 0) return summary;

  const brands = [...new Set(rows.map((r) => r.business_unit))];
  for (const brand of brands) {
    const mine = rows.filter((r) => r.business_unit === brand);
    const overdue = mine.filter((r) => r.st.kind === "overdue");
    const todayDue = mine.filter((r) => r.st.kind === "today");
    const inTwo = mine.filter((r) => r.st.days === 2);
    if (overdue.length + todayDue.length + inTwo.length === 0) continue;
    summary.brands++;

    const parts: string[] = [];
    if (overdue.length > 0) parts.push(`${overdue.length} nota lewat jatuh tempo (${formatRp(overdue.reduce((s, r) => s + r.total, 0))})`);
    if (todayDue.length > 0) parts.push(`${todayDue.length} nota jatuh tempo hari ini (${formatRp(todayDue.reduce((s, r) => s + r.total, 0))})`);
    if (inTwo.length > 0) parts.push(`${inTwo.length} nota jatuh tempo ${shortDate(inTwo[0].due_date)}`);

    const { data: assigned } = await admin.from("procurement_assignments").select("user_id").eq("business_unit", brand);
    const ids = (assigned ?? []).map((a) => a.user_id);
    const off = await offWorkdayUserIds(admin, ids);
    const short = brand.replace("Haengbocake ", "");
    for (const userId of ids.filter((id) => !off.has(id))) {
      const res = await sendPushToUser(userId, {
        title: `Bayar nota ${short}`,
        body: `${parts.join(" · ")}.`,
        url: `/pengadaan?tab=belanja&bagian=utang&bu=${encodeURIComponent(brand)}`,
      });
      if (res.delivered > 0) summary.notified++;
    }
  }

  const alerts = rows.filter((r) => r.st.days === -OWNER_ALERT_OVERDUE_DAYS);
  if (alerts.length > 0) {
    const body = alerts
      .map((r) => `${r.business_unit.replace("Haengbocake ", "")} · ${r.vendor ?? "tanpa toko"} · ${formatRp(r.total)}`)
      .join("; ");
    await sendPushToAdmins({
      title: `Nota lewat jatuh tempo ${OWNER_ALERT_OVERDUE_DAYS} hari`,
      body,
      url: "/admin/costing/pengadaan?tab=nota",
    });
    summary.ownerAlerts = alerts.length;
  }
  return summary;
}
