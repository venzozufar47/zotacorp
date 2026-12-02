"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Check, Paperclip, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { reviewLateProof } from "@/lib/actions/attendance.actions";
import type { LateProofItem } from "@/lib/actions/late-proof-queue.actions";
import { formatMinutesHuman } from "@/lib/utils/date";
import { useTranslation } from "@/lib/i18n/LanguageProvider";

function dayLabel(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("id-ID", {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
}

function Card({ item }: { item: LateProofItem }) {
  const router = useRouter();
  const { t } = useTranslation();
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approved" | "rejected" | "proof" | null>(null);

  async function viewProof() {
    setBusy("proof");
    try {
      const res = await fetch(`/api/attendance/proof?logId=${item.logId}`);
      const json = await res.json();
      if (json.url) window.open(json.url, "_blank", "noopener");
      else toast.error(json.error ?? "Bukti tidak bisa dibuka");
    } finally {
      setBusy(null);
    }
  }

  async function decide(decision: "approved" | "rejected") {
    if (decision === "rejected" && !note.trim()) {
      toast.error("Tulis alasan penolakan");
      return;
    }
    setBusy(decision);
    try {
      const res = await reviewLateProof(item.logId, decision, note.trim() || undefined);
      if ("error" in res && res.error) {
        toast.error(res.error);
        return;
      }
      toast.success(
        decision === "approved" ? "Bukti disetujui. Telatnya dimaafkan." : "Bukti ditolak. Karyawan diberi tahu."
      );
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-3 rounded-xl border border-border bg-card p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate font-display text-sm font-bold">{item.userName}</p>
          <p className="text-xs text-muted-foreground tabular-nums">
            {dayLabel(item.date)} · telat {formatMinutesHuman(item.lateMinutes, t.units)}
          </p>
        </div>
        <button
          type="button"
          onClick={viewProof}
          disabled={busy !== null}
          className="inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 text-xs font-medium text-primary disabled:opacity-50"
        >
          <Paperclip size={14} />
          {busy === "proof" ? "Membuka…" : "Lihat bukti"}
        </button>
      </div>
      {item.reason && <p className="text-sm italic text-foreground">“{item.reason}”</p>}

      {rejecting && (
        <Input
          aria-label="Alasan penolakan"
          placeholder="Alasan penolakan (wajib)"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          autoFocus
        />
      )}

      <div className="flex items-center gap-2">
        {rejecting ? (
          <>
            <Button
              variant="outline"
              className="h-11 flex-1"
              disabled={busy !== null}
              onClick={() => {
                setRejecting(false);
                setNote("");
              }}
            >
              Batal
            </Button>
            <Button
              className="h-11 flex-1"
              loading={busy === "rejected"}
              disabled={busy !== null}
              onClick={() => decide("rejected")}
            >
              <X /> Kirim penolakan
            </Button>
          </>
        ) : (
          <>
            <Button
              className="h-11 flex-1"
              loading={busy === "approved"}
              disabled={busy !== null}
              onClick={() => decide("approved")}
            >
              <Check /> Setujui
            </Button>
            <Button
              variant="outline"
              className="h-11 flex-1"
              disabled={busy !== null}
              onClick={() => setRejecting(true)}
            >
              <X /> Tolak
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

/** Bukti telat bawahan langsung yang menunggu keputusan kepala. Kosong = tidak tampil. */
export function LateProofApprovals({ items }: { items: LateProofItem[] }) {
  if (items.length === 0) return null;
  return (
    <section className="space-y-2">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        Bukti alasan telat ({items.length})
      </h2>
      {items.map((i) => (
        <Card key={i.logId} item={i} />
      ))}
    </section>
  );
}
