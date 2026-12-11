"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { MessageSquareText, Check, Loader2, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { formatDateID } from "@/lib/utils/date-formats";
import {
  acknowledgeCoachingNote,
  respondToCoachingNote,
  type CoachingNoteRow,
  type MyCoachingNote,
} from "@/lib/actions/cleaning-review.actions";
import { SP_LEVEL_LABEL } from "@/lib/coaching/constants";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";

/**
 * Catatan pembinaan — DAN Surat Peringatan (`spLevel` terisi) — dari admin
 * atau atasan langsung, di dashboard karyawan sendiri.
 *
 * Sebelumnya pembinaan terjadi di luar sistem — lisan atau WhatsApp — jadi yang
 * dibina sering hanya ingat pernah ditegur tanpa ingat apa yang diminta. Di
 * sini ia tersimpan, bisa dibaca ulang, dan tercatat kapan dibuka.
 *
 * "Sudah saya baca" HANYA menggerakkan `acknowledged_at`. Ia bukan pernyataan
 * setuju — hanya itu yang bisa dijamin sistem — dan catatan yang sudah dibaca
 * tetap tampil, tidak menghilang saat ditandai. SP (sp1/sp2/sp3) tambah satu
 * langkah: karyawan menyatakan menerima / menerima dengan keberatan
 * (Dokumen 3 §4, §7 — hak didengar sebelum sanksi final).
 *
 * Catatan yang sudah dibaca hilang dari dashboard 3 hari kemudian (lihat
 * `isCoachingNoteArchived`) — tidak dihapus dari database, dan tidak ada riwayat
 * di sini; leader (/tim) dan Owner tetap bisa membacanya.
 */
export function CoachingNotesCard({ notes, flat = false }: { notes: MyCoachingNote[]; flat?: boolean }) {
  const [acked, setAcked] = useState<Record<string, boolean>>({});
  const [pending, startTransition] = useTransition();
  const active = notes.filter((n) => !n.archived);
  if (active.length === 0) return null;

  function ack(id: string) {
    setAcked((a) => ({ ...a, [id]: true }));
    startTransition(async () => {
      await acknowledgeCoachingNote(id);
    });
  }

  return (
    <section
      className={
        flat
          ? "rounded-xl border border-border bg-card p-4 space-y-3"
          : "rounded-2xl border-2 border-foreground bg-card p-4 space-y-3 shadow-hard-sm"
      }
    >
      {!flat && (
        <div className="flex items-center gap-2">
          <span className="grid size-7 place-items-center rounded-full bg-primary/10 text-primary">
            <MessageSquareText size={15} />
          </span>
          <h2 className="font-display text-sm font-bold">Catatan pembinaan</h2>
        </div>
      )}
      <ul className="space-y-2">
        {active.map((n) => (
          <NoteItem key={n.id} n={n} seen={n.acknowledgedAt !== null || !!acked[n.id]} onAck={ack} pending={pending} />
        ))}
      </ul>
    </section>
  );
}

function NoteItem({
  n,
  seen,
  onAck,
  pending,
}: {
  n: CoachingNoteRow;
  seen: boolean;
  onAck: (id: string) => void;
  pending: boolean;
}) {
  const isSanction = n.spLevel === "sp1" || n.spLevel === "sp2" || n.spLevel === "sp3";
  return (
    <li
      className={
        "rounded-xl border px-3.5 py-3 space-y-2 " +
        (isSanction
          ? "border-destructive/50 border-l-4 border-l-destructive bg-destructive/5"
          : seen
            ? "border-border bg-muted/30"
            : "border-primary/40 bg-primary/5")
      }
    >
      {(n.spLevel || n.context === "attendance") && (
        <span
          className={
            "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-bold " +
            (isSanction ? "bg-destructive/15 text-destructive" : "bg-muted text-muted-foreground")
          }
        >
          {isSanction && <ShieldAlert size={10} />}
          {n.context === "attendance" && n.spLevel === "teguran" ? "Teguran keras — absen" : n.spLevel ? SP_LEVEL_LABEL[n.spLevel] : "Pembinaan absen"}
        </span>
      )}
      <p className="whitespace-pre-wrap text-sm leading-relaxed text-foreground">{n.body}</p>
      {n.hasLetter && (
        <Link
          href={`/sp/${n.id}`}
          className="inline-flex min-h-10 items-center text-xs font-bold text-primary underline underline-offset-2"
        >
          Buka surat lengkap
        </Link>
      )}
      {n.sopReference && <p className="text-[11px] text-muted-foreground">Rujukan: {n.sopReference}</p>}
      {n.validUntil && (
        <p className="text-[11px] text-muted-foreground">Berlaku sampai {formatDateID(n.validUntil)}</p>
      )}
      <div className="space-y-0.5 text-[11px] text-muted-foreground">
        <p>
          {formatDateID(n.createdAt)}
          {n.authorName && <> · {n.authorName}</>}
        </p>
        {n.periodFrom && n.periodTo && (
          <p>
            Periode {formatDateID(n.periodFrom)} – {formatDateID(n.periodTo)}
          </p>
        )}
      </div>
      {!seen ? (
        <button
          type="button"
          onClick={() => onAck(n.id)}
          disabled={pending}
          className="inline-flex h-10 w-full items-center justify-center gap-1.5 rounded-xl border-2 border-foreground bg-card px-3 text-xs font-bold text-foreground transition hover:bg-muted active:scale-[0.99] disabled:opacity-50 sm:w-auto"
        >
          {pending ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
          Sudah saya baca
        </button>
      ) : (
        <p className="inline-flex items-center gap-1 text-[11px] font-semibold text-muted-foreground">
          <Check size={12} /> Sudah dibaca
        </p>
      )}

      {isSanction && <SanctionResponse note={n} />}
    </li>
  );
}

function SanctionResponse({ note }: { note: CoachingNoteRow }) {
  const [response, setResponse] = useState(note.employeeResponse ?? "");
  const [busy, setBusy] = useState<"menerima" | "menerima_keberatan" | null>(null);

  if (note.employeeAcceptance) {
    return (
      <div className="rounded-lg bg-background/60 px-2.5 py-2 text-[11.5px]">
        <p className="font-semibold">
          Kamu menyatakan:{" "}
          {note.employeeAcceptance === "menerima" ? "menerima" : "menerima dengan keberatan"}
        </p>
        {note.employeeResponse && (
          <p className="mt-0.5 whitespace-pre-wrap text-muted-foreground">
            {note.employeeResponse}
          </p>
        )}
      </div>
    );
  }

  async function submit(acceptance: "menerima" | "menerima_keberatan") {
    if (acceptance === "menerima_keberatan" && !response.trim()) {
      toast.error("Tulis keberatanmu dulu");
      return;
    }
    setBusy(acceptance);
    try {
      const res = await respondToCoachingNote({ id: note.id, response: response || null, acceptance });
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      toast.success("Tanggapanmu tersimpan");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-2 rounded-lg bg-background/60 px-2.5 py-2">
      <p className="text-[11px] font-semibold">Tanggapanmu (opsional, terutama bila keberatan)</p>
      <Textarea
        value={response}
        onChange={(e) => setResponse(e.target.value)}
        placeholder="Tulis pembelaan atau klarifikasi di sini"
        className="min-h-20 text-[13px]"
      />
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button
          className="h-10 w-full sm:flex-1"
          loading={busy === "menerima"}
          onClick={() => submit("menerima")}
        >
          Menerima
        </Button>
        <Button
          variant="outline"
          className="h-10 w-full sm:flex-1"
          loading={busy === "menerima_keberatan"}
          onClick={() => submit("menerima_keberatan")}
        >
          Menerima dengan keberatan
        </Button>
      </div>
    </div>
  );
}
