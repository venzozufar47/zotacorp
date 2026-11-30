import Link from "next/link";
import { Lock, Smartphone } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatIDR } from "@/lib/cashflow/format";
import { BANK_COLORS } from "@/lib/cashflow/bank-display";
import type { BankCode } from "@/lib/cashflow/types";

export interface AccountCardProps {
  href: string;
  name: string;
  /** Jenis rekening, mis. "Bank Jago" atau "Cash". */
  bankLabel: string;
  kind: "bank" | "kas" | "dompet";
  /** Menentukan warna dan motif kartu bank. */
  bank: BankCode;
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

/**
 * Motif per bank, terinspirasi warna kartunya (bukan logo resmi): pita emas untuk Mandiri, bentuk bulat bertumpuk
 * untuk Jago, lingkaran sepusat untuk BCA. Bank lain memakai ornamen umum.
 */
function Motif({ bank }: { bank: BankCode }) {
  const svg = "pointer-events-none absolute inset-0 h-full w-full";
  if (bank === "mandiri")
    return (
      <svg aria-hidden viewBox="0 0 320 200" preserveAspectRatio="xMaxYMid slice" className={svg}>
        <path d="M-10 66 C 62 22, 118 96, 190 58 S 288 8, 336 30 L 336 52 C 284 34, 252 68, 190 84 S 70 62, -10 96 Z" fill="var(--pop-amber)" opacity="0.5" />
        <path d="M-10 90 C 70 50, 124 118, 196 82 S 290 34, 336 56" fill="none" stroke="var(--pop-amber)" strokeWidth="2.5" opacity="0.85" />
        <circle cx="292" cy="196" r="96" fill="currentColor" opacity="0.06" />
      </svg>
    );
  if (bank === "jago")
    return (
      <svg aria-hidden viewBox="0 0 320 200" preserveAspectRatio="xMaxYMid slice" className={svg}>
        <circle cx="272" cy="44" r="66" fill="var(--card)" opacity="0.28" />
        <circle cx="318" cy="118" r="58" fill="var(--card)" opacity="0.18" />
        <rect x="196" y="132" width="132" height="132" rx="46" fill="var(--card)" opacity="0.2" transform="rotate(-14 262 198)" />
        <circle cx="212" cy="30" r="13" fill="var(--card)" opacity="0.4" />
      </svg>
    );
  if (bank === "bca")
    return (
      <svg aria-hidden viewBox="0 0 320 200" preserveAspectRatio="xMaxYMid slice" className={svg}>
        <g fill="none" stroke="currentColor">
          {[34, 62, 90, 118, 146].map((r, i) => (
            <circle key={r} cx="288" cy="40" r={r} strokeWidth="1.5" opacity={0.22 - i * 0.03} />
          ))}
        </g>
        <path d="M-10 176 C 90 142, 190 210, 336 150 L 336 210 L -10 210 Z" fill="currentColor" opacity="0.08" />
      </svg>
    );
  return <Ornamen />;
}

/** Nama bank bergaya seperti di kartunya. */
function Wordmark({ bank, label }: { bank: BankCode; label: string }) {
  if (bank === "mandiri") return <p className="font-display text-lg font-semibold lowercase italic leading-none">mandiri</p>;
  if (bank === "jago") return <p className="font-display text-lg font-bold leading-none">Jago</p>;
  if (bank === "bca") return <p className="font-display text-lg font-bold italic leading-none tracking-wide">BCA</p>;
  return <p className="text-xs font-semibold uppercase tracking-widest opacity-80">{label}</p>;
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
  const isBank = p.kind === "bank";
  // Teks putih di atas jingga Jago tidak terbaca, jadi kartunya memakai teks gelap.
  const terang = p.bank === "jago";
  const nomor = tersamar(p.accountNumber);
  return (
    <div
      style={
        isBank
          ? { background: `linear-gradient(135deg, ${BANK_COLORS[p.bank]} 0%, color-mix(in srgb, ${BANK_COLORS[p.bank]} 72%, ${terang ? "var(--pop-amber)" : "black"}) 100%)` }
          : undefined
      }
      className={cn(
        "group relative isolate flex aspect-[85.6/53.98] w-full flex-col justify-between overflow-hidden rounded-2xl p-5 transition-shadow",
        "focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 hover:shadow-lg",
        isBank && (terang ? "text-foreground" : "text-primary-foreground"),
        p.kind === "kas" && "bg-foreground text-background",
        dompet && "border border-border bg-card text-foreground"
      )}
    >
      {isBank ? <Motif bank={p.bank} /> : <Ornamen />}
      {/* Seluruh kartu bisa diklik; tombol POS berada di lapisan atasnya. */}
      <Link href={p.href} aria-label={`Lihat transaksi ${p.name}`} className="absolute inset-0 z-10 rounded-2xl focus-visible:outline-none" />

      <div className="relative flex items-start justify-between gap-3">
        <Wordmark bank={p.bank} label={p.bankLabel} />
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
