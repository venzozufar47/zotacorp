"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SignaturePad } from "@/components/employment-contracts/SignaturePad";
import { signSpLetter, type SpLetterView } from "@/lib/actions/sp-letter.actions";
import { letterTitle, validityText } from "@/lib/coaching/letter";
import { formatDateID } from "@/lib/utils/date-formats";
import { downloadBlob, slugify } from "@/lib/export/excelSheet";
import { signatureToDataUrl } from "./signature";

function Signature({ role, name, image }: { role: string; name: string; image: string | null }) {
  return (
    <div className="space-y-1 text-center">
      <p>{role}</p>
      {/* Latar putih tetap: tinta tanda tangan gelap, harus terbaca di tema apa pun. */}
      <div className="flex h-24 items-center justify-center rounded-lg border border-border bg-white">
        {image ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={image} alt={`Tanda tangan ${name}`} className="max-h-20 max-w-full object-contain" />
        ) : (
          <span className="text-xs text-muted-foreground">Belum tanda tangan</span>
        )}
      </div>
      <p className="font-semibold">{name}</p>
    </div>
  );
}

export function SpLetterPage({ sp }: { sp: SpLetterView }) {
  const router = useRouter();
  const [signature, setSignature] = useState<Blob | null>(null);
  const [signing, setSigning] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const complete = !!sp.ownerSignature && !!sp.coordinatorSignature;

  async function sign() {
    if (!signature) return toast.error("Bubuhkan tanda tangan dulu");
    setSigning(true);
    try {
      const res = await signSpLetter(sp.id, await signatureToDataUrl(signature));
      if (!res.ok) return toast.error(res.error);
      toast.success("Tanda tangan tersimpan");
      router.refresh();
    } finally {
      setSigning(false);
    }
  }

  async function download() {
    setDownloading(true);
    try {
      const [{ pdf }, { SpLetterPdfDocument }] = await Promise.all([
        import("@react-pdf/renderer"),
        import("./SpLetterPdfDocument"),
      ]);
      const blob = await pdf(<SpLetterPdfDocument sp={sp} />).toBlob();
      downloadBlob(blob, `${sp.level.toUpperCase()}-${slugify(sp.userName)}.pdf`);
    } catch (err) {
      console.error("SP PDF generation failed", err);
      toast.error("PDF gagal dibuat. Coba lagi.");
    } finally {
      setDownloading(false);
    }
  }

  return (
    <div className="space-y-4">
      <article className="space-y-4 rounded-2xl border border-border bg-card p-5 text-sm leading-relaxed md:p-8">
        <header className="space-y-2 border-b border-border pb-3">
          <h1 className="text-center font-display text-lg font-bold">{letterTitle(sp.level)}</h1>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 text-xs">
            <dt className="text-muted-foreground">Nama</dt>
            <dd className="font-semibold">{sp.userName}</dd>
            <dt className="text-muted-foreground">Cabang</dt>
            <dd>{sp.branch ?? "-"}</dd>
            <dt className="text-muted-foreground">Tanggal terbit</dt>
            <dd>{formatDateID(sp.createdAt)}</dd>
            <dt className="text-muted-foreground">Berlaku sampai</dt>
            <dd>{sp.validUntil ? formatDateID(sp.validUntil) : "-"}</dd>
            {sp.sopReference && (
              <>
                <dt className="text-muted-foreground">Rujukan</dt>
                <dd>{sp.sopReference}</dd>
              </>
            )}
          </dl>
        </header>

        <p className="whitespace-pre-wrap">{sp.letter.pembuka}</p>

        <section className="space-y-2">
          <h2 className="font-bold">A. Dasar penerbitan</h2>
          <ol className="list-decimal space-y-2 pl-5">
            {sp.letter.dasar.map((d, i) => (
              <li key={i}>
                <p className="font-semibold">{d.judul}</p>
                <p className="whitespace-pre-wrap">{d.uraian}</p>
              </li>
            ))}
          </ol>
          {sp.letter.bukti && <p className="whitespace-pre-wrap">{sp.letter.bukti}</p>}
        </section>

        <section className="space-y-1">
          <h2 className="font-bold">B. Perbaikan yang diharapkan</h2>
          <p className="whitespace-pre-wrap">{sp.letter.perbaikan}</p>
        </section>

        <section className="space-y-1">
          <h2 className="font-bold">C. Masa berlaku dan konsekuensi</h2>
          <p>{validityText(sp.level)}</p>
          <ul className="list-disc pl-5">
            {sp.letter.konsekuensi.map((k, i) => (
              <li key={i}>{k}</li>
            ))}
          </ul>
        </section>

        <div className="grid grid-cols-2 gap-4 pt-2">
          <Signature role={sp.coordinatorRole} name={sp.coordinatorName ?? "-"} image={sp.coordinatorSignature} />
          <Signature role="Owner" name={sp.ownerName} image={sp.ownerSignature} />
        </div>
      </article>

      {sp.canSign && (
        <div className="space-y-3 rounded-2xl border border-border bg-card p-4">
          <p className="text-sm font-semibold">Tanda tanganmu sebagai {sp.coordinatorRole.toLowerCase()}</p>
          <SignaturePad onBlob={setSignature} disabled={signing} />
          <Button onClick={sign} loading={signing} className="w-full">
            Tanda tangani surat
          </Button>
        </div>
      )}

      <Button variant="outline" className="w-full" onClick={download} loading={downloading} disabled={!complete}>
        <Download size={16} /> Unduh PDF
      </Button>
      {!complete && (
        <p className="text-center text-xs text-muted-foreground">
          PDF bisa diunduh setelah Owner dan koordinator tanda tangan.
        </p>
      )}
    </div>
  );
}
