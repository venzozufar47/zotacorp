"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  createSpLetter,
  getSpContext,
  type SpContext,
  type SpSigner,
} from "@/lib/actions/sp-letter.actions";
import {
  atasanTitle,
  defaultLetter,
  letterTitle,
  parseLetter,
  validityText,
  type SanctionLevel,
  type SpLetter,
} from "@/lib/coaching/letter";

const lines = (list: string[]) => list.join("\n");

/** Nilai pilihan "tanpa koordinator" di daftar penanda tangan. */
const OWNER_ONLY = "owner";

/** Form SP yang urutannya sama dengan suratnya: pembuka, A, B, C, persetujuan. */
export function SpLetterForm({
  userId,
  level,
  onIssued,
}: {
  userId: string;
  level: SanctionLevel;
  onIssued: () => void;
}) {
  const [loaded, setLoaded] = useState<{ userId: string; context: SpContext } | null>(null);
  const [picked, setPicked] = useState<{ userId: string; id: string } | null>(null);
  const context = loaded?.userId === userId ? loaded.context : null;
  const signerId =
    picked?.userId === userId
      ? picked.id
      : (context?.defaultSignerId ?? (context?.ownerOnlyAllowed ? OWNER_ONLY : ""));
  const selected = context?.signers.find((s) => s.userId === signerId);
  const atasan = selected ? atasanTitle(selected.role) : signerId === OWNER_ONLY ? null : "Koordinator Toko";
  const defaults = defaultLetter(level, { unit: context?.unit, atasan });

  const [seen, setSeen] = useState(defaults);
  const [pembuka, setPembuka] = useState(defaults.pembuka);
  const [dasar, setDasar] = useState<SpLetter["dasar"]>(defaults.dasar);
  const [bukti, setBukti] = useState("");
  const [perbaikan, setPerbaikan] = useState(defaults.perbaikan);
  const [konsekuensi, setKonsekuensi] = useState(lines(defaults.konsekuensi));
  const [sopReference, setSopReference] = useState("");
  const [saving, setSaving] = useState(false);

  // Tingkat, unit, atau atasan berganti: teks bawaan ikut berganti, teks yang sudah diubah dibiarkan.
  if (
    seen.pembuka !== defaults.pembuka ||
    seen.perbaikan !== defaults.perbaikan ||
    lines(seen.konsekuensi) !== lines(defaults.konsekuensi)
  ) {
    if (pembuka === seen.pembuka) setPembuka(defaults.pembuka);
    if (perbaikan === seen.perbaikan) setPerbaikan(defaults.perbaikan);
    if (konsekuensi === lines(seen.konsekuensi)) setKonsekuensi(lines(defaults.konsekuensi));
    setSeen(defaults);
  }

  useEffect(() => {
    if (!userId) return;
    // Jawaban untuk karyawan yang sudah diganti diabaikan, supaya tidak menimpa pilihan terbaru.
    let current = true;
    getSpContext(userId)
      .then((c) => current && c && setLoaded({ userId, context: c }))
      .catch(() => current && toast.error("Gagal memuat penanda tangan. Pilih ulang karyawannya."));
    return () => {
      current = false;
    };
  }, [userId]);

  function setPoint(i: number, patch: Partial<SpLetter["dasar"][number]>) {
    setDasar((list) => list.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  }

  async function submit() {
    if (!userId) return toast.error("Pilih karyawan dulu");
    const parsed = parseLetter({ pembuka, dasar, bukti, perbaikan, konsekuensi: konsekuensi.split("\n") });
    if (!parsed.ok) return toast.error(parsed.error);
    if (!signerId) return toast.error("Pilih koordinator yang menyetujui");
    setSaving(true);
    try {
      const res = await createSpLetter({
        userId,
        level,
        letter: parsed.letter,
        sopReference,
        coordinatorId: signerId === OWNER_ONLY ? null : signerId,
      });
      if (!res.ok) return toast.error(res.error);
      toast.success(
        signerId === OWNER_ONLY
          ? "Surat terbit dan terkirim ke karyawan."
          : "Surat terbit. Dikirim ke karyawan setelah disetujui."
      );
      const fresh = defaultLetter(level, { unit: context?.unit, atasan });
      setPembuka(fresh.pembuka);
      setDasar(fresh.dasar);
      setBukti("");
      setPerbaikan(fresh.perbaikan);
      setKonsekuensi(lines(fresh.konsekuensi));
      setSopReference("");
      onIssued();
    } finally {
      setSaving(false);
    }
  }

  const signerLabel = (s: SpSigner) => [`${s.name} · ${s.role}`, s.branch].filter(Boolean).join(" ");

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
        <Label>Yang menyetujui</Label>
        <Select value={signerId} onValueChange={(v) => v && setPicked({ userId, id: v })}>
          <SelectTrigger className="w-full">
            <SelectValue placeholder={userId ? "Pilih penanda tangan" : "Pilih karyawan dulu"}>
              {selected ? signerLabel(selected) : signerId === OWNER_ONLY ? "Owner saja" : undefined}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {context?.signers.map((s) => (
              <SelectItem key={s.userId} value={s.userId}>
                {signerLabel(s)}
              </SelectItem>
            ))}
            {context?.ownerOnlyAllowed && <SelectItem value={OWNER_ONLY}>Owner saja</SelectItem>}
          </SelectContent>
        </Select>
        <p className="mt-1 text-xs text-muted-foreground">Tanda tangan Owner terpasang otomatis saat terbit.</p>
      </div>

      <Button onClick={submit} loading={saving} className="w-full">
        Terbitkan {level.toUpperCase()}
      </Button>
    </div>
  );
}
