export const dynamic = "force-dynamic";

import { redirect } from "next/navigation";
import { ExternalLink } from "lucide-react";
import { getCurrentUser, getCurrentRole } from "@/lib/supabase/cached";
import { createClient } from "@/lib/supabase/server";
import { PageHeader } from "@/components/shared/PageHeader";
import {
  CleaningOverview,
  type CleaningViewKey,
} from "@/components/admin/cleaning/CleaningOverview";
import {
  listChecklists,
  listAssignments,
  listBranchDuties,
  listCleaningLocations,
} from "@/lib/actions/cleaning.actions";
import { getCleaningRangeReport } from "@/lib/actions/cleaning-range.actions";
import { listOpenItemIssues } from "@/lib/actions/cleaning-governance.actions";
import { listAllChecklistRevisions, listFindingAcks, listSopFixes } from "@/lib/actions/cleaning-sop.actions";
import { listHolidays } from "@/lib/actions/holidays.actions";
import { jakartaDateString } from "@/lib/utils/jakarta";
import { listSopDocumentsAdmin } from "@/lib/actions/sop-documents.actions";

/**
 * Kebersihan — satu halaman.
 *
 * Dulu 5 tab: Monitoring / Review Foto / Checklist / Duty Cabang / Assignment.
 * Tiga tab terakhir adalah penyusunan SOP — sekali diatur lalu jarang disentuh —
 * tapi berdiri sejajar dengan pemantauan harian, sehingga tiap kali membuka
 * halaman ini admin harus memilih dulu "mau memantau atau menyusun". Penyusunan
 * turun ke drawer; halaman menjawab dua hal: seberapa bersih tiap cabang, dan
 * siapa yang rajin.
 *
 * Skor & strip SELALU 14 hari terakhir — tidak ada lagi pilihan rentang
 * (dulu hari ini / 7 / 30 hari), yang bikin skor bisa tidak sinkron dengan
 * strip yang memang selalu 14 hari. Laporannya sendiri diambil 30 hari supaya
 * tren (7 hari ini vs 7 hari sebelumnya) dan grafik harian punya bahan; angka
 * yang berlabel "14 hari" tetap hanya menghitung 14 hari terakhir (`scoreDays`).
 */

const SCORE_DAYS = 14;
const REPORT_DAYS = 30;

function ymdMinus(ymd: string, n: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) - n * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

export default async function AdminCleaningPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string; tab?: string; gallery?: string; setup?: string; finding?: string }>;
}) {
  const user = await getCurrentUser();
  if (!user) redirect("/");
  const role = await getCurrentRole();
  if (role !== "admin") redirect("/dashboard");

  const sp = await searchParams;
  const view: CleaningViewKey =
    sp.view === "karyawan"
      ? "karyawan"
      : sp.view === "sidak"
        ? "sidak"
        : sp.view === "pengakuan"
          ? "pengakuan"
          : "ringkasan";
  // `?view=sidak&tab=acak` (pintasan dari Beranda) membuka tab Acak 10; selain itu cabang pertama.
  const sidakTab = sp.tab === "acak" ? ("acak" as const) : undefined;
  const initialGalleryOpen = sp.gallery === "1";
  const initialSetupOpen = sp.setup === "1";
  const initialFindingId = sp.finding && /^[a-z]+:[w-]+$/i.test(sp.finding) ? sp.finding : undefined;

  const today = jakartaDateString(new Date());
  const from = ymdMinus(today, REPORT_DAYS - 1);

  const supabase = await createClient();
  // Dokumen Pengakuan SOP hanya dimuat saat tab itu dibuka.
  const sopDocuments = view === "pengakuan" ? await listSopDocumentsAdmin() : undefined;
  const [
    checklists,
    assignments,
    branchDuties,
    locations,
    reportRes,
    employeesRes,
    holidays,
    issues,
    acks,
    fixes,
    revisions,
  ] = await Promise.all([
    listChecklists(),
    listAssignments(),
    listBranchDuties(),
    listCleaningLocations(),
    getCleaningRangeReport({
      from,
      to: today,
      scoreDays: SCORE_DAYS,
    }),
    supabase
      .from("profiles")
      .select("id, full_name, business_unit")
      .eq("is_active", true)
      .neq("role", "investor")
      .order("full_name"),
    listHolidays(),
    listOpenItemIssues(),
    listFindingAcks(),
    listSopFixes(),
    listAllChecklistRevisions(),
  ]);

  const employees = (employeesRes.data ?? []).map((e) => ({
    id: e.id,
    name: e.full_name || "—",
    business_unit: e.business_unit ?? null,
  }));

  return (
    <div className="space-y-5 animate-fade-up">
      <PageHeader
        title="SOP"
        subtitle="Rutinitas berulang per cabang (kebersihan, buka/tutup toko, dst) — seberapa patuh dan tepat waktu. Beda dengan Tugas yang hanya sekali jalan. Penyusunan checklist, duty cabang, dan assignment ada di Pengaturan SOP."
        // Tagihan Gemini tidak bisa dibaca lewat API key, jadi ditautkan ke konsol Google
        // (perlu login akun pemilik key). Dipakai pemeriksa foto SOP dan selfie absen.
        action={
          <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
            <span>Tagihan AI</span>
            {[
              { href: "https://aistudio.google.com/billing", label: "Saldo" },
              { href: "https://aistudio.google.com/spend", label: "Biaya" },
            ].map((l) => (
              <a
                key={l.href}
                href={l.href}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-9 items-center gap-1 rounded-full border-2 border-foreground bg-card px-3 font-bold text-foreground hover:bg-muted"
              >
                {l.label}
                <ExternalLink size={12} strokeWidth={2.5} aria-hidden />
              </a>
            ))}
          </div>
        }
      />
      {!reportRes.ok ? (
        <div className="rounded-2xl border border-destructive/40 bg-destructive/5 px-5 py-4 text-sm text-destructive">
          {reportRes.error ?? "Gagal memuat laporan SOP."}
        </div>
      ) : (
        <CleaningOverview
          report={reportRes.data!}
          view={view}
          checklists={checklists}
          assignments={assignments}
          branchDuties={branchDuties}
          locations={locations}
          employees={employees}
          holidays={holidays}
          issues={issues}
          acks={acks}
          fixes={fixes}
          revisions={revisions}
          sidakTab={sidakTab}
          sopDocuments={sopDocuments}
          initialSetupOpen={initialSetupOpen}
          initialFindingId={initialFindingId}
          initialGalleryOpen={initialGalleryOpen}
        />
      )}
    </div>
  );
}
