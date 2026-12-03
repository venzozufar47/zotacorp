"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { TrendingUp, Trophy, Clock, Calendar, Download } from "lucide-react";
import { PosShell } from "./PosShell";
import { PosDateRangePicker } from "./PosDateRangePicker";
import type { PosInsights } from "@/lib/actions/pos-insights.actions";
import { formatRp, formatRpCompact } from "@/lib/cashflow/format";
import {
  jakartaDateMinusDays,
  jakartaDateString,
} from "@/lib/utils/jakarta";

interface Props {
  accountName: string;
  basePath: string;
  range: { from: string; to: string };
  insights: PosInsights | null;
  error: string | null;
  isAdmin: boolean;
  /** True kalau scope viewer = 'insights_only' — rail cuma tampilkan tab
   *  Insights, tab lain (POS/Katalog/Saldo/Stok/Pesanan/Riwayat) disembunyikan. */
  insightsOnly?: boolean;
}

const PERIOD_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 7, label: "7 hari" },
  { value: 30, label: "30 hari" },
  { value: 90, label: "90 hari" },
];

/** Preset di dalam kalender. Sengaja TIDAK mengulang Hari ini/Kemarin/N-hari
 *  yang sudah jadi chip di baris atas — yang di sini adalah rentang kalender
 *  yang repot dipilih manual. */
const CALENDAR_PRESETS = [
  { id: "thisWeek" as const, label: "Minggu ini" },
  { id: "thisMonth" as const, label: "Bulan ini" },
  { id: "lastMonth" as const, label: "Bulan lalu" },
  { id: "ytd" as const, label: "Tahun berjalan" },
];

function daysBetweenInclusive(from: string, to: string): number {
  const a = new Date(from + "T00:00:00Z").getTime();
  const b = new Date(to + "T00:00:00Z").getTime();
  return Math.round((b - a) / 86_400_000) + 1;
}

const DOW_LABELS = ["Min", "Sen", "Sel", "Rab", "Kam", "Jum", "Sab"];

function formatDate(iso: string, opts: Intl.DateTimeFormatOptions = {}): string {
  return new Date(iso + "T00:00:00").toLocaleDateString("id-ID", {
    day: "numeric",
    month: "short",
    ...opts,
  });
}

function formatPctOf(part: number, total: number): string {
  if (total <= 0) return "0%";
  return `${Math.round((part / total) * 100)}%`;
}

/**
 * Trim daily series ke rentang aktif ±1 hari supaya hari-hari kosong
 * tidak menelan space chart. Kalau seluruh periode kosong, fallback
 * tampilkan full range.
 */
function trimToActiveDays<T extends { revenue: number }>(daily: T[]): T[] {
  const firstActive = daily.findIndex((d) => d.revenue > 0);
  if (firstActive === -1) return daily;
  let lastActive = -1;
  for (let i = daily.length - 1; i >= 0; i -= 1) {
    if (daily[i].revenue > 0) {
      lastActive = i;
      break;
    }
  }
  return daily.slice(
    Math.max(0, firstActive - 1),
    Math.min(daily.length, lastActive + 2)
  );
}

/**
 * Trim hourly series ke operating hours saja (jam pertama–terakhir
 * yang punya tx) + pad ±1 jam untuk konteks. Fallback 9–21 kalau tidak
 * ada data sama sekali.
 */
function trimToOperatingHours<T extends { hour: number; txCount: number }>(
  hourly: T[]
): T[] {
  const activeHours = hourly.filter((h) => h.txCount > 0);
  if (activeHours.length === 0) return hourly.slice(9, 22);
  const lo = Math.max(0, Math.min(...activeHours.map((h) => h.hour)) - 1);
  const hi = Math.min(23, Math.max(...activeHours.map((h) => h.hour)) + 1);
  return hourly.slice(lo, hi + 1);
}

export function PosInsightsClient({
  accountName,
  basePath,
  range,
  insights,
  error,
  isAdmin,
  insightsOnly = false,
}: Props) {
  const router = useRouter();
  const today = jakartaDateString(new Date());
  const periodDays = daysBetweenInclusive(range.from, range.to);
  const yesterday = jakartaDateMinusDays(today, 1);
  /** Active preset id — null = custom range. Single-day "today" /
   *  "yesterday" detected dari `from === to`; preset N-hari detected
   *  dari `to === today` + lebar window match. */
  type ActivePreset = "today" | "yesterday" | 7 | 30 | 90 | null;
  const activePreset: ActivePreset = (() => {
    if (range.from === today && range.to === today) return "today";
    if (range.from === yesterday && range.to === yesterday) return "yesterday";
    if (range.to === today) {
      const match = PERIOD_OPTIONS.find((o) => o.value === periodDays);
      if (match) return match.value as 7 | 30 | 90;
    }
    return null;
  })();
  const isCustom = activePreset == null;

  const [customOpen, setCustomOpen] = useState(false);

  // `basePath` WAJIB dipakai. URL internal `/pos/insights` tidak punya segmen
  // cabang, jadi guard [branch] membacanya sebagai cabang bernama "insights",
  // menolaknya, lalu melempar ke /pospare — setiap ganti periode berakhir di
  // halaman utama POS dan pilihan tanggalnya hilang.
  function applyPreset(value: number) {
    setCustomOpen(false);
    router.push(`${basePath}/insights?period=${value}`);
  }

  function applyCustom(from: string, to: string) {
    if (!from || !to) return;
    if (from > to) [from, to] = [to, from];
    setCustomOpen(false);
    router.push(`${basePath}/insights?from=${from}&to=${to}`);
  }

  type Shortcut =
    | "today"
    | "yesterday"
    | "thisWeek"
    | "thisMonth"
    | "lastMonth"
    | "ytd";

  // All math anchored in Jakarta YMD strings — local-time arithmetic
  // would shift "today/yesterday" by one day for users in 00:00-07:00
  // WIB (when the server's UTC clock is still on yesterday's date).
  const SHORTCUT_RANGES: Record<Shortcut, () => [string, string]> = {
    today: () => [today, today],
    yesterday: () => {
      const y = jakartaDateMinusDays(today, 1);
      return [y, y];
    },
    thisWeek: () => {
      // Senin sebagai awal minggu (ISO).
      const jsDow = new Date(today + "T00:00:00Z").getUTCDay();
      const offset = (jsDow === 0 ? 7 : jsDow) - 1;
      return [jakartaDateMinusDays(today, offset), today];
    },
    thisMonth: () => {
      const [y, m] = today.split("-");
      return [`${y}-${m}-01`, today];
    },
    lastMonth: () => {
      const [yStr, mStr] = today.split("-");
      const m = Number(mStr);
      const y = Number(yStr);
      const prevY = m === 1 ? y - 1 : y;
      const prevM = m === 1 ? 12 : m - 1;
      const lastDay = new Date(Date.UTC(prevY, prevM, 0)).getUTCDate();
      const pad = (n: number) => String(n).padStart(2, "0");
      return [
        `${prevY}-${pad(prevM)}-01`,
        `${prevY}-${pad(prevM)}-${pad(lastDay)}`,
      ];
    },
    ytd: () => [`${today.slice(0, 4)}-01-01`, today],
  };

  function applyShortcut(kind: Shortcut) {
    const [from, to] = SHORTCUT_RANGES[kind]();
    applyCustom(from, to);
  }

  const [downloading, setDownloading] = useState(false);
  const canDownload = !!insights && insights.summary.txCount > 0;
  async function handleDownloadExcel() {
    if (!insights) return;
    setDownloading(true);
    try {
      const { downloadPosInsightsExcel } = await import(
        "@/lib/pos/exportInsightsExcel"
      );
      await downloadPosInsightsExcel({ accountName, insights });
    } catch (e) {
      console.error("Excel export failed", e);
      toast.error("Gagal membuat file Excel");
    } finally {
      setDownloading(false);
    }
  }

  return (
    <PosShell
      outletName={accountName}
      basePath={basePath}
      isAdmin={isAdmin}
      insightsOnly={insightsOnly}
      active="insights"
      title="Insights Penjualan"
      subtitle={
        insights
          ? `${formatDate(insights.range.from)} – ${formatDate(insights.range.to)}`
          : undefined
      }
      showShiftPill={false}
    >
      <div className="max-w-3xl mx-auto px-4 py-5 space-y-5">

      <div className="space-y-1.5">
        <div className="flex flex-wrap gap-1.5 rounded-full border border-border bg-muted/40 p-1 w-fit">
          <button
            type="button"
            onClick={() => applyShortcut("today")}
            className={
              "px-3 py-1 text-xs font-semibold rounded-full transition " +
              (activePreset === "today"
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground")
            }
          >
            Hari ini
          </button>
          <button
            type="button"
            onClick={() => applyShortcut("yesterday")}
            className={
              "px-3 py-1 text-xs font-semibold rounded-full transition " +
              (activePreset === "yesterday"
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground")
            }
          >
            Kemarin
          </button>
          {PERIOD_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => applyPreset(opt.value)}
              className={
                "px-3 py-1 text-xs font-semibold rounded-full transition " +
                (activePreset === opt.value
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground")
              }
            >
              {opt.label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setCustomOpen((v) => !v)}
            aria-expanded={customOpen}
            className={
              "px-3 py-1 text-xs font-semibold rounded-full transition inline-flex items-center gap-1 " +
              (isCustom
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground")
            }
          >
            <Calendar size={11} />
            {isCustom
              ? `${formatDate(range.from)} – ${formatDate(range.to)}`
              : "Custom"}
          </button>
        </div>

        {/* Unduh laporan Excel (periode aktif). Disable kalau tidak ada
            transaksi di periode terpilih. */}
        <button
          type="button"
          onClick={handleDownloadExcel}
          disabled={!canDownload || downloading}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-border bg-card text-xs font-semibold text-foreground hover:bg-muted disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Download size={13} />
          {downloading ? "Menyiapkan…" : "Unduh Excel"}
        </button>

        {customOpen && (
          <PosDateRangePicker
            key={`${range.from}|${range.to}`}
            from={range.from}
            to={range.to}
            today={today}
            presets={CALENDAR_PRESETS.map((p) => ({
              id: p.id,
              label: p.label,
              range: SHORTCUT_RANGES[p.id],
            }))}
            onApply={applyCustom}
            onCancel={() => setCustomOpen(false)}
          />
        )}
      </div>

      {error ? (
        <div className="rounded-2xl border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
          Gagal load insights: {error}
        </div>
      ) : !insights || insights.summary.txCount === 0 ? (
        <div className="rounded-2xl border border-dashed border-border bg-muted/30 p-8 text-center">
          <p className="text-sm text-muted-foreground">
            Belum ada penjualan dari {formatDate(range.from)} sampai{" "}
            {formatDate(range.to)}.
          </p>
        </div>
      ) : (
        <InsightsBody insights={insights} />
      )}
      </div>
    </PosShell>
  );
}

function InsightsBody({ insights }: { insights: PosInsights }) {
  const { summary, topProducts, topVariants, daily, hourly, dow, dailyRevenueTarget } =
    insights;

  // Target ikut menentukan skala chart — supaya garis target selalu
  // kelihatan di dalam area chart walau semua bar di bawahnya (target
  // belum pernah tercapai di periode ini), bukan terpotong di luar.
  const maxDailyRevenue = useMemo(
    () => Math.max(1, dailyRevenueTarget ?? 0, ...daily.map((d) => d.revenue)),
    [daily, dailyRevenueTarget]
  );
  const maxHourly = useMemo(
    () => Math.max(1, ...hourly.map((h) => h.txCount)),
    [hourly]
  );
  const maxDow = useMemo(() => Math.max(1, ...dow.map((d) => d.txCount)), [dow]);

  const peakHour = useMemo(
    () => hourly.reduce((a, b) => (b.txCount > a.txCount ? b : a)),
    [hourly]
  );
  const peakDow = useMemo(
    () => dow.reduce((a, b) => (b.txCount > a.txCount ? b : a)),
    [dow]
  );

  return (
    <>
      <section className="grid grid-cols-2 gap-3">
        <SummaryCard
          label="Revenue"
          value={formatRp(summary.revenue)}
          sub={`${summary.txCount} transaksi`}
        />
        <SummaryCard
          label="Avg ticket"
          value={formatRp(Math.round(summary.avgTicket))}
          sub="per transaksi"
        />
        <SummaryCard
          label="Cash"
          value={formatRp(summary.cashRevenue)}
          sub={`${summary.cashCount} tx · ${formatPctOf(summary.cashRevenue, summary.revenue)}`}
        />
        <SummaryCard
          label="QRIS"
          value={formatRp(summary.qrisRevenue)}
          sub={`${summary.qrisCount} tx · ${formatPctOf(summary.qrisRevenue, summary.revenue)}`}
        />
        {summary.shopeeCount > 0 && (
          <SummaryCard
            label="Shopee"
            value={formatRp(summary.shopeeRevenue)}
            sub={`${summary.shopeeCount} tx · ${formatPctOf(summary.shopeeRevenue, summary.revenue)}`}
          />
        )}
        {summary.transferCount > 0 && (
          <SummaryCard
            label="Transfer"
            value={formatRp(summary.transferRevenue)}
            sub={`${summary.transferCount} tx · ${formatPctOf(summary.transferRevenue, summary.revenue)}`}
          />
        )}
        {summary.voidedCount > 0 && (
          <div className="col-span-2 rounded-xl border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
            {summary.voidedCount} transaksi dibatalkan di periode ini (tidak masuk revenue)
          </div>
        )}
      </section>

      <Section
        icon={<Trophy size={14} />}
        title="Produk paling laku"
        subtitle="Diurutkan berdasarkan qty terjual (level produk, varian di-aggregate)"
      >
        <RankList
          rows={topProducts.slice(0, 10).map((p, idx) => ({
            key: p.productName,
            rank: idx + 1,
            label: p.productName,
            primary: `${p.qty}×`,
            secondary: formatRp(p.revenue),
            barPct:
              topProducts.length > 0
                ? p.qty / Math.max(1, topProducts[0].qty)
                : 0,
          }))}
        />
      </Section>

      {topVariants.length > topProducts.length && (
        <Section
          icon={<Trophy size={14} />}
          title="Varian paling laku"
          subtitle="Per SKU — produk + varian dipisah"
        >
          <RankList
            rows={topVariants.slice(0, 10).map((v, idx) => ({
              key: v.name,
              rank: idx + 1,
              label: v.name,
              primary: `${v.qty}×`,
              secondary: formatRp(v.revenue),
              barPct:
                topVariants.length > 0
                  ? v.qty / Math.max(1, topVariants[0].qty)
                  : 0,
            }))}
          />
        </Section>
      )}

      <Section
        icon={<TrendingUp size={14} />}
        title={`Revenue harian (${insights.periodDays} hari)`}
        subtitle="Bar = revenue per tanggal — angka di atas bar"
      >
        <DailyRevenueChart
          slice={trimToActiveDays(daily)}
          maxDailyRevenue={maxDailyRevenue}
          target={dailyRevenueTarget}
        />
      </Section>

      <Section
        icon={<Clock size={14} />}
        title="Jam paling rame"
        subtitle={
          peakHour.txCount > 0
            ? `Puncak jam ${String(peakHour.hour).padStart(2, "0")}:00 (${peakHour.txCount} tx)`
            : "—"
        }
      >
        {(() => {
          const slice = trimToOperatingHours(hourly);
          return (
            <div className="flex items-end gap-1.5 h-32">
              {slice.map((h) => {
                const pct = (h.txCount / maxHourly) * 100;
                const isPeak = h.txCount === peakHour.txCount && h.txCount > 0;
                return (
                  <div
                    key={h.hour}
                    className="flex-1 flex flex-col items-center"
                    title={`${String(h.hour).padStart(2, "0")}:00 · ${h.txCount} tx · ${formatRp(h.revenue)}`}
                  >
                    <div className="w-full flex flex-col justify-end items-center h-24">
                      {h.txCount > 0 && (
                        <span
                          className={
                            "text-[10px] tabular-nums leading-none mb-0.5 " +
                            (isPeak
                              ? "font-bold text-emerald-700"
                              : "font-semibold text-foreground")
                          }
                        >
                          {h.txCount}
                        </span>
                      )}
                      <div
                        className={
                          "w-full rounded-t-[3px] transition " +
                          (isPeak
                            ? "bg-emerald-600"
                            : "bg-emerald-500/60 hover:bg-emerald-500")
                        }
                        style={{
                          height: `${pct}%`,
                          minHeight: h.txCount > 0 ? "3px" : 0,
                        }}
                      />
                    </div>
                    <span className="text-[10px] text-muted-foreground tabular-nums mt-1">
                      {String(h.hour).padStart(2, "0")}
                    </span>
                  </div>
                );
              })}
            </div>
          );
        })()}
      </Section>

      <Section
        icon={<Calendar size={14} />}
        title="Hari paling rame"
        subtitle={
          peakDow.txCount > 0
            ? `Puncak ${DOW_LABELS[peakDow.dow]} (${peakDow.txCount} tx)`
            : "—"
        }
      >
        <div className="flex items-end gap-2 h-24">
          {dow.map((d) => {
            const pct = (d.txCount / maxDow) * 100;
            return (
              <div
                key={d.dow}
                className="flex-1 flex flex-col items-center gap-1"
                title={`${DOW_LABELS[d.dow]} · ${d.txCount} tx · ${formatRp(d.revenue)}`}
              >
                <div className="w-full flex flex-col justify-end h-20">
                  <div
                    className="bg-amber-500/70 hover:bg-amber-500 transition rounded-t-sm"
                    style={{ height: `${pct}%`, minHeight: d.txCount > 0 ? "2px" : 0 }}
                  />
                </div>
                <span className="text-[10px] font-semibold text-muted-foreground">
                  {DOW_LABELS[d.dow]}
                </span>
              </div>
            );
          })}
        </div>
      </Section>
    </>
  );
}

function SummaryCard({
  label,
  value,
  sub,
}: {
  label: string;
  value: string;
  sub?: string;
}) {
  return (
    <div className="rounded-xl border border-border bg-card p-3">
      <p className="text-[10px] uppercase tracking-wider text-muted-foreground">
        {label}
      </p>
      <p className="font-semibold text-foreground tabular-nums mt-0.5 break-all">
        {value}
      </p>
      {sub && (
        <p className="text-[10px] text-muted-foreground tabular-nums mt-0.5">{sub}</p>
      )}
    </div>
  );
}

/**
 * Bar chart revenue harian dengan hover tooltip custom. Label statis
 * di atas bar tetap tampil untuk peak + sample (anti-tabrakan di slice
 * padat); hover memunculkan tooltip lengkap (tanggal + revenue + tx)
 * untuk SEMUA bar — termasuk yang label statisnya disembunyikan.
 *
 * `target` (migrasi 146, `bank_accounts.daily_revenue_target`) kalau ada
 * menggambar garis putus-putus + label nominal, dan mewarnai tiap bar
 * hijau (tercapai) / merah (belum) — menggantikan warna pink netral.
 * `maxDailyRevenue` dari caller SUDAH memasukkan `target` (lihat
 * `InsightsBody`), jadi garisnya dijamin selalu di dalam area chart
 * walau tidak ada satu hari pun yang menembus target.
 */
function DailyRevenueChart({
  slice,
  maxDailyRevenue,
  target,
}: {
  slice: Array<{ date: string; revenue: number; txCount: number }>;
  maxDailyRevenue: number;
  target: number | null;
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  const peakRev = Math.max(0, ...slice.map((d) => d.revenue));
  const dense = slice.length > 10;
  const targetPct =
    target != null ? Math.min(100, Math.max(0, (target / maxDailyRevenue) * 100)) : null;
  return (
    <>
      <div className="relative flex items-stretch gap-[3px] h-36 px-1">
        {/* Garis target — overlay diselaraskan persis dengan zona tinggi
            bar (h-32 di bawah row h-36) supaya skalanya sama-sama pakai
            maxDailyRevenue. pointer-events-none supaya tidak menutup
            hover bar di baliknya. */}
        {targetPct !== null && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-32 z-10">
            <div
              className="absolute inset-x-0 border-t-2 border-dashed border-foreground/40"
              style={{ bottom: `${targetPct}%` }}
            >
              <span className="absolute right-0 -top-4 whitespace-nowrap rounded bg-card px-1 text-[10px] font-semibold text-foreground shadow-sm">
                Target {formatRp(target!)}
              </span>
            </div>
          </div>
        )}
        {slice.map((d, idx) => {
          const heightPct = (d.revenue / maxDailyRevenue) * 100;
          const isPeak = d.revenue === peakRev && d.revenue > 0;
          const showLabel =
            d.revenue > 0 && (!dense || isPeak || idx % 3 === 0);
          const isHovered = hovered === idx;
          const hit = target != null && d.revenue >= target;
          const barColorClass =
            target == null
              ? isPeak
                ? "bg-primary"
                : isHovered
                  ? "bg-primary/90"
                  : "bg-primary/60 hover:bg-primary/80"
              : hit
                ? isHovered
                  ? "bg-success/90"
                  : "bg-success/70 hover:bg-success/90"
                : isHovered
                  ? "bg-destructive/80"
                  : "bg-destructive/55 hover:bg-destructive/75";
          return (
            <div
              key={d.date}
              className="flex-1 min-w-[3px] flex flex-col items-center relative cursor-pointer"
              onMouseEnter={() => setHovered(idx)}
              onMouseLeave={() =>
                setHovered((h) => (h === idx ? null : h))
              }
            >
              {/* Hover tooltip — muncul instan di atas kolom bar. */}
              {isHovered && (
                <div className="absolute top-0 left-1/2 -translate-x-1/2 z-20 pointer-events-none rounded-lg bg-foreground text-background px-2.5 py-1.5 shadow-lg whitespace-nowrap">
                  <p className="text-[11px] font-semibold leading-tight">
                    {formatDate(d.date, {
                      weekday: "short",
                      day: "numeric",
                      month: "short",
                    })}
                  </p>
                  <p className="text-[12.5px] font-bold tabular-nums leading-tight mt-0.5">
                    {formatRp(d.revenue)}
                  </p>
                  <p className="text-[10px] opacity-75 tabular-nums leading-tight">
                    {d.txCount} transaksi
                  </p>
                </div>
              )}
              <div className="w-full flex flex-col justify-end items-center h-32">
                {showLabel && (
                  <span
                    className={
                      "text-[10px] tabular-nums leading-none mb-0.5 whitespace-nowrap " +
                      (isPeak
                        ? target == null
                          ? "font-bold text-primary"
                          : "font-bold text-foreground"
                        : "font-semibold text-foreground")
                    }
                  >
                    {formatRpCompact(d.revenue)}
                  </span>
                )}
                <div
                  className={"w-full rounded-t-[3px] transition " + barColorClass}
                  style={{
                    height: `${heightPct}%`,
                    minHeight: d.revenue > 0 ? "3px" : 0,
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
      <div className="flex justify-between text-[10px] text-muted-foreground mt-1.5 px-1 tabular-nums">
        <span>{formatDate(slice[0].date, { weekday: "short" })}</span>
        {slice.length > 4 && (
          <span>
            {formatDate(slice[Math.floor(slice.length / 2)].date, {
              weekday: "short",
            })}
          </span>
        )}
        <span>
          {formatDate(slice[slice.length - 1].date, {
            weekday: "short",
          })}
        </span>
      </div>
    </>
  );
}

function Section({
  icon,
  title,
  subtitle,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-2xl border border-border bg-card p-4">
      <header className="flex items-center gap-2 mb-3">
        <span className="inline-flex items-center justify-center size-7 rounded-full bg-primary/10 text-primary">
          {icon}
        </span>
        <div className="min-w-0">
          <h2 className="font-semibold text-foreground text-sm">{title}</h2>
          {subtitle && (
            <p className="text-[11px] text-muted-foreground">{subtitle}</p>
          )}
        </div>
      </header>
      {children}
    </section>
  );
}

function RankList({
  rows,
}: {
  rows: Array<{
    key: string;
    rank: number;
    label: string;
    primary: string;
    secondary: string;
    barPct: number;
  }>;
}) {
  if (rows.length === 0) {
    return (
      <p className="text-xs text-muted-foreground text-center py-4">
        Belum ada data.
      </p>
    );
  }
  return (
    <ul className="space-y-1.5">
      {rows.map((r) => (
        <li key={r.key} className="relative">
          <div
            className="absolute inset-y-0 left-0 rounded-lg bg-primary/10"
            style={{ width: `${Math.max(2, r.barPct * 100)}%` }}
          />
          <div className="relative flex items-center gap-3 px-2.5 py-1.5">
            <span className="text-[10px] font-bold text-muted-foreground tabular-nums w-5">
              {r.rank}
            </span>
            <span className="flex-1 min-w-0 text-xs font-medium text-foreground truncate">
              {r.label}
            </span>
            <span className="text-xs font-semibold tabular-nums text-foreground whitespace-nowrap">
              {r.primary}
            </span>
            <span className="text-[10px] text-muted-foreground tabular-nums whitespace-nowrap">
              {r.secondary}
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}
