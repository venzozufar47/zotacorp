"use client";

import { useState, type ComponentType } from "react";
import { toast } from "sonner";
import { Clock, DoorOpen, FileText, Thermometer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { LeaveKind } from "@/lib/actions/leave-requests.actions";
import { cn } from "@/lib/utils";
import { LEAVE_BACKDATE_DAYS } from "@/lib/leave/dates";

export const KIND_META: Record<
  LeaveKind,
  { short: string; icon: ComponentType<{ className?: string }>; reasonHint: string }
> = {
  sakit: { short: "Sakit", icon: Thermometer, reasonHint: "Mis. demam, sakit perut" },
  izin_keluar_toko: {
    short: "Keluar toko",
    icon: DoorOpen,
    reasonHint: "Mis. ke bank, antar barang",
  },
  lainnya: { short: "Lainnya", icon: FileText, reasonHint: "Jelaskan keperluannya" },
  izin_telat: {
    short: "Datang telat",
    icon: Clock,
    reasonHint: "Mis. antar anak, ban bocor",
  },
};

const RETURN_CHIPS = ["30 menit", "1 jam", "2 jam", "Besok"];

export type LeaveFormValues = {
  kind: LeaveKind;
  reason: string;
  plannedReturn: string | null;
  /** "YYYY-MM-DD"; null = hari ini (izin keluar toko). */
  startDate: string | null;
  endDate: string | null;
  /** "HH:MM", hanya izin datang terlambat. */
  etaTime: string | null;
};

/** Tanggal hari ini di Jakarta, "YYYY-MM-DD", digeser offsetDays. */
function jakartaDay(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return d.toLocaleDateString("sv-SE", { timeZone: "Asia/Jakarta" });
}

/**
 * Form izin yang dipakai DUA jalur: karyawan mengajukan, dan atasan/Owner
 * mencatatkan atas nama anggota. `onSubmit` mengembalikan true bila berhasil
 * (form dikosongkan). `slot` = isian tambahan di atas form (pemilih anggota).
 */
export function LeaveForm({
  submitLabel,
  note,
  slot,
  canSubmit = true,
  onSubmit,
}: {
  submitLabel: React.ReactNode;
  note?: React.ReactNode;
  slot?: React.ReactNode;
  canSubmit?: boolean;
  onSubmit: (v: LeaveFormValues) => Promise<boolean>;
}) {
  const [kind, setKind] = useState<LeaveKind>("sakit");
  const [reason, setReason] = useState("");
  const [plannedReturn, setPlannedReturn] = useState("");
  const [today] = useState(() => jakartaDay());
  const [startDate, setStartDate] = useState(today);
  const [endDate, setEndDate] = useState(today);
  const [etaTime, setEtaTime] = useState("");
  const [saving, setSaving] = useState(false);

  // Izin keluar toko selalu hari ini; izin datang terlambat satu hari saja.
  const hasDates = kind !== "izin_keluar_toko";
  const hasRange = kind === "sakit" || kind === "lainnya";
  const showReturn = kind === "izin_keluar_toko" || kind === "lainnya";
  const filedLate = hasDates && startDate < today;

  async function handleSubmit() {
    if (!reason.trim()) {
      toast.error("Isi alasan dulu");
      return;
    }
    if (kind === "izin_telat" && !etaTime) {
      toast.error("Isi perkiraan jam tiba");
      return;
    }
    setSaving(true);
    try {
      const ok = await onSubmit({
        kind,
        reason,
        plannedReturn: showReturn ? plannedReturn || null : null,
        startDate: hasDates ? startDate : null,
        endDate: hasRange ? (endDate < startDate ? startDate : endDate) : null,
        etaTime: kind === "izin_telat" ? etaTime : null,
      });
      if (ok) {
        setReason("");
        setPlannedReturn("");
        setStartDate(today);
        setEndDate(today);
        setEtaTime("");
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-5">
      {slot}
      <div className="grid grid-cols-4 gap-1.5" role="radiogroup" aria-label="Jenis izin">
        {(Object.keys(KIND_META) as LeaveKind[]).map((k) => {
          const Icon = KIND_META[k].icon;
          const on = kind === k;
          return (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => setKind(k)}
              className={cn(
                "flex min-h-16 min-w-0 flex-col items-center justify-center gap-1 rounded-2xl border-2 px-1 py-2 text-center text-[11px] font-bold leading-tight transition",
                on
                  ? "border-foreground bg-primary text-primary-foreground shadow-hard-sm"
                  : "border-border bg-card text-muted-foreground hover:border-foreground/60"
              )}
            >
              <Icon className="size-5" />
              {KIND_META[k].short}
            </button>
          );
        })}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="reason">Alasan</Label>
        <Textarea
          id="reason"
          rows={3}
          placeholder={KIND_META[kind].reasonHint}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </div>

      {hasDates && (
        <div className="space-y-1.5">
          <div className={cn("grid gap-2", hasRange ? "grid-cols-2" : "grid-cols-1")}>
            <div className="space-y-1.5">
              <Label htmlFor="startDate">{hasRange ? "Dari tanggal" : "Tanggal"}</Label>
              <Input
                id="startDate"
                type="date"
                value={startDate}
                min={jakartaDay(-LEAVE_BACKDATE_DAYS)}
                onChange={(e) => {
                  setStartDate(e.target.value);
                  if (endDate < e.target.value) setEndDate(e.target.value);
                }}
              />
            </div>
            {hasRange && (
              <div className="space-y-1.5">
                <Label htmlFor="endDate">Sampai tanggal</Label>
                <Input
                  id="endDate"
                  type="date"
                  value={endDate}
                  min={startDate}
                  onChange={(e) => setEndDate(e.target.value)}
                />
              </div>
            )}
          </div>
          {filedLate && (
            <p className="text-xs text-muted-foreground">
              Harinya sudah lewat, jadi ini pengajuan susulan. Atasan tetap menyetujui.
            </p>
          )}
        </div>
      )}

      {kind === "izin_telat" && (
        <div className="space-y-1.5">
          <Label htmlFor="etaTime">Perkiraan tiba</Label>
          <Input id="etaTime" type="time" value={etaTime} onChange={(e) => setEtaTime(e.target.value)} />
        </div>
      )}

      {showReturn && (
      <div className="space-y-1.5">
        <Label htmlFor="plannedReturn">Perkiraan kembali (opsional)</Label>
        <div className="flex flex-wrap gap-1.5">
          {RETURN_CHIPS.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => setPlannedReturn(plannedReturn === c ? "" : c)}
              className={cn(
                "min-h-11 rounded-full border px-4 text-xs font-semibold transition-colors",
                plannedReturn === c
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border text-muted-foreground hover:text-foreground"
              )}
            >
              {c}
            </button>
          ))}
        </div>
        <Input
          id="plannedReturn"
          placeholder="Atau tulis sendiri"
          value={plannedReturn}
          onChange={(e) => setPlannedReturn(e.target.value)}
        />
      </div>
      )}

      <div className="space-y-2">
        <Button onClick={handleSubmit} loading={saving} disabled={!canSubmit} size="lg" className="w-full">
          {submitLabel}
        </Button>
        {note && <p className="text-center text-xs text-muted-foreground">{note}</p>}
      </div>
    </div>
  );
}
