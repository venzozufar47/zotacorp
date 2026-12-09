"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Building2, Camera, Landmark, Loader2, ShoppingBag, Wallet, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { formatRp } from "@/lib/cashflow/format";
import { compressImageStrict, MAX_EDGE_DOCUMENT } from "@/lib/images/compress-image";
import { walletLabel } from "@/lib/procurement/wallet-label";
import {
  discardPurchaseReceipt,
  getPaymentOptions,
  payPurchase,
  uploadPurchaseReceipt,
  type MoneySource,
  type PaymentOptions,
  type PurchaseView,
} from "@/lib/actions/procurement-purchases.actions";

/** Lembar "Bayar": pilih uang pembayar, (opsional) ubah tanggal dan foto bukti, lalu tandai lunas. */
export function PayPurchaseDialog({ purchase, today, onClose }: { purchase: PurchaseView; today: string; onClose: () => void }) {
  const router = useRouter();
  const [opts, setOpts] = useState<PaymentOptions | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [source, setSource] = useState<MoneySource | null>(null);
  const [paidDate, setPaidDate] = useState(today);
  const [moreOpen, setMoreOpen] = useState(false);
  const [proofPath, setProofPath] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [saving, startSaving] = useTransition();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const bu = purchase.businessUnit;

  useEffect(() => {
    let cancelled = false;
    getPaymentOptions(bu).then((res) => {
      if (cancelled) return;
      if (!res.ok || !res.data) setError(res.ok ? "Gagal memuat pilihan uang" : res.error);
      else setOpts(res.data);
    });
    return () => {
      cancelled = true;
    };
  }, [bu]);

  async function onPickProof(file: File | null) {
    if (!file) return;
    setUploading(true);
    try {
      const small = await compressImageStrict(file, { maxDim: MAX_EDGE_DOCUMENT });
      const form = new FormData();
      form.set("businessUnit", bu);
      form.set("file", small);
      const res = await uploadPurchaseReceipt(form);
      if (!res.ok || !res.data) return void toast.error(res.ok ? "Gagal mengunggah foto" : res.error);
      if (proofPath) void discardPurchaseReceipt({ businessUnit: bu, path: proofPath });
      setProofPath(res.data.path);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal memproses foto");
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  function close() {
    if (proofPath) void discardPurchaseReceipt({ businessUnit: bu, path: proofPath });
    onClose();
  }

  function submit() {
    if (!source) return;
    startSaving(async () => {
      const res = await payPurchase({ id: purchase.id, source, paidDate: source === "laci" ? undefined : paidDate, proofPath });
      if (!res.ok) return void toast.error(res.error);
      toast.success("Nota ditandai lunas");
      setProofPath(null);
      onClose();
      router.refresh();
    });
  }

  const cards: { key: MoneySource; icon: React.ReactNode; title: string; desc: string; balance?: number | null; off?: string | null }[] = opts
    ? [
        { key: "pengadaan", icon: <Wallet size={18} />, title: "Uang pengadaan", desc: "Uang yang kamu bawa", balance: opts.walletBalance },
        { key: "laci", icon: <Landmark size={18} />, title: "Uang laci kasir", desc: "Mengurangi kas laci, hanya hari ini", off: opts.laci ? null : (opts.laciReason ?? "Belum bisa dipakai") },
        { key: "shopee", icon: <ShoppingBag size={18} />, title: walletLabel(bu), desc: "Dari transferan owner", balance: opts.shopeeBalance },
        { key: "rekening", icon: <Building2 size={18} />, title: "Dibayar owner", desc: "Owner sudah transfer ke supplier" },
      ]
    : [];
  const short = (b: number | null | undefined) => (b == null ? undefined : formatRp(b));
  const low = (src: MoneySource) =>
    src === "pengadaan" && opts?.walletBalance != null && purchase.total > opts.walletBalance
      ? opts.walletBalance
      : src === "shopee" && opts?.shopeeBalance != null && purchase.total > opts.shopeeBalance
        ? opts.shopeeBalance
        : null;

  return (
    <div className="fixed inset-0 z-[70] flex items-end justify-center bg-black/40 sm:items-center" role="dialog" aria-modal="true" aria-label="Bayar nota">
      <div className="max-h-[92dvh] w-full max-w-md space-y-4 overflow-y-auto rounded-t-2xl bg-background p-4 pb-6 sm:rounded-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs text-muted-foreground">Bayar ke</p>
            <h2 className="truncate font-display text-base font-bold">{purchase.vendor ?? "Tanpa nama toko"}</h2>
            <p className="font-display text-xl font-extrabold tabular-nums">{formatRp(purchase.total)}</p>
          </div>
          <button type="button" onClick={close} aria-label="Tutup" className="grid size-10 place-items-center rounded-full text-muted-foreground active:bg-muted">
            <X size={18} />
          </button>
        </div>

        <div className="space-y-2">
          <h3 className="text-sm font-semibold">Uangnya dari mana?</h3>
          {error ? (
            <p className="text-sm text-destructive">{error}</p>
          ) : !opts ? (
            <div className="grid place-items-center py-6 text-muted-foreground">
              <Loader2 className="animate-spin" />
            </div>
          ) : (
            <div role="radiogroup" aria-label="Uang pembayar" className="space-y-2">
              {cards.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  role="radio"
                  aria-checked={source === c.key}
                  disabled={!!c.off}
                  onClick={() => setSource(c.key)}
                  className={cn(
                    "flex min-h-14 w-full items-center gap-3 rounded-xl border px-3 py-2 text-left transition disabled:opacity-50",
                    source === c.key ? "border-primary bg-primary/10" : "border-border bg-card active:bg-muted"
                  )}
                >
                  <span className="text-muted-foreground">{c.icon}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-semibold">{c.title}</span>
                    <span className="block text-xs text-muted-foreground">{c.off ?? c.desc}</span>
                  </span>
                  {short(c.balance) && <span className="shrink-0 text-xs font-semibold tabular-nums text-muted-foreground">{short(c.balance)}</span>}
                </button>
              ))}
            </div>
          )}
          {source && low(source) != null && (
            <p className="text-xs font-semibold text-destructive">
              Melebihi saldo ({formatRp(low(source)!)}): saldo jadi −{formatRp(purchase.total - low(source)!)}.
            </p>
          )}
        </div>

        <details open={moreOpen} onToggle={(e) => setMoreOpen((e.target as HTMLDetailsElement).open)} className="text-sm">
          <summary className="cursor-pointer list-none py-1 text-xs font-semibold text-primary [&::-webkit-details-marker]:hidden">
            {moreOpen ? "Sembunyikan" : "Tanggal bayar & bukti bayar"}
          </summary>
          <div className="space-y-3 pt-2">
            <label className="flex items-center justify-between gap-3 text-xs">
              <span className="font-semibold text-muted-foreground">Tanggal bayar</span>
              {source === "laci" ? (
                <span className="rounded-full border border-border px-3 py-2 font-semibold text-muted-foreground">Hari ini</span>
              ) : (
                <input
                  type="date"
                  value={paidDate}
                  min={purchase.purchaseDate}
                  max={today}
                  onChange={(e) => setPaidDate(e.target.value || today)}
                  className="h-10 rounded-lg border border-border bg-background px-2 text-sm"
                />
              )}
            </label>
            <input ref={fileRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => void onPickProof(e.target.files?.[0] ?? null)} />
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              disabled={uploading || saving}
              className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-dashed border-border text-sm font-semibold text-muted-foreground active:bg-muted disabled:opacity-60"
            >
              {uploading ? <Loader2 size={16} className="animate-spin" /> : <Camera size={16} />}
              {proofPath ? "Bukti bayar siap · foto ulang" : "Foto bukti bayar (opsional)"}
            </button>
          </div>
        </details>

        <Button type="button" className="w-full" onClick={submit} disabled={!source || saving || uploading} loading={saving}>
          Tandai lunas
        </Button>
      </div>
    </div>
  );
}
