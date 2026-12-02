"use client";

import { useState, type ComponentType } from "react";
import { toast } from "sonner";
import { Clock, DoorOpen, FileText, Plus, Thermometer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { LeaveKind } from "@/lib/actions/leave-requests.actions";
import { cn } from "@/lib/utils";
import { LEAVE_BACKDATE_DAYS } from "@/lib/leave/dates";

/**
 * Nama jenis izin ditulis lengkap (bukan "Datang telat" saja) dan tiap jenis
 * punya satu kalimat penjelas yang tampil saat dipilih, supaya orang tahu
 * kapan memakainya dan apa akibatnya.
 */
export const KIND_META: Record<
  LeaveKind,
  {
    short: string;
    icon: ComponentType<{ className?: string }>;
    hint: string;
    reasonHint: string;
  }
> = {
  sakit: {
    short: "Sakit",
    icon: Thermometer,
    hint: "Kamu tidak masuk karena sakit. Hari kerja yang disetujui tetap dibayar, sampai batas kuota tahunan.",
    reasonHint: "Mis. demam, sakit perut",
  },
  izin_telat: {
    short: "Masuk terlambat",
    icon: Clock,
    hint: "Kamu masuk lewat jam kerja. Tulis jam tibamu. Jika disetujui dan kamu tiba sebelum jam itu, denda telat tidak dihitung. Boleh diajukan sesudah telat.",
    reasonHint: "Mis. antar anak, ban bocor",
  },
  izin_keluar_toko: {
    short: "Keluar sebentar",
    icon: DoorOpen,
    hint: "Kamu keluar dari toko di jam kerja dan kembali hari itu juga.",
    reasonHint: "Mis. ke bank, antar barang",
  },
  lainnya: {
    short: "Keperluan lain",
    icon: FileText,
    hint: "Alasan di luar tiga jenis lainnya. Jelaskan keperluannya.",
    reasonHint: "Jelaskan keperluannya",
  },
};

const KIND_ORDER: LeaveKind[] = ["sakit", "izin_telat", "izin_keluar_toko", "lainnya"];

const RETURN_CHIPS = ["30 menit", "1 jam", "2 jam", "Besok"];

export type LeaveFormValues = {
  kind: LeaveKind;
  reason: string;
  plannedReturn: string | null;
  /** "YYYY-MM-DD"; null = hari ini (izin keluar sebentar). */
  startDate: string | null;
  endDate: string | null;
  /** "HH:MM", hanya izin masuk terlambat. */
  etaTime: string | null;
};

/** Tanggal di Jakarta, "YYYY-MM-DD", digeser offsetDays. */
function jakartaDay(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return d.toLocaleDateString("sv-SE", { timeZone: "Asia/Jakarta" });
}

function shortDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("id-ID", { day: "numeric", month: "short" });
}

/**
 * Form izin yang dipakai DUA jalur: karyawan mengajukan ke kepalanya, dan
 * kepala mencatatkan atas nama anggota. `onSubmit` mengembalikan true bila
 * berhasil (form dikosongkan). `slot` = isian tambahan di atas form (pemilih
 * anggota). Isian yang jarang dipakai (tanggal lain, perkiraan kembali) baru
 * tampil saat diminta.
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
  const [showDates, setShowDates] = useState(false);
  const [showReturn, setShowReturn] = useState(false);
  const [saving, setSaving] = useState(false);

  // Izin keluar sebentar selalu hari ini; masuk terlambat satu hari saja.
  const hasDates = kind !== "izin_keluar_toko";
  const hasRange = kind === "sakit" || kind === "lainnya";
  const canReturn = kind === "izin_keluar_toko" || kind === "lainnya";
  const filedLate = hasDates && startDate < today;
  // Tanggal selain hari ini tidak boleh tersembunyi: pengguna harus melihat apa yang dikirim.
  const datesOpen = showDates || startDate !== today || endDate !== today;
  const returnOpen = showReturn || plannedReturn !== "";

  function reset() {
    setReason("");
    setPlannedReturn("");
    setStartDate(today);
    setEndDate(today);
    setEtaTime("");
    setShowDates(false);
    setShowReturn(false);
  }

  async function handleSubmit() {
    if (!reason.trim()) {
      toast.error("Isi alasan dulu");
      return;
    }
    if (kind === "izin_telat" && !etaTime) {
      toast.error("Isi jam kamu akan tiba");
      return;
    }
    setSaving(true);
    try {
      const ok = await onSubmit({
        kind,
        reason: reason.trim(),
        plannedReturn: canReturn ? plannedReturn.trim() || null : null,
        startDate: hasDates ? startDate : null,
        endDate: hasRange ? (endDate < startDate ? startDate : endDate) : null,
        etaTime: kind === "izin_telat" ? etaTime : null,
      });
      if (ok) reset();
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      {slot}

      <div className="space-y-2">
        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4" role="radiogroup" aria-label="Jenis izin">
          {KIND_ORDER.map((k) => {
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
                  "flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-xl border px-2 py-2 text-xs font-semibold leading-tight transition-colors",
                  on
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-card text-muted-foreground hover:text-foreground"
                )}
              >
                <Icon className="size-4 shrink-0" />
                {KIND_META[k].short}
              </button>
            );
          })}
        </div>
        <p className="text-xs leading-snug text-muted-foreground">{KIND_META[kind].hint}</p>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="reason">Alasan</Label>
        <Textarea
          id="reason"
          rows={2}
          placeholder={KIND_META[kind].reasonHint}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </div>

      {kind === "izin_telat" && (
        <div className="space-y-1.5">
          <Label htmlFor="etaTime">Kamu tiba jam berapa?</Label>
          <Input id="etaTime" type="time" value={etaTime} onChange={(e) => setEtaTime(e.target.value)} />
        </div>
      )}

      {hasDates && (
        <div className="space-y-2">
          {!datesOpen ? (
            <div className="flex min-h-11 items-center justify-between gap-2 text-sm">
              <span className="text-muted-foreground">
                Tanggal: <span className="font-medium text-foreground">hari ini</span>
              </span>
              <button
                type="button"
                onClick={() => setShowDates(true)}
                className="min-h-11 cursor-pointer px-2 text-xs font-medium text-primary"
              >
                {kind === "sakit" ? "Ganti tanggal atau lebih dari sehari" : "Ganti tanggal"}
              </button>
            </div>
          ) : (
            <>
              <div className={cn("grid gap-2", hasRange ? "grid-cols-2" : "grid-cols-1")}>
                <div className="space-y-1.5">
                  <Label htmlFor="startDate">{hasRange ? "Dari tanggal" : "Tanggal"}</Label>
                  <Input
                    id="startDate"
                    type="date"
                    value={startDate}
                    min={jakartaDay(-LEAVE_BACKDATE_DAYS)}
                    onChange={(e) => {
                      const v = e.target.value || today;
                      setStartDate(v);
                      if (endDate < v) setEndDate(v);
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
                      onChange={(e) => setEndDate(e.target.value || startDate)}
                    />
                  </div>
                )}
              </div>
              {filedLate && (
                <p className="text-xs leading-snug text-muted-foreground">
                  {shortDate(startDate)} sudah lewat, jadi ini pengajuan susulan. Kepalamu tetap menyetujui.
                </p>
              )}
            </>
          )}
        </div>
      )}

      {canReturn && (
        <div className="space-y-1.5">
          {!returnOpen ? (
            <button
              type="button"
              onClick={() => setShowReturn(true)}
              className="inline-flex min-h-11 cursor-pointer items-center gap-1 text-xs font-medium text-primary"
            >
              <Plus size={14} />
              Perkiraan kembali (boleh dikosongkan)
            </button>
          ) : (
            <>
              <Label htmlFor="plannedReturn">Perkiraan kembali</Label>
              <div className="flex flex-wrap gap-1.5">
                {RETURN_CHIPS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setPlannedReturn(plannedReturn === c ? "" : c)}
                    className={cn(
                      "min-h-11 cursor-pointer rounded-full border px-4 text-xs font-semibold transition-colors",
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
            </>
          )}
        </div>
      )}

      <div className="space-y-2">
        <Button onClick={handleSubmit} loading={saving} disabled={!canSubmit} size="lg" className="w-full">
          {submitLabel}
        </Button>
        {note && <p className="text-center text-xs leading-snug text-muted-foreground">{note}</p>}
      </div>
    </div>
  );
}
