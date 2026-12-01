"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "sonner";
import { lateCheckout } from "@/lib/actions/attendance.actions";
import { formatLocalDate, formatTime } from "@/lib/utils/date";
import { useTranslation } from "@/lib/i18n/LanguageProvider";

interface LateCheckoutDialogProps {
  attendanceLogId: string;
  date: string;
  checkedInAt: string;
  workEndTime?: string; // "HH:mm" or "HH:mm:ss"
  isFlexibleSchedule?: boolean;
  /** Admin-configured org timezone — always wins over browser local. */
  timezone?: string;
  /** Label tombol pemicu; default untuk tabel riwayat. */
  triggerLabel?: string;
}

export function LateCheckoutDialog({
  attendanceLogId,
  date,
  checkedInAt,
  workEndTime,
  isFlexibleSchedule,
  timezone,
  triggerLabel = "Missing — Add checkout",
}: LateCheckoutDialogProps) {
  const router = useRouter();
  const { lang } = useTranslation();
  const say = (id: string, en: string) => (lang === "en" ? en : id);
  const [open, setOpen] = useState(false);
  const [time, setTime] = useState("");
  const [reason, setReason] = useState("");
  const [isOvertime, setIsOvertime] = useState(false);
  const [overtimeReason, setOvertimeReason] = useState("");
  const [isPending, startTransition] = useTransition();

  // Extract check-in time for display + cross-midnight detection —
  // always in the admin org timezone so comparisons match the server.
  const checkinTime = formatTime(checkedInAt, timezone);

  // Cross-midnight: jam checkout lebih awal/sama dengan jam check-in →
  // shift menyeberang tengah malam (server me-roll ke hari berikutnya).
  const crossesMidnight = (() => {
    if (!time) return false;
    const [th, tm] = time.split(":").map(Number);
    const [ch, cm] = checkinTime.split(":").map(Number);
    if (isNaN(th) || isNaN(ch)) return false;
    return th * 60 + tm <= ch * 60 + cm;
  })();

  // Determine if selected time qualifies for overtime. Kerja lewat
  // tengah malam pasti melewati jam pulang → otomatis eligible; selain
  // itu bandingkan jam dinding terhadap work_end_time.
  const eligibleForOvertime = (() => {
    if (!time || !workEndTime || isFlexibleSchedule) return false;
    if (crossesMidnight) return true;
    const [h, m] = time.split(":").map(Number);
    const [eh, em] = workEndTime.split(":").map(Number);
    if (isNaN(h) || isNaN(m) || isNaN(eh) || isNaN(em)) return false;
    return h * 60 + m > eh * 60 + em;
  })();

  function handleSubmit() {
    if (!time) {
      toast.error(say("Isi jam pulang dulu", "Please enter a checkout time"));
      return;
    }
    // Jam checkout sebelum/sama dengan check-in TIDAK lagi diblokir di
    // sini — kalau lebih awal, server menafsirkannya sebagai hari
    // berikutnya (shift lewat tengah malam) dan memvalidasi durasi.
    if (!reason.trim()) {
      toast.error(say("Tulis alasan lupa check-out", "Please provide a reason for the missed checkout"));
      return;
    }
    if (eligibleForOvertime && isOvertime && !overtimeReason.trim()) {
      toast.error(say("Tulis alasan lembur", "Please provide an overtime reason"));
      return;
    }

    startTransition(async () => {
      const result = await lateCheckout({
        attendanceLogId,
        checkoutTime: time,
        reason: reason.trim(),
        isOvertime: eligibleForOvertime && isOvertime,
        overtimeReason: eligibleForOvertime && isOvertime ? overtimeReason.trim() : undefined,
      });

      if (result.error) {
        toast.error(result.error);
        return;
      }

      toast.success(
        eligibleForOvertime && isOvertime
          ? say("Jam pulang tersimpan, lembur menunggu admin", "Checkout recorded, overtime pending admin review")
          : say("Jam pulang tersimpan", "Checkout time recorded")
      );
      setOpen(false);
      setTime("");
      setReason("");
      setIsOvertime(false);
      setOvertimeReason("");
      router.refresh();
    });
  }

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="text-[10px] font-display font-bold uppercase tracking-wider px-2.5 py-1 rounded-full border-2 border-foreground bg-tertiary text-foreground hover:-translate-y-0.5 transition-transform shadow-hard-sm"
      >
        {triggerLabel}
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{say("Isi jam pulang", "Late checkout")}</DialogTitle>
          <DialogDescription>
            {formatLocalDate(date)}, {say("masuk", "checked in")} {checkinTime}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 py-2">
          <div className="space-y-1">
            <Label className="text-xs">{say("Jam pulang *", "Checkout time *")}</Label>
            <Input
              type="time"
              value={time}
              onChange={(e) => setTime(e.target.value)}
            />
            {crossesMidnight && (
              <p className="text-[10px] text-muted-foreground">
                Lewat tengah malam — dihitung sebagai hari berikutnya
                (setelah check-in {checkinTime}).
              </p>
            )}
          </div>
          <div className="space-y-1">
            <Label className="text-xs">{say("Kenapa lupa check-out? *", "Reason for missed checkout *")}</Label>
            <Textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={say("Contoh: HP mati", "Why did you forget to check out?")}
              rows={3}
              required
            />
          </div>

          {eligibleForOvertime && (
            <div className="space-y-2 p-4 rounded-2xl border-2 border-foreground bg-tertiary/30">
              <label className="flex items-center gap-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={isOvertime}
                  onChange={(e) => setIsOvertime(e.target.checked)}
                  className="w-5 h-5 rounded border-2 border-foreground accent-primary"
                />
                <span className="font-display text-sm font-bold uppercase tracking-wide">
                  {say("Hitung lembur setelah", "Count as overtime past")} {workEndTime?.slice(0, 5)}
                </span>
              </label>
              {isOvertime && (
                <Textarea
                  value={overtimeReason}
                  onChange={(e) => setOvertimeReason(e.target.value)}
                  placeholder={say("Apa yang dikerjakan?", "What did you work on after hours?")}
                  rows={2}
                />
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            {say("Batal", "Cancel")}
          </Button>
          <Button
            onClick={handleSubmit}
            disabled={isPending || !time || !reason.trim()}
          >
            {isPending ? say("Menyimpan…", "Saving…") : say("Kirim", "Submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </>
  );
}
