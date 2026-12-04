export const dynamic = "force-dynamic";

import Link from "next/link";
import { redirect } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getCurrentUser } from "@/lib/supabase/cached";
import {
  canOpenProcurement,
  canManageProcurement,
  myProcurementBusinessUnits,
} from "@/lib/procurement/access";
import { startMaterialOpname } from "@/lib/actions/procurement.actions";
import { getTodayCountPlan } from "@/lib/actions/procurement-count.actions";
import { OFF_WORKDAY_MESSAGE, offWorkdayUserIds } from "@/lib/procurement/workday";
import { createAdminClient } from "@/lib/actions/_supabase-admin";
import { MaterialOpnameForm, type CountMeta } from "@/components/procurement/MaterialOpnameForm";

/**
 * Opname bahan baku. `?bu=` selalu divalidasi ulang terhadap penugasan —
 * brand di luar itu tidak dirender, bukan sekadar disembunyikan.
 */
export default async function OpnameBahanPage({
  searchParams,
}: {
  searchParams: Promise<{ bu?: string; semua?: string }>;
}) {
  const user = await getCurrentUser();
  if (!user) redirect("/");
  if (!(await canOpenProcurement())) redirect("/dashboard");

  const { bu, semua } = await searchParams;
  // Admin boleh brand apa pun; staf hanya yang ditugaskan. Jangan
  // menyimpulkan "admin" dari daftar penugasan kosong — admin yang
  // kebetulan juga ditugaskan akan salah dinilai.
  const isAdmin = await canManageProcurement();
  const brands = await myProcurementBusinessUnits();
  const activeBrand = bu && (isAdmin || brands.includes(bu)) ? bu : brands[0];
  if (!activeBrand) redirect(isAdmin ? "/admin/costing/pengadaan" : "/pengadaan");

  // Di luar hari kerja petugas, opname dimatikan sepenuhnya (termasuk ?semua=1). Owner tidak dibatasi.
  if (!isAdmin && (await offWorkdayUserIds(createAdminClient(), [user.id])).has(user.id)) {
    return (
      <div className="mx-auto max-w-xl space-y-3 py-10 text-center">
        <p className="font-display text-lg font-bold">Opname libur hari ini</p>
        <p className="text-sm text-muted-foreground">{OFF_WORKDAY_MESSAGE}</p>
        <Link href="/pengadaan" className="inline-block text-sm font-semibold text-primary hover:underline">
          Kembali ke Pengadaan
        </Link>
      </div>
    );
  }

  // Cabang dengan opname terjadwal: tampilkan daftar "Opname hari ini"; ?semua=1 membuka semua bahan.
  const planRes = semua ? null : await getTodayCountPlan(activeBrand);
  const plan = planRes && planRes.ok && planRes.data?.enabled ? planRes.data : null;
  const res = plan ? null : await startMaterialOpname(activeBrand);
  const rows = plan ? plan.items.map((i) => i.row) : res && res.ok ? res.data ?? [] : [];
  const meta: Record<string, CountMeta> | undefined = plan
    ? Object.fromEntries(plan.items.map((i) => [i.row.material.id, { cls: i.cls ?? undefined, provisional: i.provisional, reasons: i.reasons, done: i.done }]))
    : undefined;
  const allHref = `/pengadaan/opname?bu=${encodeURIComponent(activeBrand)}&semua=1`;
  const todayHref = `/pengadaan/opname?bu=${encodeURIComponent(activeBrand)}`;
  // Tanggal sesi berikutnya bila hari ini di luar jadwal.
  const nextLabel = plan?.nextDate
    ? new Date(`${plan.nextDate}T00:00:00Z`).toLocaleDateString("id-ID", {
        weekday: "long",
        day: "numeric",
        month: "long",
        timeZone: "UTC",
      })
    : null;
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Link
          href={`/pengadaan?tab=stok&bu=${encodeURIComponent(activeBrand)}`}
          className="rounded-full p-2 hover:bg-muted text-muted-foreground"
          aria-label="Kembali"
        >
          <ArrowLeft size={18} strokeWidth={2.5} />
        </Link>
        <div>
          <h1 className="font-display text-xl font-extrabold tracking-tight leading-none">
            Opname bahan<span className="text-primary">.</span>
          </h1>
          <p className="text-xs text-muted-foreground mt-1">
            {activeBrand} —{" "}
            {nextLabel
              ? "opname 3 hari sekali"
              : plan
              ? plan.phase === 1
                ? `opname awal, ${plan.total - plan.doneCount} bahan belum dihitung · ±${plan.minutesLeft} menit`
                : `hari ini ${plan.total} bahan · ±${plan.minutesLeft} menit lagi`
              : "hitung fisik jadi patokan stok berikutnya."}
          </p>
        </div>
      </div>

      {semua && activeBrand && (
        <p className="text-xs text-muted-foreground">
          <Link href={todayHref} className="font-semibold text-primary hover:underline">
            ← Kembali ke daftar hari ini
          </Link>
        </p>
      )}

      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {nextLabel
            ? `Hari ini tidak ada jadwal opname. Berikutnya: ${nextLabel}.`
            : plan
            ? "Tidak ada bahan yang perlu dihitung hari ini."
            : res && !res.ok
              ? res.error
              : planRes && !planRes.ok
                ? planRes.error
                : "Belum ada bahan untuk brand ini."}
        </p>
      ) : (
        <MaterialOpnameForm
          businessUnit={activeBrand}
          rows={rows}
          meta={meta}
          progressNote={
            plan && plan.phase === 1
              ? `Opname awal ${plan.onboarding.counted}/${plan.onboarding.total} bahan · daftar rutin aktif setelah semua bahan pernah dihitung`
              : undefined
          }
        />
      )}
      {plan && (nextLabel || (plan.phase === 2 && rows.length > 0)) && (
        <p className="text-center text-xs">
          <Link href={allHref} className="font-semibold text-primary hover:underline">
            Pilih sendiri dari semua bahan →
          </Link>
        </p>
      )}
    </div>
  );
}
