"use client";

import React, { createContext, useContext, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Save, RotateCcw } from "lucide-react";
import {
  bulkUpsertPayslipSettings,
  saveDeliverables,
  updatePayslipManualEntries,
} from "@/lib/actions/payslip.actions";
import {
  updateExtraWorkLog,
  type ExtraWorkFormula,
} from "@/lib/actions/extra-work-kinds.actions";
import type {
  PayslipSettings,
  Payslip,
  PayslipDeliverable,
  PayslipBreakdown,
} from "@/lib/supabase/types";
import { formatRp } from "@/lib/cashflow/format";
import { ChevronDown, Plus, Trash2 } from "lucide-react";
import { PayslipBreakdownDetails } from "@/components/payslip/PayslipBreakdownDetails";
import { NetTotalBasis } from "@/components/payslip/NetTotalBasis";

type Basis = "presence" | "deliverables" | "both" | "fixed" | "daily";
type ExpectedDaysMode = "manual" | "weekly_pattern" | "none" | "paired_alternating";
type OvertimeMode =
  | "hourly_tiered"
  | "fixed_per_day"
  | "half_daily"
  | "hourly_tiered_reduced";

/** Pengali OT per jam untuk mode tiered: [jam pertama, jam berikutnya].
 *  null untuk mode non-tiered. */
function otHourlyMultipliers(mode: OvertimeMode): [number, number] | null {
  if (mode === "hourly_tiered") return [1.5, 2];
  if (mode === "hourly_tiered_reduced") return [1.2, 1.5];
  return null;
}
type LatePenaltyMode = "per_minutes" | "per_day" | "none";

interface ExtraWorkLogRow {
  id: string;
  user_id: string;
  date: string;
  kind: string;
  notes: string | null;
  formula_override: string | null;
  custom_rate_idr: number | null;
  multiplier_override: number | null;
}

export interface EmployeeRow {
  userId: string;
  fullName: string;
  businessUnit: string | null;
  settings: PayslipSettings | null;
  payslip: Payslip | null;
  deliverables: PayslipDeliverable[];
  extraWorkLogs: ExtraWorkLogRow[];
}

const FIELD_CLASS =
  "h-11 w-full min-w-0 rounded-lg border border-border bg-card px-3 text-sm text-foreground disabled:bg-muted disabled:text-muted-foreground";

/** Label di atas, kontrol di bawah. Semua bidang pengaturan memakai ini. */
function Field({
  label,
  help,
  children,
}: {
  label: string;
  help?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <label className="block min-w-0 space-y-1">
      <span className="block text-xs font-medium text-muted-foreground">{label}</span>
      {children}
      {help && <span className="block text-xs text-muted-foreground">{help}</span>}
    </label>
  );
}

function CheckField({
  label,
  help,
  checked,
  onChange,
}: {
  label: string;
  help?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="flex min-h-11 cursor-pointer items-start gap-3 py-1">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 size-5 shrink-0 cursor-pointer accent-primary"
      />
      <span className="min-w-0">
        <span className="block text-sm text-foreground">{label}</span>
        {help && <span className="block text-xs text-muted-foreground">{help}</span>}
      </span>
    </label>
  );
}

/** Tujuh tombol hari selebar wadah, tanpa gulir samping. */
function WeekdayPicker({
  selected,
  onToggle,
  toneFor,
}: {
  selected: number[];
  onToggle: (dow: number) => void;
  toneFor?: (dow: number) => string | undefined;
}) {
  return (
    <div className="grid grid-cols-7 gap-1">
      {WEEKDAY_LABELS.map((lbl, idx) => {
        const active = selected.includes(idx);
        return (
          <button
            key={idx}
            type="button"
            aria-pressed={active}
            onClick={() => onToggle(idx)}
            className={
              "h-11 min-w-0 cursor-pointer rounded-lg border text-xs font-semibold transition-colors " +
              (toneFor?.(idx) ??
                (active
                  ? "border-primary bg-primary/15 text-primary"
                  : "border-border text-muted-foreground hover:text-foreground"))
            }
          >
            {lbl}
          </button>
        );
      })}
    </div>
  );
}

/** Stable group order — null/empty BU di akhir. */
export function groupByBusinessUnit(
  rows: EmployeeRow[]
): Array<{ name: string; rows: EmployeeRow[] }> {
  const groups = new Map<string, EmployeeRow[]>();
  for (const r of rows) {
    const key = r.businessUnit?.trim() || "(tanpa unit)";
    const arr = groups.get(key) ?? [];
    arr.push(r);
    groups.set(key, arr);
  }
  const sorted = [...groups.entries()].sort(([a], [b]) => {
    if (a === "(tanpa unit)") return 1;
    if (b === "(tanpa unit)") return -1;
    return a.localeCompare(b);
  });
  return sorted.map(([name, rows]) => ({ name, rows }));
}

export interface ExtraWorkKindMeta {
  formulaKind: string;
  fixedRateIdr: number;
  dailyMultiplier: number;
}

export const KindsByNameContext = createContext<Record<string, ExtraWorkKindMeta>>({});

const WEEKDAY_LABELS = ["Min", "Sen", "Sel", "Rab", "Kam", "Jum", "Sab"];

const WEEK_MS_CLIENT = 7 * 24 * 60 * 60 * 1000;

/** First date on/after `anchor` on weekday `dow` — mirrors the server helper. */
function firstOccurrenceOnOrAfterClient(anchor: Date, dow: number): Date {
  const offset = (dow - anchor.getDay() + 7) % 7;
  const ref = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
  ref.setDate(ref.getDate() + offset);
  return ref;
}

/** True when `date` is a primary-owned occurrence relative to reference `ref`. */
function isPrimaryOccurrenceClient(date: Date, ref: Date): boolean {
  const idx = Math.round((date.getTime() - ref.getTime()) / WEEK_MS_CLIENT);
  return (((idx % 2) + 2) % 2) === 0;
}

/** First word of a name, for compact preview chips. */
function shortName(name: string): string {
  return name.trim().split(/\s+/)[0] || name;
}

/**
 * Client-side mirror of the server's paired_alternating computation, used to
 * preview the rotation + the auto-computed day count for the selected month.
 * Returns this member's total expected days and, per shared weekday, the
 * ordered sequence of who works each occurrence.
 */
function buildPairedPreview(opts: {
  month: number;
  year: number;
  myWeekdays: number[];
  partnerWeekdays: number[];
  primary: boolean;
  anchorIso: string;
  together: number[];
  myName: string;
  partnerName: string;
}): {
  myCount: number;
  lines: {
    label: string;
    mode: "gantian" | "bareng";
    count: number;
    seq: { name: string; mine: boolean }[];
  }[];
} {
  const { month, year, myWeekdays, partnerWeekdays, primary, anchorIso, together } =
    opts;
  const mine = new Set(myWeekdays);
  const partner = new Set(partnerWeekdays);
  const togetherSet = new Set(together);
  const shared = [...mine].filter((d) => partner.has(d)).sort((a, b) => a - b);
  const anchorDate = anchorIso
    ? new Date(`${anchorIso}T00:00:00`)
    : new Date(year, month - 1, 1);
  const refByDow = new Map<number, Date>();
  for (const dow of shared) {
    if (!togetherSet.has(dow))
      refByDow.set(dow, firstOccurrenceOnOrAfterClient(anchorDate, dow));
  }
  const daysInMonth = new Date(year, month, 0).getDate();
  const seqByDow = new Map<number, { name: string; mine: boolean }[]>();
  const countByDow = new Map<number, number>();
  let myCount = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    const date = new Date(year, month - 1, d);
    const dow = date.getDay();
    if (!mine.has(dow)) continue;
    if (partner.has(dow)) {
      countByDow.set(dow, (countByDow.get(dow) ?? 0) + 1);
      if (togetherSet.has(dow)) {
        myCount++; // "bareng" — both work it, always mine too.
      } else {
        const ref = refByDow.get(dow)!;
        const isMine = isPrimaryOccurrenceClient(date, ref) === primary;
        if (isMine) myCount++;
        const arr = seqByDow.get(dow) ?? [];
        arr.push({
          name: isMine ? shortName(opts.myName) : shortName(opts.partnerName),
          mine: isMine,
        });
        seqByDow.set(dow, arr);
      }
    } else {
      myCount++; // exclusive day
    }
  }
  return {
    myCount,
    lines: shared.map((dow) => ({
      label: WEEKDAY_LABELS[dow],
      mode: togetherSet.has(dow) ? ("bareng" as const) : ("gantian" as const),
      count: countByDow.get(dow) ?? 0,
      seq: seqByDow.get(dow) ?? [],
    })),
  };
}

const BASIS_LABEL: Record<Basis, string> = {
  presence: "Kehadiran",
  deliverables: "Deliverables",
  both: "Kehadiran + deliverables",
  fixed: "Gaji tetap",
  daily: "Gaji harian",
};

export function CompensationBasisSection({ rows }: { rows: EmployeeRow[] }) {
  type Draft = {
    salary?: string;
    basis?: Basis;
    attendance?: string;
    deliverables?: string;
  };
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  function effective(r: EmployeeRow) {
    const d = drafts[r.userId] ?? {};
    const basis = (d.basis ?? r.settings?.calculation_basis ?? "presence") as Basis;
    let attendance: string;
    let deliverables: string;
    if (basis === "presence") {
      attendance = "100";
      deliverables = "0";
    } else if (basis === "deliverables") {
      attendance = "0";
      deliverables = "100";
    } else if (basis === "fixed" || basis === "daily") {
      // Daily: bobot att/del tidak dipakai (gaji = tarif × hari hadir).
      attendance = "0";
      deliverables = "0";
    } else {
      attendance =
        d.attendance ?? String(r.settings?.attendance_weight_pct ?? 50);
      deliverables =
        d.deliverables ?? String(r.settings?.deliverables_weight_pct ?? 50);
    }
    return {
      salary: d.salary ?? String(Number(r.settings?.monthly_fixed_amount ?? 0)),
      basis,
      attendance,
      deliverables,
    };
  }

  const dirtyUserIds = useMemo(
    () =>
      Object.keys(drafts).filter((uid) => {
        const r = rows.find((x) => x.userId === uid);
        if (!r) return false;
        const eff = effective(r);
        const s = r.settings;
        if (Number(eff.salary) !== Number(s?.monthly_fixed_amount ?? 0))
          return true;
        if (eff.basis !== (s?.calculation_basis ?? "presence")) return true;
        if (eff.basis === "both") {
          if (Number(eff.attendance) !== Number(s?.attendance_weight_pct ?? 50))
            return true;
          if (
            Number(eff.deliverables) !== Number(s?.deliverables_weight_pct ?? 50)
          )
            return true;
        }
        return false;
      }),
    [drafts, rows]
  );

  function save() {
    const updates: Array<{ userId: string; fields: Partial<PayslipSettings> }> =
      [];
    for (const uid of dirtyUserIds) {
      const r = rows.find((x) => x.userId === uid);
      if (!r) continue;
      const eff = effective(r);
      const att = Number(eff.attendance);
      const del = Number(eff.deliverables);
      if (eff.basis === "both" && att + del !== 100) {
        toast.error(
          `${r.fullName}: total bobot harus 100% (sekarang ${att + del}%)`
        );
        return;
      }
      updates.push({
        userId: uid,
        fields: {
          monthly_fixed_amount: Number(eff.salary),
          calculation_basis: eff.basis,
          attendance_weight_pct: att,
          deliverables_weight_pct: del,
        },
      });
    }
    if (updates.length === 0) return;
    startTransition(async () => {
      const res = await bulkUpsertPayslipSettings(updates);
      if (res.error) {
        toast.error(res.error);
        return;
      }
      toast.success(`${res.updatedCount} karyawan ter-update`);
      setDrafts({});
      router.refresh();
    });
  }

  const r = rows[0];
  const eff = effective(r);
  const patch = (next: Draft) =>
    setDrafts((d) => ({ ...d, [r.userId]: { ...d[r.userId], ...next } }));

  return (
    <SectionCard
      title="Gaji pokok"
      summary={`${formatRp(Number(eff.salary))}${eff.basis === "daily" ? "/hari" : ""} · ${BASIS_LABEL[eff.basis]}`}
      dirtyCount={dirtyUserIds.length}
      pending={pending}
      onSave={save}
      onReset={() => setDrafts({})}
    >
      <Field
        label={eff.basis === "daily" ? "Tarif per hari (Rp)" : "Gaji pokok (Rp)"}
        help={formatRp(Number(eff.salary))}
      >
        <input
          type="number"
          inputMode="numeric"
          min={0}
          step={eff.basis === "daily" ? 5000 : 50000}
          value={eff.salary}
          onChange={(e) => patch({ salary: e.target.value })}
          className={FIELD_CLASS + " tabular-nums"}
        />
      </Field>
      <Field label="Dasar hitung">
        <select
          value={eff.basis}
          onChange={(e) => patch({ basis: e.target.value as Basis })}
          className={FIELD_CLASS}
        >
          {(Object.keys(BASIS_LABEL) as Basis[]).map((b) => (
            <option key={b} value={b}>
              {BASIS_LABEL[b]}
            </option>
          ))}
        </select>
      </Field>
      {eff.basis === "both" && (
        <div className="grid grid-cols-2 gap-2">
          <Field label="Bobot kehadiran (%)">
            <input
              type="number"
              min={0}
              max={100}
              value={eff.attendance}
              onChange={(e) => patch({ attendance: e.target.value })}
              className={FIELD_CLASS}
            />
          </Field>
          <Field label="Bobot deliverables (%)">
            <input
              type="number"
              min={0}
              max={100}
              value={eff.deliverables}
              onChange={(e) => patch({ deliverables: e.target.value })}
              className={FIELD_CLASS}
            />
          </Field>
        </div>
      )}
    </SectionCard>
  );
}

export function ExtraWorkSection({ rows }: { rows: EmployeeRow[] }) {
  const r = rows[0];
  const current = Number(r.settings?.extra_work_rate_idr ?? 0);
  const [draft, setDraft] = useState("");
  const [pending, startTransition] = useTransition();
  const router = useRouter();
  const dirty = draft !== "" && Number(draft) !== current;

  function save() {
    startTransition(async () => {
      const res = await bulkUpsertPayslipSettings([
        { userId: r.userId, fields: { extra_work_rate_idr: Number(draft) } },
      ]);
      if (res.error) {
        toast.error(res.error);
        return;
      }
      toast.success("Tarif kerja ekstra tersimpan");
      setDraft("");
      router.refresh();
    });
  }

  return (
    <SectionCard
      title="Tarif kerja ekstra"
      summary={formatRp(current)}
      dirtyCount={dirty ? 1 : 0}
      pending={pending}
      onSave={save}
      onReset={() => setDraft("")}
    >
      <Field label="Rupiah per entri">
        <input
          type="number"
          inputMode="numeric"
          min={0}
          step={5000}
          value={draft}
          placeholder={String(current)}
          onChange={(e) => setDraft(e.target.value)}
          className={FIELD_CLASS + " tabular-nums"}
        />
      </Field>
    </SectionCard>
  );
}


export function ExpectedDaysSection({
  userId,
  rows,
  month,
  year,
}: {
  userId: string;
  /** Semua karyawan: pola selang-seling butuh daftar pasangan. */
  rows: EmployeeRow[];
  month: number;
  year: number;
}) {
  type Draft = {
    mode?: ExpectedDaysMode;
    days?: string;
    weekdays?: number[];
    partnerUserId?: string | null;
    primary?: boolean;
    together?: number[];
  };
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  function effective(r: EmployeeRow) {
    const d = drafts[r.userId] ?? {};
    return {
      mode: (d.mode ?? r.settings?.expected_days_mode ?? "manual") as ExpectedDaysMode,
      days: d.days ?? String(r.settings?.expected_work_days ?? 22),
      weekdays: d.weekdays ?? r.settings?.expected_weekdays ?? [],
      partnerUserId:
        d.partnerUserId !== undefined
          ? d.partnerUserId
          : r.settings?.expected_pair_user_id ?? null,
      primary: d.primary ?? r.settings?.expected_pair_primary ?? false,
      together: d.together ?? r.settings?.expected_pair_together ?? [],
    };
  }

  const dirtyUserIds = useMemo(
    () =>
      Object.keys(drafts).filter((uid) => {
        const r = rows.find((x) => x.userId === uid);
        if (!r) return false;
        const eff = effective(r);
        const orig = r.settings;
        if (eff.mode !== (orig?.expected_days_mode ?? "manual")) return true;
        if (Number(eff.days) !== Number(orig?.expected_work_days ?? 22))
          return true;
        const origWd = orig?.expected_weekdays ?? [];
        if (
          eff.weekdays.length !== origWd.length ||
          eff.weekdays.some((d) => !origWd.includes(d))
        )
          return true;
        if (eff.partnerUserId !== (orig?.expected_pair_user_id ?? null))
          return true;
        if (eff.primary !== (orig?.expected_pair_primary ?? false)) return true;
        const origTog = orig?.expected_pair_together ?? [];
        if (
          eff.together.length !== origTog.length ||
          eff.together.some((d) => !origTog.includes(d))
        )
          return true;
        return false;
      }),
    [drafts, rows]
  );

  function save() {
    // Pairing writes BOTH members; collect explicit edits first, then fill in
    // the partner side without clobbering an explicit edit on that partner.
    const byUser = new Map<string, Partial<PayslipSettings>>();
    const explicit = new Set<string>();
    const derived: { userId: string; fields: Partial<PayslipSettings> }[] = [];
    const anchorDefault = `${year}-${String(month).padStart(2, "0")}-01`;

    for (const uid of dirtyUserIds) {
      const r = rows.find((x) => x.userId === uid)!;
      const eff = effective(r);
      explicit.add(uid);

      if (eff.mode === "paired_alternating") {
        const anchor = r.settings?.expected_pair_anchor ?? anchorDefault;
        const pr = eff.partnerUserId
          ? rows.find((x) => x.userId === eff.partnerUserId)
          : null;
        const pWeekdays = pr ? effective(pr).weekdays : [];
        // "bareng" days only make sense on shared weekdays — drop stale ones,
        // and store the SAME set on both members (it's a pair-level property).
        const sharedDays = new Set(
          eff.weekdays.filter((d) => pWeekdays.includes(d))
        );
        const together = [...eff.together].filter((d) => sharedDays.has(d)).sort();
        byUser.set(uid, {
          expected_days_mode: "paired_alternating",
          expected_weekdays: [...eff.weekdays].sort(),
          expected_pair_user_id: eff.partnerUserId ?? null,
          expected_pair_primary: eff.primary,
          expected_pair_anchor: anchor,
          expected_pair_together: together,
        });
        if (eff.partnerUserId) {
          derived.push({
            userId: eff.partnerUserId,
            fields: {
              expected_days_mode: "paired_alternating",
              expected_weekdays: [...pWeekdays].sort(),
              expected_pair_user_id: uid,
              expected_pair_primary: !eff.primary,
              expected_pair_anchor: anchor,
              expected_pair_together: together,
            },
          });
        }
      } else {
        const fields: Partial<PayslipSettings> = {
          expected_days_mode: eff.mode,
          expected_work_days: Number(eff.days),
          expected_weekdays: [...eff.weekdays].sort(),
        };
        // Switching away from a pairing: clear pair links on both sides.
        if (r.settings?.expected_days_mode === "paired_alternating") {
          fields.expected_pair_user_id = null;
          fields.expected_pair_primary = false;
          fields.expected_pair_together = [];
          const oldPartner = r.settings?.expected_pair_user_id;
          if (oldPartner) {
            derived.push({
              userId: oldPartner,
              fields: {
                expected_pair_user_id: null,
                expected_pair_primary: false,
                expected_pair_together: [],
              },
            });
          }
        }
        byUser.set(uid, fields);
      }
    }

    // Merge derived partner writes: explicit edits win on overlapping keys.
    for (const { userId, fields } of derived) {
      const cur = byUser.get(userId) ?? {};
      byUser.set(
        userId,
        explicit.has(userId) ? { ...fields, ...cur } : { ...cur, ...fields }
      );
    }

    const updates = [...byUser.entries()].map(([userId, fields]) => ({
      userId,
      fields,
    }));
    if (updates.length === 0) return;
    startTransition(async () => {
      const res = await bulkUpsertPayslipSettings(updates);
      if (res.error) {
        toast.error(res.error);
        return;
      }
      toast.success(`${res.updatedCount} karyawan ter-update`);
      setDrafts({});
      router.refresh();
    });
  }

  function toggleWeekday(uid: string, dow: number, current: number[]) {
    const next = current.includes(dow)
      ? current.filter((d) => d !== dow)
      : [...current, dow];
    setDrafts((d) => ({
      ...d,
      [uid]: { ...d[uid], weekdays: next },
    }));
  }

  // Toggle a shared weekday between "gantian" (alternate) and "bareng" (both
  // work it). Membership in `together` = bareng.
  function toggleTogether(uid: string, dow: number, current: number[]) {
    const next = current.includes(dow)
      ? current.filter((d) => d !== dow)
      : [...current, dow];
    setDrafts((d) => ({
      ...d,
      [uid]: { ...d[uid], together: next },
    }));
  }

  const r = rows.find((x) => x.userId === userId)!;
  const basis = r.settings?.calculation_basis;
  // Deliverables dan gaji tetap tidak menghitung kehadiran. Gaji harian tetap
  // memakai hari kerja sebagai kuota lembur hari ekstra.
  if (basis === "deliverables" || basis === "fixed") {
    return (
      <p className="rounded-lg border border-border bg-card px-3 py-3 text-xs text-muted-foreground">
        Hari kerja tidak dipakai untuk dasar hitung ini.
      </p>
    );
  }

  const eff = effective(r);
  const patch = (next: Draft) =>
    setDrafts((d) => ({ ...d, [r.userId]: { ...d[r.userId], ...next } }));
  const isPaired = eff.mode === "paired_alternating";
  const partnerRow = eff.partnerUserId
    ? rows.find((x) => x.userId === eff.partnerUserId)
    : null;
  const partnerWeekdays = partnerRow ? effective(partnerRow).weekdays : [];
  const sharedSet = new Set(eff.weekdays.filter((d) => partnerWeekdays.includes(d)));
  const togetherSet = new Set(eff.together.filter((d) => sharedSet.has(d)));
  const sharedDays = [...sharedSet].sort((a, b) => a - b);
  const preview =
    isPaired && partnerRow
      ? buildPairedPreview({
          month,
          year,
          myWeekdays: eff.weekdays,
          partnerWeekdays,
          primary: eff.primary,
          anchorIso:
            r.settings?.expected_pair_anchor ??
            `${year}-${String(month).padStart(2, "0")}-01`,
          together: eff.together,
          myName: r.fullName,
          partnerName: partnerRow.fullName,
        })
      : null;

  const weekdayNames =
    [...eff.weekdays]
      .sort((a, b) => a - b)
      .map((d) => WEEKDAY_LABELS[d])
      .join(", ") || "belum dipilih";
  const summary =
    eff.mode === "manual"
      ? `${eff.days} hari per bulan`
      : eff.mode === "weekly_pattern"
        ? weekdayNames
        : isPaired
          ? `Selang-seling${preview ? ` · ${preview.myCount} hari` : ""}`
          : "Gaji tetap";

  return (
    <SectionCard
      title="Hari kerja"
      summary={summary}
      dirtyCount={dirtyUserIds.length}
      pending={pending}
      onSave={save}
      onReset={() => setDrafts({})}
    >
      <Field label="Cara hitung hari">
        <select
          value={eff.mode}
          onChange={(e) => patch({ mode: e.target.value as ExpectedDaysMode })}
          className={FIELD_CLASS}
        >
          <option value="manual">Jumlah hari manual</option>
          <option value="weekly_pattern">Pola mingguan</option>
          <option value="paired_alternating">Selang-seling berpasangan</option>
          <option value="none">Gaji tetap</option>
        </select>
      </Field>

      {eff.mode === "manual" && (
        <Field label="Hari kerja per bulan">
          <input
            type="number"
            min={1}
            max={31}
            value={eff.days}
            onChange={(e) => patch({ days: e.target.value })}
            className={FIELD_CLASS}
          />
        </Field>
      )}

      {eff.mode === "weekly_pattern" && (
        <WeekdayPicker
          selected={eff.weekdays}
          onToggle={(d) => toggleWeekday(r.userId, d, eff.weekdays)}
        />
      )}

      {isPaired && (
        <>
          <Field label="Pasangan">
            <select
              value={eff.partnerUserId ?? ""}
              onChange={(e) => patch({ partnerUserId: e.target.value || null })}
              className={FIELD_CLASS}
            >
              <option value="">Pilih pasangan</option>
              {rows
                .filter((x) => x.userId !== r.userId)
                .map((x) => (
                  <option key={x.userId} value={x.userId}>
                    {x.fullName}
                  </option>
                ))}
            </select>
          </Field>
          <CheckField
            label="Masuk duluan"
            checked={eff.primary}
            onChange={(v) => patch({ primary: v })}
          />
          <WeekdayPicker
            selected={eff.weekdays}
            onToggle={(d) => toggleWeekday(r.userId, d, eff.weekdays)}
            toneFor={(d) =>
              !sharedSet.has(d)
                ? undefined
                : togetherSet.has(d)
                  ? "border-success bg-success/15 text-foreground"
                  : "border-warning bg-warning/15 text-foreground"
            }
          />
          {sharedDays.length > 0 && (
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">
                Hari irisan. Ketuk untuk ganti gantian atau bareng.
              </p>
              <div className="flex flex-wrap gap-2">
                {sharedDays.map((dow) => (
                  <button
                    key={dow}
                    type="button"
                    onClick={() => toggleTogether(r.userId, dow, eff.together)}
                    className={
                      "h-11 cursor-pointer rounded-full border px-3 text-xs font-medium " +
                      (togetherSet.has(dow)
                        ? "border-success bg-success/15"
                        : "border-warning bg-warning/15")
                    }
                  >
                    {WEEKDAY_LABELS[dow]}: {togetherSet.has(dow) ? "bareng" : "gantian"}
                  </button>
                ))}
              </div>
            </div>
          )}
          {preview?.lines.map((ln) => (
            <p key={ln.label} className="text-xs text-muted-foreground">
              <span className="font-semibold text-foreground">{ln.label}:</span>{" "}
              {ln.mode === "bareng"
                ? `berdua tiap minggu (${ln.count}×)`
                : ln.seq.map((x, i) => (
                    <span key={i}>
                      <span className={x.mine ? "font-semibold text-foreground" : ""}>
                        {x.name}
                      </span>
                      {i < ln.seq.length - 1 ? " · " : ""}
                    </span>
                  ))}
            </p>
          ))}
          {!partnerRow ? (
            <p className="text-xs text-muted-foreground">
              Pilih pasangan agar jumlah hari terhitung.
            </p>
          ) : preview && preview.lines.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              Tidak ada hari irisan, semua hari dihitung penuh.
            </p>
          ) : null}
        </>
      )}
    </SectionCard>
  );
}

export function OvertimePenaltySection({ rows }: { rows: EmployeeRow[] }) {
  type Draft = {
    otMode?: OvertimeMode;
    otFirstHour?: string;
    otNextHour?: string;
    otFixedDaily?: string;
    lateMode?: LatePenaltyMode;
    lateAmount?: string;
    lateInterval?: string;
    monthlyOt?: boolean;
    bonusHourly?: boolean;
  };
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  function effective(r: EmployeeRow) {
    const d = drafts[r.userId] ?? {};
    return {
      monthlyOt: d.monthlyOt ?? Boolean(r.settings?.monthly_overtime_enabled),
      bonusHourly: d.bonusHourly ?? Boolean(r.settings?.bonus_day_hourly),
      otMode: (d.otMode ??
        r.settings?.overtime_mode ??
        "fixed_per_day") as OvertimeMode,
      otFirstHour:
        d.otFirstHour ?? String(r.settings?.ot_first_hour_rate ?? 0),
      otNextHour:
        d.otNextHour ?? String(r.settings?.ot_next_hour_rate ?? 0),
      otFixedDaily:
        d.otFixedDaily ?? String(r.settings?.ot_fixed_daily_rate ?? 0),
      lateMode: (d.lateMode ??
        r.settings?.late_penalty_mode ??
        "none") as LatePenaltyMode,
      lateAmount:
        d.lateAmount ?? String(r.settings?.late_penalty_amount ?? 0),
      lateInterval:
        d.lateInterval ?? String(r.settings?.late_penalty_interval_min ?? 30),
    };
  }

  const dirtyUserIds = useMemo(
    () =>
      Object.keys(drafts).filter((uid) => {
        const r = rows.find((x) => x.userId === uid);
        if (!r) return false;
        const eff = effective(r);
        const s = r.settings;
        if (eff.monthlyOt !== Boolean(s?.monthly_overtime_enabled)) return true;
        if (eff.bonusHourly !== Boolean(s?.bonus_day_hourly)) return true;
        if (eff.otMode !== (s?.overtime_mode ?? "fixed_per_day")) return true;
        if (Number(eff.otFirstHour) !== Number(s?.ot_first_hour_rate ?? 0))
          return true;
        if (Number(eff.otNextHour) !== Number(s?.ot_next_hour_rate ?? 0))
          return true;
        if (Number(eff.otFixedDaily) !== Number(s?.ot_fixed_daily_rate ?? 0))
          return true;
        if (eff.lateMode !== (s?.late_penalty_mode ?? "none")) return true;
        if (Number(eff.lateAmount) !== Number(s?.late_penalty_amount ?? 0))
          return true;
        if (
          Number(eff.lateInterval) !==
          Number(s?.late_penalty_interval_min ?? 30)
        )
          return true;
        return false;
      }),
    [drafts, rows]
  );

  function save() {
    const updates = dirtyUserIds.map((uid) => {
      const r = rows.find((x) => x.userId === uid)!;
      const eff = effective(r);
      return {
        userId: uid,
        fields: {
          monthly_overtime_enabled: eff.monthlyOt,
          bonus_day_hourly: eff.bonusHourly,
          overtime_mode: eff.otMode,
          ot_first_hour_rate:
            eff.otMode === "hourly_tiered" ? Number(eff.otFirstHour) : 0,
          ot_next_hour_rate:
            eff.otMode === "hourly_tiered" ? Number(eff.otNextHour) : 0,
          ot_fixed_daily_rate:
            eff.otMode === "fixed_per_day" ? Number(eff.otFixedDaily) : 0,
          late_penalty_mode: eff.lateMode,
          late_penalty_amount:
            eff.lateMode === "none" ? 0 : Number(eff.lateAmount),
          late_penalty_interval_min:
            eff.lateMode === "per_minutes" ? Number(eff.lateInterval) : 30,
        } as Partial<PayslipSettings>,
      };
    });
    if (updates.length === 0) return;
    startTransition(async () => {
      const res = await bulkUpsertPayslipSettings(updates);
      if (res.error) {
        toast.error(res.error);
        return;
      }
      toast.success(`${res.updatedCount} karyawan ter-update`);
      setDrafts({});
      router.refresh();
    });
  }

  function setDraft(uid: string, patch: Draft) {
    setDrafts((d) => ({ ...d, [uid]: { ...d[uid], ...patch } }));
  }

  const r = rows[0];
  const eff = effective(r);
  const basis = r.settings?.calculation_basis ?? "presence";
  // Dua opsi hari kerja di bawah hanya berlaku bila gaji dihitung dari kehadiran.
  const usesAttendance = basis !== "fixed" && basis !== "deliverables";
  const multipliers = otHourlyMultipliers(eff.otMode);
  const baseSalary = Number(r.settings?.monthly_fixed_amount ?? 0);
  const quotaHours =
    Number(r.settings?.expected_work_days ?? 0) *
    Number(r.settings?.standard_working_hours ?? 8);
  const hourly = (m: number) =>
    quotaHours > 0 ? `${formatRp(Math.round((baseSalary / quotaHours) * m))}/jam` : "–";

  const otSummary = multipliers
    ? `${multipliers[0]}× lalu ${multipliers[1]}× per jam`
    : eff.otMode === "half_daily"
      ? "50% gaji harian"
      : `${formatRp(Number(eff.otFixedDaily))} per hari`;
  const lateSummary =
    eff.lateMode === "none"
      ? "Tanpa denda"
      : eff.lateMode === "per_day"
        ? `${formatRp(Number(eff.lateAmount))} per hari`
        : `${formatRp(Number(eff.lateAmount))} per ${eff.lateInterval} menit`;

  return (
    <>
      <SectionCard
        title="Lembur"
        summary={otSummary}
        dirtyCount={dirtyUserIds.length}
        pending={pending}
        onSave={save}
        onReset={() => setDrafts({})}
      >
        <Field label="Tarif lembur">
          <select
            value={eff.otMode}
            onChange={(e) => setDraft(r.userId, { otMode: e.target.value as OvertimeMode })}
            className={FIELD_CLASS}
          >
            <option value="hourly_tiered">Per jam (1,5× lalu 2×)</option>
            <option value="hourly_tiered_reduced">Per jam (1,2× lalu 1,5×)</option>
            <option value="fixed_per_day">Nominal tetap per hari</option>
            <option value="half_daily">50% gaji harian per hari lembur</option>
          </select>
        </Field>
        {multipliers && (
          <dl className="grid grid-cols-2 gap-2">
            {multipliers.map((m, i) => (
              <div key={i} className="rounded-lg bg-muted/40 px-3 py-2">
                <dt className="text-xs text-muted-foreground">
                  {i === 0 ? "Jam pertama" : "Jam berikutnya"} ({m}×)
                </dt>
                <dd className="text-sm font-semibold tabular-nums">{hourly(m)}</dd>
              </div>
            ))}
          </dl>
        )}
        {eff.otMode === "fixed_per_day" && (
          <Field label="Nominal per hari (Rp)" help={formatRp(Number(eff.otFixedDaily))}>
            <input
              type="number"
              inputMode="numeric"
              min={0}
              step={5000}
              value={eff.otFixedDaily}
              onChange={(e) => setDraft(r.userId, { otFixedDaily: e.target.value })}
              className={FIELD_CLASS + " tabular-nums"}
            />
          </Field>
        )}
        {usesAttendance && (
          <div className="space-y-1 border-t border-border pt-2">
            <CheckField
              label="Bayar hari libur per jam"
              help="Absen di luar hari kerja dibayar 2× upah per jam untuk semua jam."
              checked={eff.bonusHourly}
              onChange={(v) => setDraft(r.userId, { bonusHourly: v })}
            />
            <CheckField
              label="Hari di atas kuota jadi lembur"
              help="Tiap hari hadir melebihi kuota dibayar 1 hari lembur penuh."
              checked={eff.monthlyOt}
              onChange={(v) => setDraft(r.userId, { monthlyOt: v })}
            />
          </div>
        )}
      </SectionCard>

      <SectionCard
        title="Denda telat"
        summary={lateSummary}
        dirtyCount={dirtyUserIds.length}
        pending={pending}
        onSave={save}
        onReset={() => setDrafts({})}
      >
        <Field label="Cara denda">
          <select
            value={eff.lateMode}
            onChange={(e) =>
              setDraft(r.userId, { lateMode: e.target.value as LatePenaltyMode })
            }
            className={FIELD_CLASS}
          >
            <option value="none">Tanpa denda</option>
            <option value="per_minutes">Per menit telat</option>
            <option value="per_day">Per hari telat</option>
          </select>
        </Field>
        {eff.lateMode !== "none" && (
          <div className="grid grid-cols-2 gap-2">
            <Field label="Denda (Rp)">
              <input
                type="number"
                inputMode="numeric"
                min={0}
                step={1000}
                value={eff.lateAmount}
                onChange={(e) => setDraft(r.userId, { lateAmount: e.target.value })}
                className={FIELD_CLASS + " tabular-nums"}
              />
            </Field>
            {eff.lateMode === "per_minutes" && (
              <Field label="Tiap berapa menit">
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  value={eff.lateInterval}
                  onChange={(e) => setDraft(r.userId, { lateInterval: e.target.value })}
                  className={FIELD_CLASS + " tabular-nums"}
                />
              </Field>
            )}
          </div>
        )}
      </SectionCard>
    </>
  );
}


export function ExpandedDetail({
  row,
  payslip,
}: {
  row: EmployeeRow;
  payslip: Payslip;
}) {
  const router = useRouter();
  const finalized = payslip.status === "finalized";
  const basis = (row.settings?.calculation_basis ?? "presence") as Basis;
  const showsDeliverables = basis === "deliverables" || basis === "both";

  // Manual entries drafts (bonus/debt/penalty + notes).
  type Manual = {
    monthly_bonus: string;
    monthly_bonus_note: string;
    debt_deduction: string;
    other_penalty: string;
    other_penalty_note: string;
  };
  const debtAuto = Number(payslip.debt_deduction_auto ?? 0);
  const debtManualOriginal = Number(payslip.debt_deduction_manual ?? 0);
  const initial: Manual = {
    monthly_bonus: String(Number(payslip.monthly_bonus ?? 0)),
    monthly_bonus_note: payslip.monthly_bonus_note ?? "",
    debt_deduction: String(debtManualOriginal),
    other_penalty: String(Number(payslip.other_penalty ?? 0)),
    other_penalty_note: payslip.other_penalty_note ?? "",
  };
  const [manual, setManual] = useState<Manual>(initial);
  const [pending, startTransition] = useTransition();

  const manualDirty =
    Number(manual.monthly_bonus) !== Number(payslip.monthly_bonus ?? 0) ||
    manual.monthly_bonus_note !== (payslip.monthly_bonus_note ?? "") ||
    Number(manual.debt_deduction) !== debtManualOriginal ||
    Number(manual.other_penalty) !== Number(payslip.other_penalty ?? 0) ||
    manual.other_penalty_note !== (payslip.other_penalty_note ?? "");

  function saveManual() {
    if (!manualDirty) return;
    startTransition(async () => {
      const res = await updatePayslipManualEntries(payslip.id, {
        monthly_bonus: Number(manual.monthly_bonus),
        monthly_bonus_note: manual.monthly_bonus_note || null,
        debt_deduction: Number(manual.debt_deduction),
        other_penalty: Number(manual.other_penalty),
        other_penalty_note: manual.other_penalty_note || null,
      });
      if (res.error) {
        toast.error(res.error);
        return;
      }
      toast.success("Manual entries tersimpan");
      router.refresh();
    });
  }

  return (
    <div className="space-y-3">
        <NetTotalBasis
          basis={basis}
          attendanceWeightPct={Number(row.settings?.attendance_weight_pct ?? 0)}
          deliverablesWeightPct={Number(
            row.settings?.deliverables_weight_pct ?? 0
          )}
          fields={{
            prorated_salary: Number(payslip.prorated_salary ?? 0),
            bonus_day_pay: Number(payslip.bonus_day_pay ?? 0),
            overtime_pay: Number(payslip.overtime_pay ?? 0),
            late_penalty: Number(payslip.late_penalty ?? 0),
            deliverables_pay: Number(payslip.deliverables_pay ?? 0),
            monthly_bonus: Number(payslip.monthly_bonus ?? 0),
            cake_bonus: Number(payslip.cake_bonus ?? 0),
            debt_deduction: Number(payslip.debt_deduction ?? 0),
            other_penalty: Number(payslip.other_penalty ?? 0),
            extra_work_pay: Number(payslip.extra_work_pay ?? 0),
            base_salary: Number(payslip.base_salary ?? 0),
          }}
          context={{
            actualWorkDays: payslip.actual_work_days,
            expectedWorkDays: payslip.expected_work_days,
            deliverablesAchievementPct: payslip.deliverables_achievement_pct,
          }}
          storedNetTotal={Number(payslip.net_total ?? 0)}
        />

      <Fold title="Bonus & potongan manual" hint={manualDirty ? "belum disimpan" : (Number(manual.monthly_bonus) > 0 || Number(manual.debt_deduction) > 0 || Number(manual.other_penalty) > 0) ? "terisi" : undefined}>
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <ManualField
              label="Bonus"
              value={manual.monthly_bonus}
              onChange={(v) =>
                setManual((m) => ({ ...m, monthly_bonus: v }))
              }
              disabled={finalized}
            />
            <ManualField
              label="Catatan bonus"
              type="text"
              value={manual.monthly_bonus_note}
              onChange={(v) =>
                setManual((m) => ({ ...m, monthly_bonus_note: v }))
              }
              disabled={finalized}
            />
            <div className="col-span-2 grid grid-cols-2 gap-2 rounded-lg border border-border/60 bg-muted/20 p-2">
              <div>
                <label className="text-[10px] uppercase tracking-wider font-semibold text-muted-foreground">
                  Pinjaman kasir (auto, dari cashflow)
                </label>
                <p className="h-8 px-2 flex items-center text-sm font-medium tabular-nums text-foreground">
                  {formatRp(debtAuto)}
                </p>
              </div>
              <div className="text-[10px] text-muted-foreground self-end pb-1">
                {payslip.debt_deduction_note ? (
                  <pre className="whitespace-pre-wrap font-sans leading-snug">
                    {payslip.debt_deduction_note}
                  </pre>
                ) : (
                  <span className="italic">tidak ada pinjaman terdeteksi</span>
                )}
              </div>
            </div>
            <ManualField
              label="Utang lain (manual)"
              value={manual.debt_deduction}
              onChange={(v) =>
                setManual((m) => ({ ...m, debt_deduction: v }))
              }
              disabled={finalized}
            />
            <div className="text-[10px] text-muted-foreground self-end pb-1 italic">
              Total debt = auto + manual = {formatRp(debtAuto + Number(manual.debt_deduction || 0))}
            </div>
            <ManualField
              label="Penalty"
              value={manual.other_penalty}
              onChange={(v) =>
                setManual((m) => ({ ...m, other_penalty: v }))
              }
              disabled={finalized}
            />
            <ManualField
              label="Catatan penalty"
              type="text"
              value={manual.other_penalty_note}
              onChange={(v) =>
                setManual((m) => ({ ...m, other_penalty_note: v }))
              }
              disabled={finalized}
            />
          </div>
          <div className="flex justify-end pt-1">
            <button
              type="button"
              onClick={saveManual}
              disabled={!manualDirty || pending || finalized}
              className="inline-flex items-center gap-1 h-8 px-3 rounded-md bg-primary text-primary-foreground text-xs font-semibold disabled:opacity-50"
            >
              {pending ? "Menyimpan…" : "Simpan manual"}
            </button>
          </div>
        </div>
      </Fold>

      <Fold title="Rincian perhitungan">
        <div>
          {payslip.breakdown_json ? (
            <PayslipBreakdownDetails
              breakdown={payslip.breakdown_json as PayslipBreakdown}
              totalOvertimePay={Number(payslip.overtime_pay)}
              totalLatePenalty={Number(payslip.late_penalty)}
              totalExtraWorkPay={Number(payslip.extra_work_pay ?? 0)}
              cakeBonus={Number(payslip.cake_bonus ?? 0)}
              cakeBonusNote={payslip.cake_bonus_note}
            />
          ) : (
            <p className="text-xs text-muted-foreground italic">
              Breakdown belum tersedia. Klik &quot;Recalc&quot; untuk
              membuat snapshot.
            </p>
          )}
        </div>
      </Fold>

      {showsDeliverables && (
        <Fold title="Deliverables">
        {showsDeliverables && (
          <DeliverablesEditor
            payslipId={payslip.id}
            initial={row.deliverables}
            disabled={finalized}
          />
        )}
        </Fold>
      )}

      {row.extraWorkLogs.length > 0 && (
        <Fold title="Kerja ekstra" hint={`${row.extraWorkLogs.length} entri`}>
        {row.extraWorkLogs.length > 0 && (
          <ExtraWorkEntriesEditor
            logs={row.extraWorkLogs}
            disabled={finalized}
            monthlyFixedAmount={Number(row.settings?.monthly_fixed_amount ?? 0)}
            // Gunakan expected_work_days HASIL RESOLVE yang tersimpan di payslip
            // (untuk pola paired_alternating / weekly_pattern ini = jumlah hari
            // aktual bulan tsb, mis. Juni = 16), BUKAN angka statis di settings
            // (mis. 18). Ini yang dipakai server sebagai pembagi gapok harian,
            // jadi preview "× harian" cocok dengan payslip. Fallback ke settings.
            expectedWorkDays={Number(
              payslip.expected_work_days ?? row.settings?.expected_work_days ?? 0
            )}
          />
        )}
        </Fold>
      )}
    </div>
  );
}

/** Lipatan kecil: judul satu baris, isi muncul saat diketuk. */
function Fold({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <details className="group rounded-lg border border-border bg-card">
      <summary className="flex items-center gap-2 px-3 py-2 min-h-11 cursor-pointer list-none text-sm font-medium [&::-webkit-details-marker]:hidden">
        <span className="shrink-0">{title}</span>
        {hint && <span className="min-w-0 text-xs font-normal text-muted-foreground">{hint}</span>}
        <ChevronDown
          size={14}
          className="ml-auto shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none group-open:rotate-180"
        />
      </summary>
      <div className="border-t border-border p-3">{children}</div>
    </details>
  );
}

function ExtraWorkEntriesEditor({
  logs,
  disabled,
  monthlyFixedAmount,
  expectedWorkDays,
}: {
  logs: ExtraWorkLogRow[];
  disabled?: boolean;
  monthlyFixedAmount: number;
  expectedWorkDays: number;
}) {
  const kindsByName = useContext(KindsByNameContext);
  const dailyBase =
    expectedWorkDays > 0 ? monthlyFixedAmount / expectedWorkDays : 0;
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [drafts, setDrafts] = useState<
    Record<
      string,
      {
        notes?: string;
        formulaOverride?: ExtraWorkFormula | "";
        customRate?: string;
        multiplier?: string;
      }
    >
  >({});

  function effective(log: ExtraWorkLogRow) {
    const d = drafts[log.id] ?? {};
    return {
      notes: d.notes ?? (log.notes ?? ""),
      formulaOverride:
        d.formulaOverride !== undefined
          ? d.formulaOverride
          : ((log.formula_override ?? "") as
              | ""
              | "fixed"
              | "custom"
              | "daily_multiplier"),
      customRate:
        d.customRate ??
        (log.custom_rate_idr != null ? String(log.custom_rate_idr) : ""),
      multiplier:
        d.multiplier ??
        (log.multiplier_override != null
          ? String(log.multiplier_override)
          : ""),
    };
  }

  function update(id: string, patch: (typeof drafts)[string]) {
    setDrafts((d) => ({ ...d, [id]: { ...d[id], ...patch } }));
  }

  function isDirty(log: ExtraWorkLogRow): boolean {
    if (!drafts[log.id]) return false;
    const eff = effective(log);
    if (eff.notes !== (log.notes ?? "")) return true;
    if (eff.formulaOverride !== (log.formula_override ?? "")) return true;
    const curRate = log.custom_rate_idr != null ? String(log.custom_rate_idr) : "";
    if (eff.customRate !== curRate) return true;
    const curMult =
      log.multiplier_override != null ? String(log.multiplier_override) : "";
    if (eff.multiplier !== curMult) return true;
    return false;
  }

  function saveOne(log: ExtraWorkLogRow) {
    const eff = effective(log);
    startTransition(async () => {
      const res = await updateExtraWorkLog({
        id: log.id,
        notes: eff.notes || null,
        formulaOverride: eff.formulaOverride === "" ? null : eff.formulaOverride,
        customRateIdr: eff.customRate === "" ? null : Number(eff.customRate),
        multiplierOverride:
          eff.multiplier === "" ? null : Number(eff.multiplier),
      });
      if ("error" in res) {
        toast.error(res.error);
        return;
      }
      toast.success("Entry tersimpan");
      setDrafts((d) => {
        const next = { ...d };
        delete next[log.id];
        return next;
      });
      router.refresh();
    });
  }

  return (
    <div className="space-y-2">
      {logs.map((log) => {
        const eff = effective(log);
        const dirty = isDirty(log);
        const kindMeta = kindsByName[log.kind];
        const resolvedFormula =
          eff.formulaOverride !== "" ? eff.formulaOverride : (kindMeta?.formulaKind ?? "");
        const isDailyMult = resolvedFormula === "daily_multiplier";
        // Multiplier resolution: explicit override → kind default → fallback 1.
        // Mirror server logic so UI preview matches actual paycheck.
        const explicitMult =
          eff.multiplier !== "" ? Number(eff.multiplier) : (kindMeta?.dailyMultiplier ?? 0);
        const resolvedMultiplier = isDailyMult && explicitMult <= 0 ? 1 : explicitMult;
        const computedDailyPay =
          isDailyMult && dailyBase > 0 && resolvedMultiplier > 0
            ? Math.round(dailyBase * resolvedMultiplier)
            : null;
        return (
          <details key={log.id} className="rounded-lg border border-border">
            <summary className="flex min-h-11 cursor-pointer flex-wrap items-center gap-x-2 px-3 text-sm">
              <span className="tabular-nums text-muted-foreground">{log.date.slice(5)}</span>
              <span className="font-medium">{log.kind}</span>
              {dirty && <span className="text-xs text-muted-foreground">belum disimpan</span>}
              {computedDailyPay !== null && (
                <span className="ml-auto text-xs tabular-nums">{formatRp(computedDailyPay)}</span>
              )}
            </summary>
            <div className="space-y-2 border-t border-border p-3">
              <Field label="Catatan">
                <input
                  type="text"
                  value={eff.notes}
                  disabled={disabled}
                  onChange={(e) => update(log.id, { notes: e.target.value })}
                  className={FIELD_CLASS}
                />
              </Field>
              <Field label="Rumus">
                <select
                  value={eff.formulaOverride}
                  disabled={disabled}
                  onChange={(e) =>
                    update(log.id, { formulaOverride: e.target.value as ExtraWorkFormula | "" })
                  }
                  className={FIELD_CLASS}
                >
                  <option value="">Ikut jenisnya</option>
                  <option value="fixed">Nominal tetap</option>
                  <option value="custom">Nominal khusus</option>
                  <option value="daily_multiplier">Kali gaji harian</option>
                </select>
              </Field>
              {(resolvedFormula === "fixed" || resolvedFormula === "custom") && (
                <Field label="Nominal (Rp)">
                  <input
                    type="number"
                    min={0}
                    step={5000}
                    disabled={disabled}
                    value={eff.customRate}
                    onChange={(e) => update(log.id, { customRate: e.target.value })}
                    className={FIELD_CLASS + " tabular-nums"}
                  />
                </Field>
              )}
              {isDailyMult && (
                <Field label="Pengali gaji harian">
                  <input
                    type="number"
                    min={0}
                    step={0.1}
                    disabled={disabled}
                    value={eff.multiplier}
                    onChange={(e) => update(log.id, { multiplier: e.target.value })}
                    className={FIELD_CLASS + " tabular-nums"}
                  />
                </Field>
              )}
              {dirty && (
                <button
                  type="button"
                  onClick={() => saveOne(log)}
                  disabled={pending || disabled}
                  className="h-11 w-full cursor-pointer rounded-lg bg-primary text-sm font-semibold text-primary-foreground disabled:opacity-50"
                >
                  Simpan, lalu hitung ulang slip
                </button>
              )}
            </div>
          </details>
        );
      })}
    </div>
  );
}

function ManualField({
  label,
  type = "number",
  value,
  onChange,
  disabled,
}: {
  label: string;
  type?: "number" | "text";
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  return (
    <label className="block">
      <span className="text-[10px] uppercase tracking-wider font-semibold text-muted-foreground">
        {label}
      </span>
      <input
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        step={type === "number" ? 5000 : undefined}
        className="mt-0.5 w-full h-8 px-2 rounded-md border border-border bg-background text-xs disabled:bg-muted disabled:text-muted-foreground"
      />
    </label>
  );
}

function DeliverablesEditor({
  payslipId,
  initial,
  disabled,
}: {
  payslipId: string;
  initial: PayslipDeliverable[];
  disabled?: boolean;
}) {
  type Row = {
    id?: string;
    name: string;
    target: string;
    realization: string;
    weight_pct: string;
  };
  const [rows, setRows] = useState<Row[]>(
    initial.map((d) => ({
      id: d.id,
      name: d.name,
      target: String(d.target),
      realization: String(d.realization),
      weight_pct: String(d.weight_pct),
    }))
  );
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  function update(idx: number, patch: Partial<Row>) {
    setRows((arr) => arr.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  }

  function add() {
    setRows((arr) => [
      ...arr,
      { name: "", target: "0", realization: "0", weight_pct: "100" },
    ]);
  }

  function remove(idx: number) {
    setRows((arr) => arr.filter((_, i) => i !== idx));
  }

  function save() {
    const cleaned = rows
      .filter((r) => r.name.trim().length > 0)
      .map((r) => ({
        id: r.id,
        name: r.name.trim(),
        target: Number(r.target) || 0,
        realization: Number(r.realization) || 0,
        weight_pct: Number(r.weight_pct) || 0,
      }));
    startTransition(async () => {
      const res = await saveDeliverables(payslipId, cleaned);
      if (res.error) {
        toast.error(res.error);
        return;
      }
      toast.success("Deliverables tersimpan + payslip ter-recalc");
      router.refresh();
    });
  }

  return (
    <div className="space-y-2">
      {rows.map((r, idx) => (
        <div key={r.id ?? `new-${idx}`} className="space-y-2 rounded-lg border border-border p-3">
          <div className="flex items-end gap-2">
            <div className="min-w-0 flex-1">
              <Field label="Nama">
                <input
                  type="text"
                  value={r.name}
                  onChange={(e) => update(idx, { name: e.target.value })}
                  disabled={disabled}
                  className={FIELD_CLASS}
                />
              </Field>
            </div>
            <button
              type="button"
              onClick={() => remove(idx)}
              disabled={disabled}
              className="grid size-11 shrink-0 cursor-pointer place-items-center rounded-lg text-muted-foreground hover:text-destructive"
              aria-label="Hapus deliverable"
            >
              <Trash2 size={16} />
            </button>
          </div>
          <div className="grid grid-cols-3 gap-2">
            {(
              [
                ["target", "Target"],
                ["realization", "Realisasi"],
                ["weight_pct", "Bobot %"],
              ] as const
            ).map(([key, label]) => (
              <Field key={key} label={label}>
                <input
                  type="number"
                  value={r[key]}
                  onChange={(e) => update(idx, { [key]: e.target.value })}
                  disabled={disabled}
                  className={FIELD_CLASS + " tabular-nums"}
                />
              </Field>
            ))}
          </div>
        </div>
      ))}
      <div className="flex flex-wrap justify-between gap-2">
        <button
          type="button"
          onClick={add}
          disabled={disabled}
          className="inline-flex h-11 cursor-pointer items-center gap-1 rounded-lg border border-dashed border-border px-3 text-sm text-muted-foreground hover:bg-muted disabled:opacity-50"
        >
          <Plus size={14} />
          Tambah
        </button>
        <button
          type="button"
          onClick={save}
          disabled={pending || disabled}
          className="h-11 cursor-pointer rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground disabled:opacity-50"
        >
          {pending ? "Menyimpan…" : "Simpan deliverables"}
        </button>
      </div>
    </div>
  );
}


// ─────────────────────────────────────────────────────────────────────
//  Shared primitives
// ─────────────────────────────────────────────────────────────────────

/** Satu kelompok pengaturan: tertutup menampilkan ringkasan, diketuk membuka
 *  isinya. Tombol simpan baru muncul setelah ada yang diubah. */
function SectionCard({
  title,
  summary,
  dirtyCount,
  pending,
  onSave,
  onReset,
  children,
}: {
  title: string;
  summary: string;
  dirtyCount: number;
  pending: boolean;
  onSave: () => void;
  onReset: () => void;
  children: React.ReactNode;
}) {
  return (
    <Fold title={title} hint={dirtyCount > 0 ? "belum disimpan" : summary}>
      <div className="space-y-3">
        {children}
        {dirtyCount > 0 && (
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={onReset}
              disabled={pending}
              className="inline-flex h-11 cursor-pointer items-center gap-1 rounded-lg px-3 text-sm text-muted-foreground hover:bg-muted disabled:opacity-50"
            >
              <RotateCcw size={14} />
              Batal
            </button>
            <button
              type="button"
              onClick={onSave}
              disabled={pending}
              className="inline-flex h-11 cursor-pointer items-center gap-1 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground disabled:opacity-50"
            >
              <Save size={14} />
              {pending ? "Menyimpan…" : "Simpan"}
            </button>
          </div>
        )}
      </div>
    </Fold>
  );
}
