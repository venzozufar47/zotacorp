import Link from "next/link";
import { Lock, Smartphone } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatIDR } from "@/lib/cashflow/format";

export interface AccountCardProps {
  href: string;
  name: string;
  /** Jenis rekening, mis. "Bank Jago" atau "Cash". */
  bankLabel: string;
  kind: "bank" | "kas" | "dompet";
  accountNumber: string | null;
  /** null = saldo masih dihitung. */
  balance: number | null;
  lastDate: string | null;
  /** Bulan terakhir yang dikunci, mis. "Sep 2026". */
  lockedThrough?: string | null;
  note?: string | null;
  posHref?: string | null;
}

/** Hiasan kartu: lingkaran dan garis gelombang di sudut. Murni dekoratif. */
function Ornamen() {
  return (
    <svg aria-hidden viewBox="0 0 320 200" preserveAspectRatio="xMaxYMid slice" className="pointer-events-none absolute inset-0 h-full w-full">
      <circle cx="292" cy="18" r="92" fill="currentColor" opacity="0.07" />
      <circle cx="248" cy="196" r="118" fill="currentColor" opacity="0.05" />
      <g fill="none" stroke="currentColor" strokeWidth="1" opacity="0.14">
        <path d="M-10 150 C 60 118, 120 182, 190 150 S 290 112, 340 140" />
        <path d="M-10 164 C 60 132, 120 196, 190 164 S 290 126, 340 154" />
        <path d="M-10 178 C 60 146, 120 210, 190 178 S 290 140, 340 168" />
      </g>
    </svg>
  );
}

/** Chip kartu dan tanda nirsentuh. */
function Chip() {
  return (
    <svg aria-hidden viewBox="0 0 64 28" className="h-7 w-16">
      <rect x="0.5" y="0.5" width="35" height="27" rx="5" fill="var(--pop-amber)" opacity="0.92" />
      <g fill="none" stroke="var(--foreground)" strokeWidth="1" opacity="0.35">
        <path d="M0 9.5h11M0 18.5h11M25 9.5h11M25 18.5h11" />
        <rect x="11" y="5.5" width="14" height="17" rx="4" />
        <path d="M18 .5v5M18 22.5v5" />
      </g>
      <g fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" opacity="0.7">
        <path d="M45 10c2 2.4 2 5.6 0 8" />
        <path d="M50 7.5c3.6 3.8 3.6 9.2 0 13" />
        <path d="M55 5c5.2 5 5.2 13 0 18" />
      </g>
    </svg>
  );
}

/** "•••• 6789" dari nomor rekening; null bila tidak ada. */
function tersamar(no: string | null): string | null {
  const digits = (no ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? `•••• ${digits.slice(-4)}` : null;
}

export function AccountCard(p: AccountCardProps) {
  const dompet = p.kind === "dompet";
  const nomor = tersamar(p.accountNumber);
  return (
    <div
      className={cn(
        "group relative isolate flex min-h-44 flex-col justify-between overflow-hidden rounded-3xl p-5 transition-shadow",
        "focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 hover:shadow-lg",
        p.kind === "bank" && "bg-[image:var(--grad-teal)] text-primary-foreground",
        p.kind === "kas" && "bg-foreground text-background",
        dompet && "border border-border bg-card text-foreground"
      )}
    >
      <Ornamen />
      {/* Seluruh kartu bisa diklik; tombol POS berada di lapisan atasnya. */}
      <Link href={p.href} aria-label={`Lihat transaksi ${p.name}`} className="absolute inset-0 z-10 rounded-3xl focus-visible:outline-none" />

      <div className="relative flex items-start justify-between gap-3">
        <p className="text-xs font-semibold uppercase tracking-widest opacity-80">{p.bankLabel}</p>
        {p.lockedThrough && (
          <p className="inline-flex items-center gap-1 text-xs opacity-80">
            <Lock size={11} aria-hidden /> s/d {p.lockedThrough}
          </p>
        )}
      </div>

      <div className="relative flex items-end justify-between gap-3">
        <div className="min-w-0">
          {p.balance === null ? (
            <span className="block h-7 w-40 animate-pulse rounded-md bg-current opacity-20" aria-label="Menghitung saldo…" />
          ) : (
            <p className="truncate text-2xl font-semibold tabular-nums">Rp {formatIDR(p.balance)}</p>
          )}
          {p.note && <p className="mt-0.5 text-xs opacity-75">{p.note}</p>}
        </div>
        {!dompet && <Chip />}
      </div>

      <div className="relative flex items-end justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate font-display text-sm font-semibold">{p.name}</p>
          <p className="truncate text-xs opacity-75">
            {[nomor, p.lastDate && `data s/d ${p.lastDate}`].filter(Boolean).join(" · ") || "Belum ada transaksi"}
          </p>
        </div>
        {p.posHref && (
          <Link
            href={p.posHref}
            aria-label={`Buka POS ${p.name}`}
            className="relative z-20 inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-current px-3 text-xs font-semibold hover:bg-current/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Smartphone size={13} aria-hidden /> POS
          </Link>
        )}
      </div>
    </div>
  );
}
