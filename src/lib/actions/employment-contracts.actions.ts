"use server";

import { createElement } from "react";
import { access, readFile } from "fs/promises";
import { join } from "path";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { createAdminClient as adminClient } from "./_supabase-admin";
import { requireAdmin, requireSelfOrAdmin, type ActionResult } from "./_gates";
import { getCurrentUser } from "@/lib/supabase/cached";
import { sendPushToUser } from "@/lib/push/web-push";
import { terbilang } from "@/lib/employment-contracts/terbilang";
import { isValidTanggalLahir } from "@/lib/employment-contracts/birth";
import { isIsoDate, type EndReason } from "@/lib/employment-contracts/ending";
import {
  BRANCH_OPTIONS,
  emptyLampiran,
  contractNeedsSignature,
} from "@/lib/employment-contracts/types";
import {
  EMPLOYER,
  TGL_BAYAR_DEFAULT,
} from "@/lib/employment-contracts/default-templates";
import type {
  ContractFields,
  ContractLampiran,
  ContractSignerIdentity,
  EmploymentContract,
  EmploymentContractStatus,
  EmploymentContractTemplate,
} from "@/lib/employment-contracts/types";

const PATHS = [
  "/admin/employment-contracts",
  "/kontrak",
  "/payslips",
  "/dashboard",
];
function revalidateAll() {
  for (const p of PATHS) revalidatePath(p);
}

function formatTanggalID(v: string | null | undefined): string {
  if (!v) return "";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (!m) return v;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00`);
  if (Number.isNaN(d.getTime())) return v;
  return d.toLocaleDateString("id-ID", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

/**
 * Nomor urut kontrak berikutnya untuk satu BU di satu tahun = nomor TERTINGGI
 * yang sudah ada + 1. Dulu memakai jumlah baris + 1, yang menghasilkan nomor
 * kembar begitu satu kontrak di tengah dihapus (001,002,003 → hapus 002 →
 * "003" lagi). Kontrak yang dihapus tidak memakai ulang nomornya.
 */
async function nextContractSeq(
  db: ReturnType<typeof adminClient>,
  businessUnit: string,
  year: number
): Promise<number> {
  const { data } = await db
    .from("employment_contracts" as never)
    .select("contract_number")
    .eq("business_unit", businessUnit)
    .gte("created_at", `${year}-01-01`)
    .lt("created_at", `${year + 1}-01-01`);
  let max = 0;
  for (const r of (data ?? []) as unknown as { contract_number: string | null }[]) {
    const n = parseInt(r.contract_number ?? "", 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max + 1;
}

/** Isian yang boleh diubah lewat "Terbitkan revisi" pada kontrak yang sudah ditandatangani. */
const REVISABLE_FIELDS = [
  "jabatan",
  "cabang",
  "gaji_nominal",
  "tgl_mulai",
  "tgl_bayar",
  "komponen_upah",
  "periode_bayar",
] as const;

const KNOWN_BRANCHES = ["Pare", "Semarang", "Tlogosari", "Tembalang", "Jebres"];

/** Nama cabang yang disebut di teks (mis. nama jabatan); "" bila tidak ada. */
function inferBranchFromText(text: string): string {
  const hit = KNOWN_BRANCHES.filter((b) =>
    new RegExp(`\\b${b}\\b`, "i").test(text)
  );
  return hit.length === 1 ? hit[0] : "";
}

/** Nama lokasi absen → nama cabang kontrak ("Haengbocorner Pare" → "Pare"). */
function branchFromLocationName(name: string): string {
  if (/pare/i.test(name)) return "Pare";
  // Mamaya House dikelola bersama staf Semarang (gaji & pembukuan ikut Semarang).
  if (/semarang|mamaya/i.test(name)) return "Semarang";
  if (/tlogosari/i.test(name)) return "Tlogosari";
  if (/tembalang/i.test(name)) return "Tembalang";
  if (/jebres/i.test(name)) return "Jebres";
  return "";
}

/**
 * Cabang yang paling sering dipakai karyawan untuk absen dalam 60 hari
 * terakhir — satu-satunya data yang mengaitkan karyawan dengan cabang.
 * Hanya cabang yang valid untuk business unit-nya (BRANCH_OPTIONS) yang
 * dihitung, supaya mis. staf Haengbocake yang kadang absen di studio Yeobo
 * tidak jadi "Tlogosari". Tanpa data absen → "" (admin memilih manual).
 */
async function inferBranchFromAttendance(
  db: ReturnType<typeof adminClient>,
  userId: string,
  businessUnit: string
): Promise<string> {
  const allowed = BRANCH_OPTIONS[businessUnit];
  const since = new Date(Date.now() - 60 * 24 * 3600 * 1000).toISOString();
  const { data: logs } = await db
    .from("attendance_logs" as never)
    .select("matched_location_id")
    .eq("user_id", userId)
    .gte("created_at", since)
    .not("matched_location_id", "is", null)
    .limit(500);
  const ids = Array.from(
    new Set(
      ((logs ?? []) as unknown as { matched_location_id: string }[]).map(
        (l) => l.matched_location_id
      )
    )
  );
  if (ids.length === 0) return "";
  const { data: locs } = await db
    .from("attendance_locations" as never)
    .select("id, name")
    .in("id", ids);
  const branchByLoc = new Map(
    ((locs ?? []) as unknown as { id: string; name: string }[]).map((l) => [
      l.id,
      branchFromLocationName(l.name),
    ])
  );
  const count = new Map<string, number>();
  for (const l of (logs ?? []) as unknown as { matched_location_id: string }[]) {
    const b = branchByLoc.get(l.matched_location_id);
    if (!b || (allowed && !allowed.includes(b))) continue;
    count.set(b, (count.get(b) ?? 0) + 1);
  }
  const top = [...count.entries()].sort((a, b) => b[1] - a[1])[0];
  return top ? top[0] : "";
}

// ── Templates (admin) ─────────────────────────────────────────────────

export async function listContractTemplates(): Promise<EmploymentContractTemplate[]> {
  const gate = await requireAdmin();
  if (!gate.ok) return [];
  const db = adminClient();
  const { data } = await db
    .from("employment_contract_templates" as never)
    .select("*")
    .order("business_unit", { ascending: true });
  return (data ?? []) as unknown as EmploymentContractTemplate[];
}

export interface UpsertTemplateInput {
  businessUnit: string;
  title?: string;
  bodyMarkdown: string;
  kota?: string | null;
  employerName?: string | null;
  employerJabatan?: string | null;
  employerAlamat?: string | null;
  employerSignaturePath?: string | null;
}

export async function upsertContractTemplate(
  input: UpsertTemplateInput
): Promise<ActionResult<{ id: string }>> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  if (!input.businessUnit.trim())
    return { ok: false, error: "Business unit wajib" };
  if (!input.bodyMarkdown.trim())
    return { ok: false, error: "Isi badan kontrak wajib" };
  const db = adminClient();
  const payload: Record<string, unknown> = {
    business_unit: input.businessUnit.trim(),
    title: input.title?.trim() || "Perjanjian Kerja",
    body_markdown: input.bodyMarkdown,
    kota: input.kota?.trim() || null,
    employer_name: input.employerName?.trim() || null,
    employer_jabatan: input.employerJabatan?.trim() || null,
    employer_alamat: input.employerAlamat?.trim() || null,
  };
  if (input.employerSignaturePath !== undefined)
    payload.employer_signature_path = input.employerSignaturePath;

  // Upsert by unique business_unit.
  const { data: existing } = await db
    .from("employment_contract_templates" as never)
    .select("id")
    .eq("business_unit", input.businessUnit.trim())
    .maybeSingle();
  const existId = (existing as unknown as { id: string } | null)?.id;
  let id = existId;
  if (existId) {
    const { error } = await db
      .from("employment_contract_templates" as never)
      .update(payload as never)
      .eq("id", existId);
    if (error) return { ok: false, error: error.message };
  } else {
    const { data, error } = await db
      .from("employment_contract_templates" as never)
      .insert({ ...payload, created_by: gate.userId } as never)
      .select("id")
      .single();
    if (error || !data) return { ok: false, error: error?.message ?? "Gagal" };
    id = (data as unknown as { id: string }).id;
  }
  revalidateAll();
  return { ok: true, data: { id: id! } };
}

// ── Prefill (admin) ───────────────────────────────────────────────────

export interface ContractPrefill {
  fields: ContractFields;
  lampiran: ContractLampiran;
  businessUnit: string;
  hasTemplate: boolean;
}

export async function prefillContractFields(
  userId: string
): Promise<ActionResult<ContractPrefill>> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const db = adminClient();

  const { data: pRaw } = await db
    .from("profiles" as never)
    .select(
      "full_name, nik, place_of_birth, date_of_birth, domisili_alamat, position, job_role, business_unit, first_day_of_work"
    )
    .eq("id", userId)
    .maybeSingle();
  if (!pRaw) return { ok: false, error: "Karyawan tidak ditemukan" };
  const p = pRaw as unknown as Record<string, string | null>;
  const bu = p.business_unit ?? "";

  const { data: ps } = await db
    .from("payslip_settings" as never)
    .select("monthly_fixed_amount")
    .eq("user_id", userId)
    .maybeSingle();
  const salary = Number(
    (ps as unknown as { monthly_fixed_amount?: number } | null)
      ?.monthly_fixed_amount ?? 0
  );

  const { data: tpl } = await db
    .from("employment_contract_templates" as never)
    .select("kota")
    .eq("business_unit", bu)
    .maybeSingle();
  const t = tpl as unknown as Record<string, string | null> | null;

  // Tanggal otomatis sesuai saat kontrak dibuat (WIB).
  const now = new Date();
  const wib = (opt: Intl.DateTimeFormatOptions) =>
    now.toLocaleDateString("id-ID", { timeZone: "Asia/Jakarta", ...opt });
  const yearNum = Number(
    now.toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta", year: "numeric" })
  );

  // Nomor kontrak otomatis: urut per BU per tahun (nomor tertinggi + 1).
  const nomor = String(await nextContractSeq(db, bu, yearNum)).padStart(3, "0");

  // job_role = nama jabatan menurut SOP ("Staf Depan & Koordinator Toko");
  // position adalah teks bebas lama ("Cake Decorator Pare").
  const jabatan = p.job_role || p.position || "";
  // Profil tidak punya kolom cabang. Cabang ditebak dari nama jabatan bila
  // menyebut cabang; selain itu dikosongkan agar admin memilih (jangan isi
  // nama unit, nanti kalimat kontrak jadi "Haengbocake Haengbocake").
  const cabang =
    inferBranchFromText(`${p.position ?? ""} ${p.job_role ?? ""}`) ||
    (await inferBranchFromAttendance(db, userId, bu));
  const fields: ContractFields = {
    nomor,
    hari: wib({ weekday: "long" }),
    tanggal: wib({ day: "numeric" }),
    bulan: wib({ month: "long" }),
    tahun: String(yearNum),
    kota: t?.kota ?? "",
    pemberi_nama: EMPLOYER.name,
    pemberi_jabatan: EMPLOYER.jabatan,
    pemberi_alamat: EMPLOYER.alamat,
    // Identitas pribadi dikosongkan — karyawan yang mengisi saat tanda
    // tangan (auto-prefill dari profil di sisi karyawan).
    nama: "",
    nik: "",
    tempat_lahir: "",
    tgl_lahir: "",
    alamat: "",
    jabatan,
    cabang,
    tgl_mulai: formatTanggalID(p.first_day_of_work),
    tgl_berakhir: "",
    // Disimpan sebagai digit polos (tanpa pemisah ribuan) agar konsisten dengan
    // form batch & mudah diedit. Pemformatan "Rp 3.701.709" dilakukan saat terbit
    // (normalizeGajiFields) sehingga PDF selalu rapi.
    gaji_nominal: salary > 0 ? String(salary) : "",
    gaji_terbilang: salary > 0 ? terbilang(salary) : "",
    komponen_upah: "gaji pokok",
    periode_bayar: "bulanan",
    tgl_bayar: TGL_BAYAR_DEFAULT,
    cara_bayar: "transfer ke rekening Karyawan",
  };
  const lampiran = emptyLampiran();
  lampiran.nama = p.full_name ?? "";
  lampiran.posisi = jabatan;
  lampiran.cabang = cabang;

  return {
    ok: true,
    data: { fields, lampiran, businessUnit: bu, hasTemplate: !!t },
  };
}

/** Nomor kontrak urut berikutnya untuk satu BU (preview di form duplikat). */
export async function getNextContractNumber(
  businessUnit: string
): Promise<string> {
  const gate = await requireAdmin();
  if (!gate.ok || !businessUnit.trim()) return "";
  const db = adminClient();
  const yearNum = Number(
    new Date().toLocaleDateString("en-CA", {
      timeZone: "Asia/Jakarta",
      year: "numeric",
    })
  );
  return String(await nextContractSeq(db, businessUnit.trim(), yearNum)).padStart(3, "0");
}

// ── Contracts list (admin) ────────────────────────────────────────────

export interface ContractListRow extends EmploymentContract {
  employee_name: string;
}

export async function listEmploymentContracts(): Promise<ContractListRow[]> {
  const gate = await requireAdmin();
  if (!gate.ok) return [];
  const db = adminClient();
  const { data } = await db
    .from("employment_contracts" as never)
    .select("*")
    .order("created_at", { ascending: false });
  const rows = (data ?? []) as unknown as EmploymentContract[];
  if (rows.length === 0) return [];
  const ids = Array.from(new Set(rows.map((r) => r.user_id)));
  const { data: profs } = await db
    .from("profiles" as never)
    .select("id, full_name")
    .in("id", ids);
  const nameById = new Map(
    ((profs ?? []) as unknown as { id: string; full_name: string }[]).map(
      (p) => [p.id, p.full_name]
    )
  );
  return rows.map((r) => ({
    ...r,
    employee_name: nameById.get(r.user_id) ?? "—",
  }));
}

// ── Issue (admin) ─────────────────────────────────────────────────────

export interface IssueContractInput {
  userId: string;
  fields: ContractFields;
  lampiran: ContractLampiran;
  contractNumber?: string | null;
  notifyPush?: boolean;
}

export async function issueEmploymentContract(
  input: IssueContractInput
): Promise<ActionResult<{ contractId: string }>> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const db = adminClient();

  const { data: pRaw } = await db
    .from("profiles" as never)
    .select("business_unit, whatsapp_number, full_name")
    .eq("id", input.userId)
    .maybeSingle();
  if (!pRaw) return { ok: false, error: "Karyawan tidak ditemukan" };
  const prof = pRaw as unknown as {
    business_unit: string | null;
    whatsapp_number: string | null;
    full_name: string | null;
  };
  const bu = prof.business_unit ?? "";

  const { data: tplRaw } = await db
    .from("employment_contract_templates" as never)
    .select("*")
    .eq("business_unit", bu)
    .maybeSingle();
  const tpl = tplRaw as unknown as EmploymentContractTemplate | null;
  if (!tpl)
    return {
      ok: false,
      error: `Belum ada template kontrak untuk business unit "${bu}". Buat dulu di tab Template.`,
    };

  // Nomor SELALU di-generate otomatis & urut (per BU per tahun) supaya tidak
  // pernah bentrok — mis. saat menduplikasi kontrak lama.
  const yearNum = Number(
    new Date().toLocaleDateString("en-CA", {
      timeZone: "Asia/Jakarta",
      year: "numeric",
    })
  );
  const nomor = String(await nextContractSeq(db, bu, yearNum)).padStart(3, "0");
  const fields: ContractFields = normalizeGajiFields({ ...input.fields, nomor });

  const { data, error } = await db
    .from("employment_contracts" as never)
    .insert({
      user_id: input.userId,
      template_id: tpl.id,
      business_unit: bu,
      contract_number: nomor,
      status: "pending_signature",
      body_markdown: tpl.body_markdown,
      kota: tpl.kota,
      employer_name: EMPLOYER.name,
      employer_jabatan: EMPLOYER.jabatan,
      employer_alamat: EMPLOYER.alamat,
      employer_signature_path: tpl.employer_signature_path,
      fields,
      lampiran: input.lampiran,
      created_by: gate.userId,
    } as never)
    .select("id")
    .single();
  if (error || !data) return { ok: false, error: error?.message ?? "Gagal terbit" };
  const contractId = (data as unknown as { id: string }).id;

  if (input.notifyPush) {
    void sendPushToUser(input.userId, {
      title: "Kontrak kerja siap ditandatangani",
      body: "Buka menu Kontrak Kerja untuk membaca & menandatanganinya.",
      url: "/kontrak",
    }).catch(() => {});
  }

  revalidateAll();
  return { ok: true, data: { contractId } };
}

// ── Bulk issue (admin) ────────────────────────────────────────────────

function gajiParts(v: string | number): { nominal: string; terbilang: string } {
  const n =
    typeof v === "number"
      ? Math.floor(v)
      : parseInt(String(v).replace(/[^\d]/g, ""), 10);
  if (!Number.isFinite(n) || n <= 0) return { nominal: "", terbilang: "" };
  return { nominal: n.toLocaleString("id-ID"), terbilang: terbilang(n) };
}

/**
 * Pastikan `gaji_nominal` tersimpan dengan pemisah ribuan ("3.701.709") dan
 * `gaji_terbilang` selalu sinkron dengan angkanya — apa pun format input admin
 * (polos / berpemisah). Dipakai saat terbit & update supaya PDF selalu rapi
 * sesuai kaidah penulisan rupiah, dan konsisten antara terbitkan satuan & batch.
 */
function normalizeGajiFields(fields: ContractFields): ContractFields {
  const raw = (fields.gaji_nominal ?? "").toString().replace(/[^\d]/g, "");
  if (!raw) return fields;
  const { nominal, terbilang: tb } = gajiParts(raw);
  if (!nominal) return fields;
  return { ...fields, gaji_nominal: nominal, gaji_terbilang: tb };
}

export interface BulkContractCommon {
  jabatan?: string;
  tgl_mulai?: string;
  kota?: string;
  komponen_upah?: string;
  periode_bayar?: string;
  cara_bayar?: string;
}
export interface BulkContractRow {
  userId: string;
  cabang: string;
  gaji: string; // angka (boleh ada pemisah ribuan)
  tglBerakhir: string;
  /** Waktu kerja / shift — berbeda tiap karyawan (override lampiran.shift). */
  shift?: string;
  /** Jabatan per karyawan. Kosong → jabatan umum batch → jabatan di profil. */
  jabatan?: string;
}

/**
 * Terbitkan kontrak untuk BANYAK karyawan sekaligus dengan nomor urut
 * otomatis (lanjutan dari yang sudah ada, per BU per tahun). Yang berbeda
 * per karyawan: cabang penempatan, gaji (+terbilang otomatis), tanggal
 * berakhir. Sisanya (common) sama. Identitas pribadi tetap diisi karyawan
 * saat tanda tangan.
 */
export async function bulkIssueEmploymentContracts(input: {
  businessUnit: string;
  common: BulkContractCommon;
  /** Lampiran 1 (jobdesc) bersama untuk semua kontrak di batch ini. */
  lampiran?: ContractLampiran;
  rows: BulkContractRow[];
  notifyPush?: boolean;
}): Promise<ActionResult<{ issued: number }>> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const bu = input.businessUnit.trim();
  if (!bu) return { ok: false, error: "Business unit wajib" };
  const rows = input.rows.filter((r) => r.userId);
  if (rows.length === 0) return { ok: false, error: "Tidak ada karyawan dipilih" };

  const db = adminClient();
  const { data: tplRaw } = await db
    .from("employment_contract_templates" as never)
    .select("*")
    .eq("business_unit", bu)
    .maybeSingle();
  const tpl = tplRaw as unknown as EmploymentContractTemplate | null;
  if (!tpl)
    return {
      ok: false,
      error: `Belum ada template kontrak untuk "${bu}". Buat dulu di tab Template.`,
    };

  // Tanggal otomatis + nomor urut (lanjut dari yang sudah ada tahun ini).
  const now = new Date();
  const wib = (opt: Intl.DateTimeFormatOptions) =>
    now.toLocaleDateString("id-ID", { timeZone: "Asia/Jakarta", ...opt });
  const yearNum = Number(
    now.toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta", year: "numeric" })
  );
  let seq = (await nextContractSeq(db, bu, yearNum)) - 1;

  const common = input.common;
  const dateBase = {
    hari: wib({ weekday: "long" }),
    tanggal: wib({ day: "numeric" }),
    bulan: wib({ month: "long" }),
    tahun: String(yearNum),
  };

  // Daftar nomor WA penerima (untuk notifikasi).
  const ids = rows.map((r) => r.userId);
  const { data: profsRaw } = await db
    .from("profiles" as never)
    .select("id, full_name, whatsapp_number, first_day_of_work, job_role, position")
    .in("id", ids);
  const profById = new Map(
    ((profsRaw ?? []) as unknown as {
      id: string;
      full_name: string | null;
      whatsapp_number: string | null;
      first_day_of_work: string | null;
      job_role: string | null;
      position: string | null;
    }[]).map((p) => [p.id, p])
  );

  const toInsert = rows.map((r) => {
    seq += 1;
    const nomor = String(seq).padStart(3, "0");
    const g = gajiParts(r.gaji);
    const fields: ContractFields = {
      nomor,
      ...dateBase,
      kota: common.kota?.trim() || tpl.kota || "",
      pemberi_nama: EMPLOYER.name,
      pemberi_jabatan: EMPLOYER.jabatan,
      pemberi_alamat: EMPLOYER.alamat,
      nama: "",
      nik: "",
      tempat_lahir: "",
      tgl_lahir: "",
      alamat: "",
      // Urutan: jabatan di baris → jabatan umum batch → profil (job_role dulu).
      jabatan:
        r.jabatan?.trim() ||
        common.jabatan?.trim() ||
        profById.get(r.userId)?.job_role ||
        profById.get(r.userId)?.position ||
        "",
      cabang: r.cabang.trim(),
      // Kosong di form = pakai tanggal mulai kerja di akun masing-masing.
      tgl_mulai:
        common.tgl_mulai?.trim() ||
        formatTanggalID(profById.get(r.userId)?.first_day_of_work),
      tgl_berakhir: r.tglBerakhir.trim(),
      gaji_nominal: g.nominal,
      gaji_terbilang: g.terbilang,
      komponen_upah: common.komponen_upah?.trim() || "gaji pokok",
      periode_bayar: common.periode_bayar?.trim() || "bulanan",
      tgl_bayar: TGL_BAYAR_DEFAULT,
      cara_bayar: common.cara_bayar?.trim() || "transfer ke rekening Karyawan",
    };
    return {
      user_id: r.userId,
      template_id: tpl.id,
      business_unit: bu,
      contract_number: nomor,
      status: "pending_signature",
      body_markdown: tpl.body_markdown,
      kota: fields.kota,
      employer_name: EMPLOYER.name,
      employer_jabatan: EMPLOYER.jabatan,
      employer_alamat: EMPLOYER.alamat,
      employer_signature_path: tpl.employer_signature_path,
      fields,
      // Lampiran bersama, KECUALI shift yang berbeda tiap karyawan.
      lampiran: {
        ...(input.lampiran ?? emptyLampiran()),
        shift: r.shift?.trim()
          ? [r.shift.trim()]
          : input.lampiran?.shift ?? [""],
      },
      created_by: gate.userId,
    };
  });

  const { error } = await db
    .from("employment_contracts" as never)
    .insert(toInsert as never);
  if (error) return { ok: false, error: error.message };

  if (input.notifyPush) {
    for (const r of rows) {
      if (!profById.get(r.userId)) continue;
      void sendPushToUser(r.userId, {
        title: "Kontrak kerja siap ditandatangani",
        body: "Buka menu Kontrak Kerja untuk membaca & menandatanganinya.",
        url: "/kontrak",
      }).catch(() => {});
    }
  }

  revalidateAll();
  return { ok: true, data: { issued: toInsert.length } };
}

export async function updateEmploymentContract(
  id: string,
  patch: {
    fields?: ContractFields;
    lampiran?: ContractLampiran;
    status?: EmploymentContractStatus;
  }
): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const db = adminClient();
  const upd: Record<string, unknown> = {};
  if (patch.fields) {
    // Nomor surat dibuat otomatis dan TIDAK boleh diubah dari form (mencegah
    // nomor kembar): pertahankan nomor yang sudah tersimpan.
    const { data: cur } = await db
      .from("employment_contracts" as never)
      .select("fields")
      .eq("id", id)
      .maybeSingle();
    const curNomor = (cur as unknown as { fields: ContractFields | null } | null)
      ?.fields?.nomor;
    upd.fields = normalizeGajiFields({
      ...patch.fields,
      nomor: curNomor ?? patch.fields.nomor,
    });
  }
  if (patch.lampiran) upd.lampiran = patch.lampiran;
  if (patch.status) upd.status = patch.status;
  if (Object.keys(upd).length === 0) return { ok: true };
  const { error } = await db
    .from("employment_contracts" as never)
    .update(upd as never)
    .eq("id", id);
  if (error) return { ok: false, error: error.message };
  revalidateAll();
  return { ok: true };
}

/**
 * Arsipkan / kembalikan kontrak. Hanya mengisi `archived_at` (tampilan daftar
 * admin): status tanda tangan, versi, isi, PDF, nomor surat, dan sisi karyawan
 * TIDAK disentuh — kontrak tetap utuh dan bisa dikembalikan kapan saja.
 */
export async function setEmploymentContractArchived(
  id: string,
  archived: boolean
): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  if (!id) return { ok: false, error: "Kontrak tidak dikenal" };
  const db = adminClient();
  const { data, error } = await db
    .from("employment_contracts" as never)
    .update({ archived_at: archived ? new Date().toISOString() : null } as never)
    .eq("id", id)
    .select("id");
  if (error) return { ok: false, error: error.message };
  if (!data || (data as unknown[]).length === 0)
    return { ok: false, error: "Kontrak tidak ditemukan" };
  revalidateAll();
  return { ok: true };
}

export async function deleteEmploymentContract(id: string): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const db = adminClient();
  // Berkas milik kontrak (foto KTP, tanda tangan, PDF, termasuk unggahan yatim
  // yang tak pernah terpakai) ada di folder `{id}/`. Catat daftarnya sebelum
  // baris dihapus, lalu hapus setelahnya: data pribadi tidak boleh tersisa
  // tanpa pemilik setelah kontraknya dihapus (Pasal 13).
  const { data: files } = await db.storage
    .from("employment-contracts")
    .list(id, { limit: 1000 });
  const { error } = await db
    .from("employment_contracts" as never)
    .delete()
    .eq("id", id);
  if (error) return { ok: false, error: error.message };
  const paths = (files ?? []).map((f) => `${id}/${f.name}`);
  if (paths.length > 0) {
    const { error: rmErr } = await db.storage
      .from("employment-contracts")
      .remove(paths);
    if (rmErr) console.error("[contract] gagal hapus berkas", id, rmErr.message);
  }
  revalidateAll();
  return { ok: true };
}

/**
 * Akhiri hubungan kerja pada kontrak yang sudah ditandatangani: mencatat alasan
 * (resign/PHK/lainnya), tanggal efektif, dan untuk resign tanggal
 * pemberitahuan tertulis (dasar hitung 30 hari → denda). Status menjadi
 * "terminated". Batas larangan usaha sejenis dan denda dihitung dari data ini
 * (lib/employment-contracts/ending.ts).
 */
export async function endEmploymentContract(input: {
  id: string;
  reason: EndReason;
  /** YYYY-MM-DD */
  endedAt: string;
  /** YYYY-MM-DD; wajib untuk resign. */
  resignNoticeAt?: string | null;
  note?: string;
}): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  if (!isIsoDate(input.endedAt))
    return { ok: false, error: "Tanggal berakhir tidak valid" };
  const notice = input.resignNoticeAt || null;
  if (input.reason === "resign") {
    if (!isIsoDate(notice))
      return { ok: false, error: "Tanggal pemberitahuan resign wajib diisi" };
    if (notice > input.endedAt)
      return {
        ok: false,
        error: "Tanggal pemberitahuan tidak boleh setelah tanggal berakhir",
      };
  }
  const db = adminClient();
  const { data: cRaw } = await db
    .from("employment_contracts" as never)
    .select("status")
    .eq("id", input.id)
    .maybeSingle();
  const status = (cRaw as unknown as { status: EmploymentContractStatus } | null)
    ?.status;
  if (!status) return { ok: false, error: "Kontrak tidak ditemukan" };
  if (status !== "signed")
    return { ok: false, error: "Hanya kontrak yang sudah ditandatangani yang diakhiri di sini" };
  const { error } = await db
    .from("employment_contracts" as never)
    .update({
      status: "terminated",
      ended_at: input.endedAt,
      end_reason: input.reason,
      resign_notice_at: input.reason === "resign" ? notice : null,
      end_note: input.note?.trim() || null,
    } as never)
    .eq("id", input.id);
  if (error) return { ok: false, error: error.message };
  revalidateAll();
  return { ok: true };
}

// ── Employee read + gate ──────────────────────────────────────────────

export async function getMyContract(): Promise<EmploymentContract | null> {
  const user = await getCurrentUser();
  if (!user) return null;
  const db = adminClient();
  const { data } = await db
    .from("employment_contracts" as never)
    .select("*")
    .eq("user_id", user.id)
    .in("status", ["pending_signature", "signed"])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data as unknown as EmploymentContract | null) ?? null;
}

/**
 * Auto-prefill identitas pribadi untuk form tanda tangan karyawan — diambil
 * dari profil sendiri (yang sudah tersedia). Karyawan tetap wajib melengkapi
 * yang kosong sebelum menandatangani.
 */
export async function getContractSignerPrefill(): Promise<ContractSignerIdentity> {
  const empty: ContractSignerIdentity = {
    nama: "",
    nik: "",
    tempat_lahir: "",
    tgl_lahir: "",
    alamat: "",
  };
  const user = await getCurrentUser();
  if (!user) return empty;
  const db = adminClient();
  const { data } = await db
    .from("profiles" as never)
    .select("full_name, nik, place_of_birth, date_of_birth, domisili_alamat")
    .eq("id", user.id)
    .maybeSingle();
  const p = data as unknown as Record<string, string | null> | null;
  if (!p) return empty;
  return {
    nama: p.full_name ?? "",
    nik: p.nik ?? "",
    tempat_lahir: p.place_of_birth ?? "",
    tgl_lahir: formatTanggalID(p.date_of_birth),
    alamat: p.domisili_alamat ?? "",
  };
}

/**
 * Kontrak yang butuh (tanda tangan / tanda tangan ulang) oleh karyawan —
 * dipakai kartu dashboard. Mengembalikan `isUpdate` (true = sudah TTD versi
 * lama, ada revisi baru) + `updateNote` supaya kartu bisa menjelaskan
 * perubahannya.
 */
export async function getMyPendingContract(): Promise<{
  id: string;
  isUpdate: boolean;
  updateNote: string | null;
} | null> {
  const user = await getCurrentUser();
  if (!user) return null;
  const db = adminClient();
  const { data } = await db
    .from("employment_contracts" as never)
    .select("id, status, version, signed_version, update_note")
    .eq("user_id", user.id)
    .in("status", ["pending_signature", "signed"])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const c = data as unknown as {
    id: string;
    status: EmploymentContractStatus;
    version: number | null;
    signed_version: number | null;
    update_note: string | null;
  } | null;
  if (!c || !contractNeedsSignature(c)) return null;
  return {
    id: c.id,
    isUpdate: c.status === "signed",
    updateNote: c.update_note,
  };
}

// ── Storage helpers ───────────────────────────────────────────────────

async function pathToDataUrl(
  db: ReturnType<typeof adminClient>,
  path: string | null
): Promise<string | null> {
  if (!path) return null;
  const { data, error } = await db.storage
    .from("employment-contracts")
    .download(path);
  if (error || !data) return null;
  const buf = Buffer.from(await data.arrayBuffer());
  return `data:image/png;base64,${buf.toString("base64")}`;
}

/**
 * Tanda tangan PIHAK PERTAMA (Pemberi Kerja). Prioritas: gambar yang diunggah
 * lewat panel template (storage); kalau tidak ada, file bawaan di
 * `public/signatures/Sign_Avenzoar_Transparant.png`.
 *
 * Dulu urutannya TERBALIK (file bawaan menang), sehingga unggahan di panel
 * tidak pernah berpengaruh — panel terlihat "tersimpan" tapi PDF tetap
 * memakai file bawaan. Kini unggahan menang; tanpa unggahan perilakunya sama
 * persis dengan sebelumnya (semua kontrak lama memakai file bawaan).
 */
const EMPLOYER_SIG_FILE = join(
  process.cwd(),
  "public",
  "signatures",
  "Sign_Avenzoar_Transparant.png"
);
async function employerSignatureDataUrl(
  db: ReturnType<typeof adminClient>,
  storagePath: string | null
): Promise<string | null> {
  const uploaded = await pathToDataUrl(db, storagePath);
  if (uploaded) return uploaded;
  try {
    const buf = await readFile(EMPLOYER_SIG_FILE);
    return `data:image/png;base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

/** Tanda tangan Pemberi Kerja yang BENAR-BENAR dipakai di PDF kontrak sebuah BU. */
export interface EmployerSignatureStatus {
  /** upload = diunggah lewat panel; bundled = file bawaan sistem; none = kosong. */
  source: "upload" | "bundled" | "none";
  /** URL gambar untuk pratinjau (signed URL 1 jam / path statis); null bila none. */
  previewUrl: string | null;
}

/**
 * Status tanda tangan Pemberi Kerja per business unit, dihitung dengan aturan
 * yang sama dengan `employerSignatureDataUrl` — supaya panel admin menampilkan
 * kondisi sebenarnya (sebelumnya hanya memeriksa kolom path di template, yang
 * kosong walau PDF sudah memakai file bawaan → "Belum ada tanda tangan" palsu).
 */
export async function getEmployerSignatureStatus(): Promise<
  Record<string, EmployerSignatureStatus>
> {
  const gate = await requireAdmin();
  if (!gate.ok) return {};
  const db = adminClient();
  const { data } = await db
    .from("employment_contract_templates" as never)
    .select("business_unit, employer_signature_path");
  const rows = (data ?? []) as unknown as Array<{
    business_unit: string;
    employer_signature_path: string | null;
  }>;

  let bundled = false;
  try {
    await access(EMPLOYER_SIG_FILE);
    bundled = true;
  } catch {
    bundled = false;
  }

  const out: Record<string, EmployerSignatureStatus> = {};
  for (const r of rows) {
    if (r.employer_signature_path) {
      const { data: signed } = await db.storage
        .from("employment-contracts")
        .createSignedUrl(r.employer_signature_path, 3600);
      if (signed?.signedUrl) {
        out[r.business_unit] = { source: "upload", previewUrl: signed.signedUrl };
        continue;
      }
    }
    out[r.business_unit] = bundled
      ? { source: "bundled", previewUrl: "/signatures/Sign_Avenzoar_Transparant.png" }
      : { source: "none", previewUrl: null };
  }
  return out;
}

/** Signed URL untuk objek di bucket (PDF / tanda tangan). */
export async function getContractSignedUrl(
  contractId: string,
  which: "pdf" | "employee" | "employer"
): Promise<ActionResult<{ url: string }>> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, error: "Not signed in" };
  const db = adminClient();
  const { data: cRaw } = await db
    .from("employment_contracts" as never)
    .select("user_id, signed_pdf_path, employee_signature_path, employer_signature_path")
    .eq("id", contractId)
    .maybeSingle();
  const c = cRaw as unknown as {
    user_id: string;
    signed_pdf_path: string | null;
    employee_signature_path: string | null;
    employer_signature_path: string | null;
  } | null;
  if (!c) return { ok: false, error: "Kontrak tidak ditemukan" };
  const gate = await requireSelfOrAdmin(c.user_id);
  if (!gate.ok) return { ok: false, error: gate.error };
  const path =
    which === "pdf"
      ? c.signed_pdf_path
      : which === "employee"
        ? c.employee_signature_path
        : c.employer_signature_path;
  if (!path) return { ok: false, error: "File tidak ada" };
  const { data, error } = await db.storage
    .from("employment-contracts")
    .createSignedUrl(path, 3600);
  if (error || !data) return { ok: false, error: error?.message ?? "Gagal sign URL" };
  return { ok: true, data: { url: data.signedUrl } };
}

/** Data untuk render PDF di klien (preview): badan + data URL tanda tangan. */
export interface ContractRenderData {
  bodyMarkdown: string;
  fields: ContractFields;
  lampiran: ContractLampiran;
  employerName: string;
  employerRole: string;
  employeeName: string;
  employeeNik: string | null;
  signedAt: string | null;
  employerSignatureDataUrl: string | null;
  employeeSignatureDataUrl: string | null;
}

export async function getContractRenderData(
  contractId: string
): Promise<ActionResult<ContractRenderData>> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, error: "Not signed in" };
  const db = adminClient();
  const { data: cRaw } = await db
    .from("employment_contracts" as never)
    .select("*")
    .eq("id", contractId)
    .maybeSingle();
  const c = cRaw as unknown as EmploymentContract | null;
  if (!c) return { ok: false, error: "Kontrak tidak ditemukan" };
  const gate = await requireSelfOrAdmin(c.user_id);
  if (!gate.ok) return { ok: false, error: gate.error };

  const [employerUrl, employeeUrl] = await Promise.all([
    employerSignatureDataUrl(db, c.employer_signature_path),
    pathToDataUrl(db, c.employee_signature_path),
  ]);
  return {
    ok: true,
    data: {
      bodyMarkdown: c.body_markdown,
      fields: c.fields ?? {},
      lampiran: c.lampiran ?? emptyLampiran(),
      employerName: c.employer_name ?? c.fields?.pemberi_nama ?? "",
      employerRole: c.employer_jabatan ?? c.fields?.pemberi_jabatan ?? "",
      employeeName: c.employee_signer_name ?? c.fields?.nama ?? "",
      employeeNik: c.employee_signer_nik ?? c.fields?.nik ?? null,
      signedAt: c.employee_signed_at,
      employerSignatureDataUrl: employerUrl,
      employeeSignatureDataUrl: employeeUrl,
    },
  };
}

// ── Sign (employee) ───────────────────────────────────────────────────

export async function signEmploymentContract(input: {
  contractId: string;
  signaturePath: string;
  /** Foto KTP (hasil upload kind=ktp). Wajib, kecuali kontrak sudah punya fotonya (TTD ulang). */
  ktpPath?: string | null;
  identity: ContractSignerIdentity;
  consent: boolean;
}): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, error: "Not signed in" };
  if (!input.consent)
    return { ok: false, error: "Centang persetujuan terlebih dahulu" };
  if (!input.signaturePath)
    return { ok: false, error: "Tanda tangan wajib" };

  // Identitas pribadi WAJIB lengkap.
  const id = {
    nama: input.identity.nama?.trim() ?? "",
    nik: input.identity.nik?.trim() ?? "",
    tempat_lahir: input.identity.tempat_lahir?.trim() ?? "",
    tgl_lahir: input.identity.tgl_lahir?.trim() ?? "",
    alamat: input.identity.alamat?.trim() ?? "",
  };
  const LABELS: Record<keyof typeof id, string> = {
    nama: "Nama lengkap",
    nik: "NIK",
    tempat_lahir: "Tempat lahir",
    tgl_lahir: "Tanggal lahir",
    alamat: "Alamat",
  };
  for (const k of Object.keys(id) as (keyof typeof id)[]) {
    if (!id[k]) return { ok: false, error: `${LABELS[k]} wajib diisi` };
  }
  // Format seragam di dokumen: "20 September 1999".
  if (!isValidTanggalLahir(id.tgl_lahir))
    return {
      ok: false,
      error: "Tanggal lahir tidak valid — pilih tanggal, bulan, dan tahun",
    };

  const db = adminClient();
  const { data: cRaw } = await db
    .from("employment_contracts" as never)
    .select("*")
    .eq("id", input.contractId)
    .maybeSingle();
  const c = cRaw as unknown as EmploymentContract | null;
  if (!c) return { ok: false, error: "Kontrak tidak ditemukan" };
  if (c.user_id !== user.id) return { ok: false, error: "Forbidden" };
  // Boleh tanda tangan bila belum pernah (pending) ATAU sudah TTD versi lama
  // dan ada versi baru (update). Tolak bila sudah TTD versi terbaru / tidak aktif.
  if (!contractNeedsSignature(c))
    return { ok: false, error: "Kontrak sudah ditandatangani / tidak aktif" };
  if (!input.signaturePath.startsWith(`${input.contractId}/employee-signature-`))
    return { ok: false, error: "Tanda tangan tidak valid" };
  const currentVersion = c.version ?? 1;

  // Foto KTP wajib. Path harus milik kontrak ini (hasil upload kind=ktp).
  const ktpPath = input.ktpPath?.trim() || null;
  if (ktpPath && !ktpPath.startsWith(`${input.contractId}/ktp-`))
    return { ok: false, error: "Foto KTP tidak valid" };
  if (!ktpPath && !c.ktp_photo_path)
    return { ok: false, error: "Foto KTP wajib diunggah" };

  const h = await headers();
  const ua = h.get("user-agent")?.slice(0, 400) ?? null;
  const ip =
    h.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    h.get("x-real-ip") ??
    null;
  const nowIso = new Date().toISOString();

  // Gabungkan identitas yang diisi karyawan ke fields (dipakai badan PDF).
  const mergedFields: ContractFields = { ...(c.fields ?? {}), ...id };

  // 1. Set identitas + tanda tangan + audit → status signed.
  const { error: updErr } = await db
    .from("employment_contracts" as never)
    .update({
      fields: mergedFields,
      employee_signature_path: input.signaturePath,
      employee_signed_at: nowIso,
      employee_signer_name: id.nama,
      employee_signer_nik: id.nik,
      ...(ktpPath ? { ktp_photo_path: ktpPath } : {}),
      consent_ip: ip,
      consent_user_agent: ua,
      status: "signed",
      // Tandai versi yang ditandatangani = versi isi saat ini. Kalau nanti
      // isi direvisi (version naik), signed_version < version → perlu TTD ulang.
      signed_version: currentVersion,
    } as never)
    .eq("id", input.contractId);
  if (updErr) return { ok: false, error: updErr.message };

  // 2. Bekukan PDF immutable (best-effort — kegagalan tidak meng-undo TTD;
  //    PDF bisa diregenerasi dari data tersimpan).
  try {
    const [employerUrl, employeeUrl] = await Promise.all([
      employerSignatureDataUrl(db, c.employer_signature_path),
      pathToDataUrl(db, input.signaturePath),
    ]);
    const { renderToBuffer } = await import("@react-pdf/renderer");
    const { ContractPdfDocument } = await import(
      "@/components/employment-contracts/ContractPdfDocument"
    );
    const element = createElement(ContractPdfDocument, {
      bodyMarkdown: c.body_markdown,
      fields: mergedFields,
      lampiran: c.lampiran ?? emptyLampiran(),
      employerName: c.employer_name ?? c.fields?.pemberi_nama ?? "",
      employerRole: c.employer_jabatan ?? "",
      employeeName: id.nama,
      employeeNik: id.nik || null,
      signedAt: nowIso,
      employerSignatureDataUrl: employerUrl,
      employeeSignatureDataUrl: employeeUrl,
    });
    const buffer = await renderToBuffer(
      element as unknown as Parameters<typeof renderToBuffer>[0]
    );
    const pdfPath = `${input.contractId}/signed-${crypto.randomUUID()}.pdf`;
    await db.storage
      .from("employment-contracts")
      .upload(pdfPath, buffer, { contentType: "application/pdf", upsert: false });
    await db
      .from("employment_contracts" as never)
      .update({ signed_pdf_path: pdfPath } as never)
      .eq("id", input.contractId);
  } catch (e) {
    console.error("[contract] PDF freeze failed", e);
  }

  revalidateAll();
  return { ok: true };
}

/**
 * Signed URL foto KTP karyawan — HANYA admin (data identitas sensitif; tidak
 * ikut ke PDF kontrak dan tidak ditampilkan lagi ke karyawan setelah diunggah).
 */
export async function getContractKtpUrl(
  contractId: string
): Promise<ActionResult<{ url: string }>> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const db = adminClient();
  const { data: cRaw } = await db
    .from("employment_contracts" as never)
    .select("ktp_photo_path")
    .eq("id", contractId)
    .maybeSingle();
  const path = (cRaw as unknown as { ktp_photo_path: string | null } | null)
    ?.ktp_photo_path;
  if (!path) return { ok: false, error: "Belum ada foto KTP" };
  const { data, error } = await db.storage
    .from("employment-contracts")
    .createSignedUrl(path, 300);
  if (error || !data) return { ok: false, error: error?.message ?? "Gagal sign URL" };
  return { ok: true, data: { url: data.signedUrl } };
}

/**
 * Terbitkan REVISI kontrak: naikkan `version` sehingga karyawan yang sudah
 * menandatangani versi lama diminta tanda tangan ulang (`signed_version <
 * version` → state "update_required"), lengkap dengan ringkasan perubahan.
 * Opsional memuat ulang badan kontrak dari template BU saat ini.
 *
 * Isian (fields/lampiran) diubah lewat "Edit isian" untuk kontrak yang belum
 * ditandatangani; untuk kontrak yang sudah ditandatangani, perubahan isi
 * bersumber dari template terbaru lewat opsi di sini.
 */
export async function reviseEmploymentContract(input: {
  id: string;
  /** Ringkasan perubahan — ditampilkan ke karyawan. Wajib. */
  note: string;
  refreshFromTemplate: boolean;
  notify: boolean;
  /**
   * Perubahan isian karyawan yang ikut direvisi (mis. gaji naik, pindah
   * cabang). Hanya kunci di REVISABLE_FIELDS yang diterima; nilai kosong
   * diabaikan. Identitas pribadi dan nomor surat tidak bisa diubah di sini.
   */
  fieldsPatch?: Partial<Record<(typeof REVISABLE_FIELDS)[number], string>>;
}): Promise<ActionResult<{ version: number }>> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const note = input.note.trim();
  if (!note) return { ok: false, error: "Ringkasan perubahan wajib diisi" };
  const db = adminClient();

  const { data: cRaw } = await db
    .from("employment_contracts" as never)
    .select("user_id, status, version, business_unit, fields")
    .eq("id", input.id)
    .maybeSingle();
  const c = cRaw as unknown as {
    user_id: string;
    status: EmploymentContractStatus;
    version: number | null;
    business_unit: string;
    fields: ContractFields | null;
  } | null;
  if (!c) return { ok: false, error: "Kontrak tidak ditemukan" };
  if (c.status !== "signed" && c.status !== "pending_signature")
    return { ok: false, error: "Hanya kontrak aktif yang bisa direvisi" };

  const patch: Record<string, unknown> = {
    version: (c.version ?? 1) + 1,
    update_note: note,
  };
  // Perubahan isian (gaji, jabatan, cabang, …): whitelist + normalisasi gaji
  // (terbilang ikut dihitung ulang).
  if (input.fieldsPatch) {
    const merged: ContractFields = { ...(c.fields ?? {}) };
    for (const k of REVISABLE_FIELDS) {
      const v = input.fieldsPatch[k]?.trim();
      if (v) merged[k] = v;
    }
    patch.fields = normalizeGajiFields(merged);
  }
  if (input.refreshFromTemplate) {
    const { data: tplRaw } = await db
      .from("employment_contract_templates" as never)
      .select("body_markdown, employer_signature_path")
      .eq("business_unit", c.business_unit)
      .maybeSingle();
    const tpl = tplRaw as unknown as {
      body_markdown: string;
      employer_signature_path: string | null;
    } | null;
    if (!tpl)
      return { ok: false, error: `Template "${c.business_unit}" tidak ditemukan` };
    patch.body_markdown = tpl.body_markdown;
    patch.employer_signature_path = tpl.employer_signature_path;
  }

  const { error } = await db
    .from("employment_contracts" as never)
    .update(patch as never)
    .eq("id", input.id);
  if (error) return { ok: false, error: error.message };

  if (input.notify) {
    void sendPushToUser(c.user_id, {
      title: "Kontrak kerja diperbarui",
      body: "Ada perubahan pada kontrakmu. Buka menu Kontrak Kerja untuk membaca dan menandatangani ulang.",
      url: "/kontrak",
    }).catch(() => {});
  }

  revalidateAll();
  return { ok: true, data: { version: patch.version as number } };
}

/** Set tanda tangan Pemberi Kerja di template (sekali per BU). */
export async function setTemplateEmployerSignature(
  businessUnit: string,
  signaturePath: string
): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const db = adminClient();
  const { error } = await db
    .from("employment_contract_templates" as never)
    .update({ employer_signature_path: signaturePath } as never)
    .eq("business_unit", businessUnit);
  if (error) return { ok: false, error: error.message };
  revalidateAll();
  return { ok: true };
}
