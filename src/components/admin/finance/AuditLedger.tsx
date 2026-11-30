"use client";

import { Fragment, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { ChevronDown, ChevronLeft, ChevronRight, Download, Lock, Paperclip, Search, SlidersHorizontal, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { formatIDR } from "@/lib/cashflow/format";
import { getCashflowAttachmentUrl } from "@/lib/actions/cashflow-attachments.actions";
import {
  applyFilter,
  byCategory,
  byCounterparty,
  counterparty,
  effectiveMonth,
  EMPTY_FILTER,
  filterFromParams,
  filterToParams,
  NO_VALUE,
  TRANSFER_CATEGORY,
  periodRange,
  PERIODS,
  QUICK_VIEWS,
  toCsv,
  totals,
  type AuditFilter,
  type AuditRow,
  type Group,
} from "@/lib/cashflow/audit";

export interface LedgerRow extends AuditRow {
  attachmentPath: string | null;
  bankLineId: string | null;
}

export interface LedgerDecision {
  bankLineId: string;
  reason: string;
  createdAt: string;
}

interface Props {
  rows: LedgerRow[];
  accountName: string;
  /** YYYY-MM-DD dari server (WIB), supaya pintasan periode sama di server dan klien. */
  today: string;
  /** Bulan (YYYY-MM) yang sudah dikunci. */
  lockedMonths: string[];
  decisions: LedgerDecision[];
  /** Saldo berjalan tidak ditampilkan bila rekening tidak punya saldo tercetak. */
  showBalance: boolean;
}

type View = "transaksi" | "kategori" | "penerima";

const PAGE = 50;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
const shortDate = (d: string) => `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(2, 4)}`;
const monthLabel = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const rp = (n: number) => formatIDR(n);

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card text-foreground hover:bg-muted"
      )}
    >
      {children}
    </button>
  );
}

function Amount({ row }: { row: AuditRow }) {
  return row.credit > 0 ? (
    <span className="font-semibold text-success">+{rp(row.credit)}</span>
  ) : (
    <span className="font-semibold text-foreground">−{rp(row.debit)}</span>
  );
}

export function AuditLedger({ rows, accountName, today, lockedMonths, decisions, showBalance }: Props) {
  const params = useSearchParams();
  const [filter, setFilterState] = useState<AuditFilter>(() => filterFromParams(new URLSearchParams(params.toString())));
  const [view, setView] = useState<View>("transaksi");
  const [panel, setPanel] = useState(false);
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);

  function setFilter(patch: Partial<AuditFilter>) {
    const next = { ...filter, ...patch };
    setFilterState(next);
    setPage(1);
    setOpen(null);
    // Filter disimpan di URL (bisa dibagikan, bertahan saat kembali) tanpa memuat ulang data dari server.
    const q = filterToParams(next).toString();
    window.history.replaceState(null, "", q ? `?${q}` : window.location.pathname);
  }

  const filtered = useMemo(() => applyFilter(rows, filter), [rows, filter]);
  const sum = useMemo(() => totals(filtered), [filtered]);
  const locked = useMemo(() => new Set(lockedMonths), [lockedMonths]);
  const reasons = useMemo(() => {
    const m = new Map<string, LedgerDecision[]>();
    for (const d of decisions) m.set(d.bankLineId, [...(m.get(d.bankLineId) ?? []), d]);
    return m;
  }, [decisions]);
  const lineCount = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of rows) if (r.bankLineId) m.set(r.bankLineId, (m.get(r.bankLineId) ?? 0) + 1);
    return m;
  }, [rows]);

  // Angka di pilihan kategori/cabang dihitung dari hasil filter lain, jadi tidak menjanjikan baris yang tidak ada.
  const categoryOptions = useMemo(
    () => byCategory(applyFilter(rows, { ...filter, categories: [], transfers: true })),
    [rows, filter]
  );
  const branchOptions = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of applyFilter(rows, { ...filter, branches: [] }))
      m.set(r.branch ?? NO_VALUE, (m.get(r.branch ?? NO_VALUE) ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]);
  }, [rows, filter]);

  // Berapa baris pindah dana yang sedang tidak ditampilkan oleh filter ini.
  const hiddenTransfers = useMemo(
    () =>
      filter.transfers || filter.categories.includes(TRANSFER_CATEGORY)
        ? 0
        : applyFilter(rows, { ...filter, transfers: true }).length - filtered.length,
    [rows, filter, filtered]
  );

  const sourceOptions = useMemo(
    () => [...new Set(rows.map((r) => r.source).filter((v): v is string => !!v))].sort(),
    [rows]
  );

  const activePeriod = PERIODS.find((p) => {
    const r = periodRange(p.id, today);
    return r.from === filter.from && r.to === filter.to;
  })?.id;
  const activeQuick = QUICK_VIEWS.find(
    (q) => filter.categories.length > 0 && filter.categories.every((c) => q.categories.includes(c))
  )?.id;

  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  const activeChips: { label: string; clear: Partial<AuditFilter> }[] = [
    ...(filter.from || filter.to
      ? [{ label: `${filter.from ? shortDate(filter.from) : "awal"} s/d ${filter.to ? shortDate(filter.to) : "kini"}`, clear: { from: "", to: "" } }]
      : []),
    ...(filter.basis === "periode" ? [{ label: "Menurut periode beban", clear: { basis: "tanggal" as const } }] : []),
    ...filter.categories.map((c) => ({ label: c, clear: { categories: filter.categories.filter((x) => x !== c) } })),
    ...filter.branches.map((b) => ({ label: b, clear: { branches: filter.branches.filter((x) => x !== b) } })),
    ...(filter.direction !== "semua" ? [{ label: filter.direction === "masuk" ? "Uang masuk" : "Uang keluar", clear: { direction: "semua" as const } }] : []),
    ...(filter.min !== null ? [{ label: `Min ${rp(filter.min)}`, clear: { min: null } }] : []),
    ...(filter.max !== null ? [{ label: `Maks ${rp(filter.max)}`, clear: { max: null } }] : []),
    ...(filter.query ? [{ label: `“${filter.query}”`, clear: { query: "" } }] : []),
    ...(filter.incomplete ? [{ label: "Belum lengkap", clear: { incomplete: false } }] : []),
    ...(filter.transfers ? [{ label: "Termasuk pindah dana", clear: { transfers: false } }] : []),
    ...filter.sources.map((s) => ({ label: `Sumber: ${s}`, clear: { sources: filter.sources.filter((x) => x !== s) } })),
  ];

  function exportCsv() {
    const blob = new Blob(["﻿" + toCsv(filtered)], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${accountName.replace(/\s+/g, "_")}_${today}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  async function openAttachment(id: string) {
    const res = await getCashflowAttachmentUrl(id);
    if (!res.ok || !res.data) return void toast.error(res.ok ? "Gagal membuka bukti" : res.error);
    window.open(res.data.url, "_blank", "noopener");
  }

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE));
  const current = Math.min(page, pages);
  const pageRows = filtered.slice((current - 1) * PAGE, current * PAGE);

  return (
    <section aria-label="Audit transaksi" className="space-y-3">
      <div className="space-y-2 rounded-2xl border border-border bg-card p-3">
        <div className="flex flex-col gap-2 lg:flex-row lg:items-center">
          <div className="relative flex-1">
            <Search size={15} aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              value={filter.query}
              onChange={(e) => setFilter({ query: e.target.value })}
              placeholder="Cari nama, catatan, kategori…"
              aria-label="Cari transaksi"
              className="h-10 pl-9"
            />
          </div>
          <div role="group" aria-label="Periode" className="flex gap-1.5 overflow-x-auto pb-0.5">
            {PERIODS.map((p) => (
              <Chip key={p.id} active={activePeriod === p.id} onClick={() => setFilter(periodRange(p.id, today))}>
                {p.label}
              </Chip>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div role="group" aria-label="Pintasan kategori" className="flex max-w-full gap-1.5 overflow-x-auto pb-0.5">
            {QUICK_VIEWS.map((q) => (
              <Chip
                key={q.id}
                active={activeQuick === q.id}
                onClick={() => setFilter({ categories: activeQuick === q.id ? [] : q.categories })}
              >
                {q.label}
              </Chip>
            ))}
          </div>
          <div className="ml-auto flex gap-1.5">
            <Button type="button" variant="outline" size="sm" aria-expanded={panel} onClick={() => setPanel(!panel)} className="h-9 gap-1.5">
              <SlidersHorizontal size={14} aria-hidden />
              Filter
              <ChevronDown size={14} aria-hidden className={cn("transition-transform", panel && "rotate-180")} />
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={exportCsv} disabled={filtered.length === 0} className="h-9 gap-1.5">
              <Download size={14} aria-hidden />
              CSV
            </Button>
          </div>
        </div>

        {sourceOptions.length > 1 && (
          <div role="group" aria-label="Sumber uang" className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-muted-foreground">Sumber uang</span>
            {sourceOptions.map((s) => (
              <Chip key={s} active={filter.sources.includes(s)} onClick={() => setFilter({ sources: toggle(filter.sources, s) })}>
                {s}
              </Chip>
            ))}
          </div>
        )}

        {panel && (
          <div className="grid gap-4 border-t border-border pt-3 md:grid-cols-2">
            <fieldset className="space-y-1.5">
              <legend className="text-xs font-semibold text-muted-foreground">Rentang tanggal</legend>
              <div className="flex items-center gap-2">
                <Input type="date" aria-label="Dari tanggal" value={filter.from} onChange={(e) => setFilter({ from: e.target.value })} className="h-10" />
                <span className="text-xs text-muted-foreground">s/d</span>
                <Input type="date" aria-label="Sampai tanggal" value={filter.to} onChange={(e) => setFilter({ to: e.target.value })} className="h-10" />
              </div>
              <label className="flex min-h-9 items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={filter.basis === "periode"}
                  onChange={(e) => setFilter({ basis: e.target.checked ? "periode" : "tanggal" })}
                />
                Hitung menurut periode beban (gaji Oktober yang dibayar November masuk Oktober)
              </label>
            </fieldset>

            <fieldset className="space-y-1.5">
              <legend className="text-xs font-semibold text-muted-foreground">Arah dan nominal</legend>
              <div className="flex gap-1.5">
                {(["semua", "masuk", "keluar"] as const).map((d) => (
                  <Chip key={d} active={filter.direction === d} onClick={() => setFilter({ direction: d })}>
                    {d === "semua" ? "Semua" : d === "masuk" ? "Masuk" : "Keluar"}
                  </Chip>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <Input type="number" inputMode="numeric" aria-label="Nominal minimum" placeholder="Min" value={filter.min ?? ""} onChange={(e) => setFilter({ min: e.target.value === "" ? null : Number(e.target.value) })} className="h-10" />
                <Input type="number" inputMode="numeric" aria-label="Nominal maksimum" placeholder="Maks" value={filter.max ?? ""} onChange={(e) => setFilter({ max: e.target.value === "" ? null : Number(e.target.value) })} className="h-10" />
              </div>
              <label className="flex min-h-9 items-center gap-2 text-xs">
                <input type="checkbox" className="size-4 accent-primary" checked={filter.incomplete} onChange={(e) => setFilter({ incomplete: e.target.checked })} />
                Hanya yang belum punya kategori atau cabang
              </label>
            </fieldset>

            <fieldset className="space-y-1.5 md:col-span-2">
              <legend className="text-xs font-semibold text-muted-foreground">Kategori</legend>
              <div className="flex flex-wrap gap-1.5">
                {categoryOptions.map((c) => (
                  <Chip key={c.key} active={filter.categories.includes(c.key)} onClick={() => setFilter({ categories: toggle(filter.categories, c.key) })}>
                    {c.key} <span className="font-normal tabular-nums opacity-70">{c.count}</span>
                  </Chip>
                ))}
              </div>
            </fieldset>

            {branchOptions.length > 1 && (
              <fieldset className="space-y-1.5 md:col-span-2">
                <legend className="text-xs font-semibold text-muted-foreground">Cabang</legend>
                <div className="flex flex-wrap gap-1.5">
                  {branchOptions.map(([b, n]) => (
                    <Chip key={b} active={filter.branches.includes(b)} onClick={() => setFilter({ branches: toggle(filter.branches, b) })}>
                      {b} <span className="font-normal tabular-nums opacity-70">{n}</span>
                    </Chip>
                  ))}
                </div>
              </fieldset>
            )}
          </div>
        )}

        {activeChips.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-border pt-2">
            {activeChips.map((c, i) => (
              <button
                key={`${i}-${c.label}`}
                type="button"
                onClick={() => setFilter(c.clear)}
                aria-label={`Hapus filter ${c.label}`}
                className="inline-flex h-8 items-center gap-1 rounded-full bg-primary/10 px-2.5 text-xs font-medium text-primary hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {c.label}
                <X size={12} aria-hidden />
              </button>
            ))}
            <button type="button" onClick={() => setFilter(EMPTY_FILTER)} className="h-8 px-2 text-xs font-semibold text-muted-foreground hover:text-foreground">
              Hapus semua
            </button>
          </div>
        )}
      </div>

      <dl aria-live="polite" className="grid grid-cols-2 gap-px overflow-hidden rounded-2xl border border-border bg-border sm:grid-cols-4">
        {[
          { label: "Transaksi", value: sum.count.toLocaleString("id-ID"), tone: "" },
          { label: "Masuk", value: rp(sum.masuk), tone: "text-success" },
          { label: "Keluar", value: rp(sum.keluar), tone: "" },
          { label: "Selisih", value: `${sum.net < 0 ? "−" : ""}${rp(Math.abs(sum.net))}`, tone: sum.net < 0 ? "text-destructive" : "" },
        ].map((s) => (
          <div key={s.label} className="bg-card px-3 py-2">
            <dt className="text-xs text-muted-foreground">{s.label}</dt>
            <dd className={cn("text-sm font-semibold tabular-nums sm:text-base", s.tone)}>{s.value}</dd>
          </div>
        ))}
      </dl>

      {hiddenTransfers > 0 && (
        <p className="text-xs text-muted-foreground">
          {hiddenTransfers.toLocaleString("id-ID")} baris pindah dana tidak dihitung.{" "}
          <button type="button" onClick={() => setFilter({ transfers: true })} className="font-semibold text-primary hover:underline">
            Tampilkan
          </button>
        </p>
      )}

      <div role="tablist" aria-label="Tampilan" className="flex gap-4 border-b border-border">
        {([
          ["transaksi", "Transaksi"],
          ["kategori", "Per kategori"],
          ["penerima", "Per penerima / pengirim"],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            role="tab"
            type="button"
            aria-selected={view === id}
            onClick={() => setView(id)}
            className={cn(
              "-mb-px h-10 border-b-2 text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              view === id ? "border-primary text-primary" : "border-transparent text-muted-foreground hover:text-foreground"
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {filtered.length === 0 ? (
        <div className="space-y-2 rounded-2xl border border-dashed border-border p-8 text-center">
          <p className="text-sm text-muted-foreground">Tidak ada transaksi yang cocok dengan filter ini.</p>
          <Button type="button" variant="outline" size="sm" onClick={() => setFilter(EMPTY_FILTER)}>
            Hapus semua filter
          </Button>
        </div>
      ) : view === "kategori" ? (
        <GroupTable
          label="Kategori"
          groups={byCategory(filtered)}
          onPick={(key) => {
            setFilter({ categories: [key] });
            setView("transaksi");
          }}
        />
      ) : view === "penerima" ? (
        <GroupTable
          label="Penerima / pengirim"
          groups={byCounterparty(filtered)}
          onPick={(key) => {
            setFilter({ query: key.toLowerCase() });
            setView("transaksi");
          }}
        />
      ) : (
        <>
          <div className="overflow-hidden rounded-2xl border border-border bg-card">
            <table className="w-full table-fixed text-sm">
              <thead className="border-b border-border text-left text-xs text-muted-foreground">
                <tr>
                  <th className="w-20 px-3 py-2 font-medium sm:w-24">Tanggal</th>
                  <th className="px-2 py-2 font-medium">Keterangan</th>
                  <th className="hidden w-44 px-2 py-2 font-medium md:table-cell">Kategori</th>
                  <th className="w-32 px-3 py-2 text-right font-medium">Nominal</th>
                  {showBalance && <th className="hidden w-32 px-3 py-2 text-right font-medium lg:table-cell">Saldo</th>}
                </tr>
              </thead>
              <tbody>
                {pageRows.map((r) => {
                  const expanded = open === r.id;
                  const history = r.bankLineId ? reasons.get(r.bankLineId) ?? [] : [];
                  const split = r.bankLineId ? (lineCount.get(r.bankLineId) ?? 1) > 1 : false;
                  return (
                    <Fragment key={r.id}>
                      <tr
                        onClick={() => setOpen(expanded ? null : r.id)}
                        className={cn("cursor-pointer border-b border-border/60 align-top hover:bg-muted/60", expanded && "bg-muted/60")}
                      >
                        <td className="px-3 py-2 text-xs tabular-nums text-muted-foreground">
                          <button
                            type="button"
                            aria-expanded={expanded}
                            aria-label={`Detail transaksi ${shortDate(r.date)}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setOpen(expanded ? null : r.id);
                            }}
                            className="whitespace-nowrap rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {shortDate(r.date)}
                          </button>
                        </td>
                        <td className="px-2 py-2">
                          <p className="truncate font-medium text-foreground">{counterparty(r)}</p>
                          <p className="truncate text-xs text-muted-foreground">
                            {split && <span className="mr-1.5 font-semibold text-primary">Pecahan</span>}
                            {r.source && r.source !== "Kas" && <span className="mr-1.5 font-semibold text-foreground">{r.source}</span>}
                            {r.notes || r.transactionDetails || "Tanpa catatan"}
                          </p>
                          <p className="truncate text-xs text-muted-foreground md:hidden">
                            {r.category ?? NO_VALUE} · {r.branch ?? NO_VALUE}
                          </p>
                        </td>
                        <td className="hidden px-2 py-2 md:table-cell">
                          <p className={cn("truncate text-xs font-medium", !r.category && "text-destructive")}>{r.category ?? NO_VALUE}</p>
                          <p className="truncate text-xs text-muted-foreground">{r.branch ?? NO_VALUE}</p>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">
                          <Amount row={r} />
                        </td>
                        {showBalance && (
                          <td className="hidden whitespace-nowrap px-3 py-2 text-right text-xs tabular-nums text-muted-foreground lg:table-cell">
                            {r.runningBalance !== null ? rp(r.runningBalance) : "—"}
                          </td>
                        )}
                      </tr>
                      {expanded && (
                        <tr className="border-b border-border bg-muted/40">
                          <td colSpan={showBalance ? 5 : 4} className="px-3 py-3">
                            <dl className="grid gap-x-6 gap-y-2 text-xs sm:grid-cols-2">
                              <Detail label="Sumber / tujuan" value={r.sourceDestination ?? r.description} />
                              <Detail label="Jenis" value={r.transactionDetails} />
                              <Detail label="Catatan" value={r.notes} />
                              <Detail label="Waktu" value={`${shortDate(r.date)}${r.time ? `, ${r.time.slice(0, 5)}` : ""}`} />
                              <Detail label="Kategori dan cabang" value={`${r.category ?? NO_VALUE} · ${r.branch ?? NO_VALUE}`} />
                              <Detail label="Periode beban" value={monthLabel(effectiveMonth(r))} />
                              <Detail label="Sumber uang" value={r.source ?? null} />
                              {history.map((d) => (
                                <Detail key={d.createdAt + d.reason} label={`Alasan, ${shortDate(d.createdAt.slice(0, 10))}`} value={d.reason} />
                              ))}
                            </dl>
                            <div className="mt-2 flex flex-wrap items-center gap-3">
                              {locked.has(r.date.slice(0, 7)) && (
                                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                                  <Lock size={12} aria-hidden /> Bulan ini sudah dikunci
                                </span>
                              )}
                              {r.attachmentPath && (
                                <Button type="button" variant="outline" size="sm" onClick={() => void openAttachment(r.id)} className="gap-1.5">
                                  <Paperclip size={13} aria-hidden /> Lihat bukti
                                </Button>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          {pages > 1 && (
            <nav aria-label="Halaman" className="flex items-center justify-end gap-2 text-xs text-muted-foreground">
              <span className="tabular-nums">
                {(current - 1) * PAGE + 1}–{Math.min(current * PAGE, filtered.length)} dari {filtered.length.toLocaleString("id-ID")}
              </span>
              <Button type="button" variant="outline" size="sm" aria-label="Halaman sebelumnya" disabled={current === 1} onClick={() => setPage(current - 1)}>
                <ChevronLeft size={14} aria-hidden />
              </Button>
              <Button type="button" variant="outline" size="sm" aria-label="Halaman berikutnya" disabled={current === pages} onClick={() => setPage(current + 1)}>
                <ChevronRight size={14} aria-hidden />
              </Button>
            </nav>
          )}
        </>
      )}
    </section>
  );
}

function Detail({ label, value }: { label: string; value: string | null }) {
  if (!value) return null;
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="break-words font-medium text-foreground">{value}</dd>
    </div>
  );
}

const GROUP_LIMIT = 30;

function GroupTable({ label, groups, onPick }: { label: string; groups: Group[]; onPick: (key: string) => void }) {
  const [all, setAll] = useState(false);
  const max = Math.max(1, ...groups.map((g) => g.masuk + g.keluar));
  const shown = all ? groups : groups.slice(0, GROUP_LIMIT);
  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-card">
      <table className="w-full table-fixed text-sm">
        <thead className="border-b border-border text-left text-xs text-muted-foreground">
          <tr>
            <th className="px-3 py-2 font-medium">{label}</th>
            <th className="w-14 px-2 py-2 text-right font-medium">Baris</th>
            <th className="hidden w-32 px-2 py-2 text-right font-medium sm:table-cell">Masuk</th>
            <th className="w-32 px-3 py-2 text-right font-medium">Keluar</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((g) => (
            <tr key={g.key} className="border-b border-border/60 last:border-0 hover:bg-muted/60">
              <td className="px-3 py-1.5">
                <button
                  type="button"
                  onClick={() => onPick(g.key)}
                  className="block w-full truncate rounded text-left font-medium hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {g.key}
                </button>
                <span aria-hidden className="mt-1 block h-1 rounded-full bg-muted">
                  <span className="block h-1 rounded-full bg-primary/60" style={{ width: `${((g.masuk + g.keluar) / max) * 100}%` }} />
                </span>
              </td>
              <td className="px-2 py-1.5 text-right text-xs tabular-nums text-muted-foreground">{g.count}</td>
              <td className="hidden px-2 py-1.5 text-right tabular-nums text-success sm:table-cell">{g.masuk ? rp(g.masuk) : "—"}</td>
              <td className="px-3 py-1.5 text-right tabular-nums">{g.keluar ? rp(g.keluar) : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {groups.length > GROUP_LIMIT && (
        <button type="button" onClick={() => setAll(!all)} className="h-10 w-full border-t border-border text-xs font-semibold text-primary hover:bg-muted">
          {all ? "Tampilkan lebih sedikit" : `Tampilkan semua (${groups.length})`}
        </button>
      )}
    </div>
  );
}
