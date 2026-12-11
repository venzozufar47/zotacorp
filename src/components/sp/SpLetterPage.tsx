"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { signSpLetter, type SpLetterView } from "@/lib/actions/sp-letter.actions";
import { letterTitle, ownerRole, validityText } from "@/lib/coaching/letter";
import { formatDateID } from "@/lib/utils/date-formats";
import { downloadBlob, slugify } from "@/lib/export/excelSheet";
import { SignaturePad } from "@/components/employment-contracts/SignaturePad";
import { signatureToDataUrl } from "./signature";

/** "11 Des 2026, 09.30 WIB" */
export function approvalTime(iso: string): string {
  const time = new Date(iso).toLocaleString("id-ID", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Jakarta",
  });
  return `${time} WIB`;
}

function Signature({ role, name, children }: { role: string; name: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1 text-center">
      <p>{role}</p>
      {/* Latar putih tetap: tinta tanda tangan gelap, harus terbaca di tema apa pun. */}
      <div className="flex h-24 items-center justify-center rounded-lg border border-border bg-white">
        {children}
      </div>
      <p className="font-semibold">{name}</p>
    </div>
  );
}

export function SpLetterPage({ sp }: { sp: SpLetterView }) {
  const router = useRouter();
  const [signing, setSigning] = useState(false);
  const [drawing, setDrawing] = useState(false);
  const [signature, setSignature] = useState<Blob | null>(null);
  const [downloading, setDownloading] = useState(false);
  const complete = !!sp.ownerSignature && !!sp.coordinatorSignedAt;

  async function sign() {
    if (sp.canAddSignature && !signature) return toast.error("Gambar atau unggah tanda tanganmu dulu");
    setSigning(true);
    try {
      const res = await signSpLetter(sp.id, signature ? await signatureToDataUrl(signature) : null);
      if (!res.ok) return toast.error(res.error);
      toast.success(sp.canSign ? "Surat disetujui dan dikirim ke karyawan" : "Tanda tangan tersimpan");
      setDrawing(false);
      setSignature(null);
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
      const blob = await pdf(<SpLetterPdfDocument
          sp={sp}
          approvedAt={sp.coordinatorSignedAt ? approvalTime(sp.coordinatorSignedAt) : null}
        />).toBlob();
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
          {sp.coordinatorName && (
            <Signature role={sp.coordinatorRole} name={sp.coordinatorName}>
              {/* Latar kotak putih tetap, jadi teksnya pakai warna gelap tetap juga. */}
            {sp.coordinatorSignedAt && sp.coordinatorSignature ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={sp.coordinatorSignature} alt={`Tanda tangan ${sp.coordinatorName}`} className="max-h-20 max-w-full object-contain" />
            ) : (
              <span className="px-2 text-xs text-neutral-700">
                {sp.coordinatorSignedAt ? `Disetujui lewat aplikasi, ${approvalTime(sp.coordinatorSignedAt)}` : "Belum menyetujui"}
              </span>
            )}
            </Signature>
          )}
          <Signature role={ownerRole(sp)} name={sp.ownerName}>
            {sp.ownerSignature && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={sp.ownerSignature} alt={`Tanda tangan ${sp.ownerName}`} className="max-h-20 max-w-full object-contain" />
            )}
          </Signature>
        </div>
        {sp.coordinatorSignedAt && sp.coordinatorSignature && (
          <p className="text-[11px] text-muted-foreground">
            {sp.coordinatorName} menyetujui lewat aplikasi, {approvalTime(sp.coordinatorSignedAt)}.
          </p>
        )}
      </article>

      {(sp.canSign || sp.canAddSignature) && (
        <div className="space-y-2">
          {drawing ? (
            <SignaturePad onBlob={setSignature} disabled={signing} />
          ) : (
            <Button variant="outline" className="h-11 w-full" onClick={() => setDrawing(true)}>
              Gambar atau unggah tanda tangan
            </Button>
          )}
          {(sp.canSign || drawing) && (
            <Button onClick={sign} loading={signing} className="h-12 w-full">
              {sp.canSign ? <>Setuju &amp; tanda tangani</> : "Simpan tanda tangan"}
            </Button>
          )}
          {sp.canSign && (
            <p className="text-center text-xs text-muted-foreground">
              Namamu dan waktu persetujuan tercatat di surat, lalu surat dikirim ke {sp.userName}.
            </p>
          )}
        </div>
      )}

      <Button variant="outline" className="w-full" onClick={download} loading={downloading} disabled={!sp.canDownload}>
        <Download size={16} /> Unduh PDF
      </Button>
      {!complete && (
        <p className="text-center text-xs text-muted-foreground">
          {sp.userName} belum bisa melihat surat ini sampai {sp.coordinatorName ?? "koordinator"} menyetujui.
        </p>
      )}
    </div>
  );
}
