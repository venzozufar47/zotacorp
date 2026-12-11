"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SignaturePad } from "@/components/employment-contracts/SignaturePad";
import { createSpLetter, defaultSpSigner, type SpSigner } from "@/lib/actions/sp-letter.actions";
import {
  defaultLetter,
  letterTitle,
  parseLetter,
  validityText,
  type SanctionLevel,
  type SpLetter,
} from "@/lib/coaching/letter";
import { signatureToDataUrl } from "./signature";

const lines = (list: string[]) => list.join("\n");

/** Form SP yang urutannya sama dengan suratnya: pembuka, A, B, C, tanda tangan. */
export function SpLetterForm({
  userId,
  level,
  signers,
  onIssued,
}: {
  userId: string;
  level: SanctionLevel;
  signers: SpSigner[];
  onIssued: () => void;
}) {
  const [prevLevel, setPrevLevel] = useState(level);
  const [pembuka, setPembuka] = useState(() => defaultLetter(level).pembuka);
  const [dasar, setDasar] = useState<SpLetter["dasar"]>([{ judul: "", uraian: "" }]);
  const [bukti, setBukti] = useState("");
  const [perbaikan, setPerbaikan] = useState(() => defaultLetter(level).perbaikan);
  const [konsekuensi, setKonsekuensi] = useState(() => lines(defaultLetter(level).konsekuensi));
  const [sopReference, setSopReference] = useState("");
  const [signerFor, setSignerFor] = useState("");
  const [signerId, setSignerId] = useState("");
  const [signature, setSignature] = useState<Blob | null>(null);
  // Dinaikkan setelah terbit supaya kanvas tanda tangan kosong lagi.
  const [round, setRound] = useState(0);
  const [saving, setSaving] = useState(false);

  // Ganti tingkat: teks bawaan ikut berganti, teks yang sudah diubah dibiarkan.
  if (prevLevel !== level) {
    const before = defaultLetter(prevLevel);
    const after = defaultLetter(level);
    if (pembuka === before.pembuka) setPembuka(after.pembuka);
    if (konsekuensi === lines(before.konsekuensi)) setKonsekuensi(lines(after.konsekuensi));
    setPrevLevel(level);
  }

  // Ganti karyawan: pilih koordinator cabangnya sebagai penanda tangan awal.
  if (signerFor !== userId) {
    setSignerFor(userId);
    setSignerId("");
    if (userId) void defaultSpSigner(userId).then((id) => id && setSignerId((cur) => cur || id));
  }

  function setPoint(i: number, patch: Partial<SpLetter["dasar"][number]>) {
    setDasar((list) => list.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  }

  async function submit() {
    if (!userId) return toast.error("Pilih karyawan dulu");
    const parsed = parseLetter({ pembuka, dasar, bukti, perbaikan, konsekuensi: konsekuensi.split("\n") });
    if (!parsed.ok) return toast.error(parsed.error);
    if (!signerId) return toast.error("Pilih koordinator yang ikut tanda tangan");
    if (!signature) return toast.error("Bubuhkan tanda tangan Owner");
    setSaving(true);
    try {
      const res = await createSpLetter({
        userId,
        level,
        letter: parsed.letter,
        sopReference,
        coordinatorId: signerId,
        ownerSignature: await signatureToDataUrl(signature),
      });
      if (!res.ok) return toast.error(res.error);
      toast.success("Surat terbit. Menunggu tanda tangan koordinator.");
      const fresh = defaultLetter(level);
      setPembuka(fresh.pembuka);
      setDasar([{ judul: "", uraian: "" }]);
      setBukti("");
      setPerbaikan(fresh.perbaikan);
      setKonsekuensi(lines(fresh.konsekuensi));
      setSopReference("");
      setSignature(null);
      setRound((r) => r + 1);
      onIssued();
    } finally {
      setSaving(false);
    }
  }

  const available = signers.filter((s) => s.userId !== userId);
  const signerLabel = (s: SpSigner) => `${s.name} · ${s.role} ${s.branch}`;
  const selected = available.find((s) => s.userId === signerId);

  return (
    <div className="space-y-5 border-t border-border pt-4">
      <p className="text-center font-display text-base font-bold">{letterTitle(level)}</p>

      <div>
        <Label htmlFor="sp-pembuka">Paragraf pembuka</Label>
        <Textarea id="sp-pembuka" className="min-h-56 md:min-h-32" value={pembuka} onChange={(e) => setPembuka(e.target.value)} />
      </div>

      <fieldset className="space-y-3">
        <legend className="mb-2 text-sm font-bold">A. Dasar penerbitan</legend>
        {dasar.map((d, i) => (
          <div key={i} className="space-y-2 rounded-xl border border-border p-3">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold tabular-nums">{i + 1}.</span>
              <Input
                aria-label={`Judul dasar ${i + 1}`}
                placeholder="Judul, mis. Kedisiplinan waktu"
                value={d.judul}
                onChange={(e) => setPoint(i, { judul: e.target.value })}
              />
              {dasar.length > 1 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`Hapus dasar ${i + 1}`}
                  onClick={() => setDasar((list) => list.filter((_, j) => j !== i))}
                >
                  <Trash2 size={16} />
                </Button>
              )}
            </div>
            <Textarea
              aria-label={`Uraian dasar ${i + 1}`}
              placeholder="Fakta kejadian"
              value={d.uraian}
              onChange={(e) => setPoint(i, { uraian: e.target.value })}
            />
          </div>
        ))}
        <Button
          type="button"
          variant="outline"
          className="w-full"
          onClick={() => setDasar((list) => [...list, { judul: "", uraian: "" }])}
        >
          <Plus size={16} /> Tambah dasar
        </Button>
        <div>
          <Label htmlFor="sp-bukti">Bukti (opsional)</Label>
          <Input
            id="sp-bukti"
            placeholder="Mis. Rekaman CCTV disimpan Koordinator Toko dan Owner."
            value={bukti}
            onChange={(e) => setBukti(e.target.value)}
          />
        </div>
      </fieldset>

      <div>
        <Label htmlFor="sp-perbaikan" className="font-bold">B. Perbaikan yang diharapkan</Label>
        <Textarea id="sp-perbaikan" className="min-h-28" value={perbaikan} onChange={(e) => setPerbaikan(e.target.value)} />
      </div>

      <div className="space-y-1">
        <Label htmlFor="sp-konsekuensi" className="font-bold">C. Masa berlaku dan konsekuensi</Label>
        <p className="text-xs text-muted-foreground">{validityText(level)}</p>
        <Textarea id="sp-konsekuensi" className="min-h-32" value={konsekuensi} onChange={(e) => setKonsekuensi(e.target.value)} />
        <p className="text-xs text-muted-foreground">Satu butir per baris.</p>
      </div>

      <div>
        <Label htmlFor="sp-ref">Rujukan SOP (opsional)</Label>
        <Input
          id="sp-ref"
          placeholder="Mis. SOP bagian 6.8 / Perjanjian Kerja Pasal 9"
          value={sopReference}
          onChange={(e) => setSopReference(e.target.value)}
        />
      </div>

      <div>
        <Label>Koordinator yang ikut tanda tangan</Label>
        <Select value={signerId} onValueChange={(v) => v && setSignerId(v)}>
          <SelectTrigger className="w-full">
            <SelectValue placeholder="Pilih koordinator">{selected ? signerLabel(selected) : undefined}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {available.map((s) => (
              <SelectItem key={s.userId} value={s.userId}>
                {signerLabel(s)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div>
        <Label>Tanda tangan Owner</Label>
        <SignaturePad key={round} onBlob={setSignature} disabled={saving} />
      </div>

      <Button onClick={submit} loading={saving} className="w-full">
        Terbitkan {level.toUpperCase()}
      </Button>
    </div>
  );
}
