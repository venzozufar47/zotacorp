import Link from "next/link";
import { AlertTriangle, Smartphone } from "lucide-react";
import { formatIDR } from "@/lib/cashflow/format";

export interface BranchCashCardProps {
  branch: string;
  /** Rekening kas cabang (buku transaksinya). */
  href: string;
  /** Nota Shopee/Seabank cabang ini; null bila belum ada. */
  notaHref: string | null;
  posHref: string;
  /** "Shopee" atau "Seabank". */
  walletName: string;
  loading: boolean;
  /** null = belum bisa dihitung (mis. laci belum pernah dihitung). */
  laci: number | null;
  pengadaan: number | null;
  dompet: number | null;
}

const rp = (n: number) => `${n < 0 ? "−" : ""}Rp ${formatIDR(Math.abs(n))}`;

/** Satu kartu uang cabang: laci kasir + uang pengadaan + dompet petugas. */
export function BranchCashCard(p: BranchCashCardProps) {
  const parts = [
    { label: "Laci kasir", value: p.laci },
    { label: "Uang pengadaan", value: p.pengadaan },
    { label: p.walletName, value: p.dompet },
  ];
  const complete = parts.every((x) => x.value !== null);
  const total = complete ? parts.reduce((s, x) => s + (x.value as number), 0) : null;
  const minus = parts.some((x) => x.value !== null && x.value < 0);

  return (
    <div className="relative isolate flex aspect-[85.6/53.98] w-full flex-col justify-between gap-2 overflow-hidden rounded-2xl bg-foreground p-4 text-background transition-shadow focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 hover:shadow-lg">
      <svg aria-hidden viewBox="0 0 320 200" preserveAspectRatio="xMaxYMid slice" className="pointer-events-none absolute inset-0 h-full w-full">
        <circle cx="300" cy="-6" r="104" fill="currentColor" opacity="0.07" />
        <g fill="none" stroke="currentColor" strokeWidth="1" opacity="0.12">
          <rect x="214" y="70" width="132" height="76" rx="8" transform="rotate(-12 280 108)" />
          <rect x="228" y="84" width="132" height="76" rx="8" transform="rotate(-6 294 122)" />
          <circle cx="294" cy="122" r="16" />
        </g>
      </svg>
      <Link href={p.href} aria-label={`Lihat transaksi kas ${p.branch}`} className="absolute inset-0 z-10 rounded-2xl focus-visible:outline-none" />

      <div className="relative">
        <p className="text-xs font-semibold uppercase tracking-widest opacity-80">Kas {p.branch}</p>
        {p.loading ? (
          <span className="mt-1 block h-8 w-40 animate-pulse rounded-md bg-current opacity-20" aria-label="Menghitung saldo…" />
        ) : (
          <p className="mt-0.5 text-2xl font-semibold tabular-nums">{total === null ? "Belum lengkap" : rp(total)}</p>
        )}
      </div>

      <dl className="relative grid grid-cols-3 gap-2 border-t border-current/20 pt-2">
        {parts.map((x) => (
          <div key={x.label} className="min-w-0">
            <dt className="truncate text-xs opacity-75">{x.label}</dt>
            <dd className="truncate text-sm font-semibold tabular-nums">
              {p.loading ? "…" : x.value === null ? "—" : rp(x.value)}
            </dd>
          </div>
        ))}
      </dl>

      <div className="relative flex items-center justify-between gap-2">
        {minus ? (
          <p className="inline-flex items-center gap-1 text-xs font-semibold">
            <AlertTriangle size={13} aria-hidden /> Ada saldo minus, perlu dicek
          </p>
        ) : (
          <span />
        )}
        <div className="flex gap-1.5">
          {p.notaHref && (
            <Link href={p.notaHref} className="relative z-20 inline-flex h-9 items-center rounded-full border border-current/40 px-3 text-xs font-semibold hover:bg-current/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              Nota {p.walletName}
            </Link>
          )}
          <Link href={p.posHref} aria-label={`Buka POS ${p.branch}`} className="relative z-20 inline-flex h-9 items-center gap-1.5 rounded-full border border-current/40 px-3 text-xs font-semibold hover:bg-current/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <Smartphone size={13} aria-hidden /> POS
          </Link>
        </div>
      </div>
    </div>
  );
}
