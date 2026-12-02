"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { LayoutDashboard, Clock, Receipt, Wallet, Cake, Factory, Inbox, Camera, Coins, Ticket, Smartphone, PackageSearch, ClipboardCheck, ClipboardList, Target, Users, Megaphone } from "lucide-react";
import { cn } from "@/lib/utils";
import { useTranslation } from "@/lib/i18n/LanguageProvider";
import { HamburgerMenu, type MenuViewer } from "./HamburgerMenu";

export function Sidebar({
  className,
  hasFinance = false,
  hasCash = false,
  hasCakeOrders = false,
  hasCakeProduction = false,
  hasCakeFinance = false,
  hasYeoboBooth = false,
  hasMetaAds = false,
  hasTickets = false,
  hasSosmed = false,
  hasSimCards = false,
  hasSopOwner = false,
  hasProcurement = false,
  has360Eval = false,
  hasTeam = false,
  assignmentCount = 0,
  ticketCount = 0,
  teamCount = 0,
  me = null,
}: {
  className?: string;
  /** Show the "Keuangan" tab for users with at least one rekening assignment. */
  hasFinance?: boolean;
  /** Show the "Kas" tab only for users assigned to a Yeobo Space cash rekening. */
  hasCash?: boolean;
  hasCakeOrders?: boolean;
  hasCakeProduction?: boolean;
  /** Tab "Finance Cake" untuk admin Haengbocake (cake_finance_admins). */
  hasCakeFinance?: boolean;
  /** Show the "Yeobo Booth" tab for users in the yeobo_booth_admins allowlist. */
  hasYeoboBooth?: boolean;
  /** Show the "Meta Ads" tab for users in the meta_ads_viewers allowlist. */
  hasMetaAds?: boolean;
  /** Show "Tiket" tab for Yeobo Space employees / Kepala Studio. */
  hasTickets?: boolean;
  /** Menu "Sosmed" untuk pengisi laporan sosmed mingguan (social_report_editors). */
  hasSosmed?: boolean;
  hasSimCards?: boolean;
  hasSopOwner?: boolean;
  /** Tab "Pengadaan" untuk staf yang ditugaskan memantau stok bahan. */
  hasProcurement?: boolean;
  /** Show "Evaluasi" tab for users with ≥1 pending peer evaluation. */
  has360Eval?: boolean;
  /** Menu "Tim" untuk Team leader (punya >= 1 anggota) — read-only. */
  hasTeam?: boolean;
  /** Jumlah transaksi yang di-assign ke user & masih "Needs Assignment". */
  assignmentCount?: number;
  /** Tiket yang menunggu tindakan saya (angka penanda menu Tiket). */
  ticketCount?: number;
  /** Izin dan bukti telat anggota yang menunggu keputusanku (angka penanda menu Tim). */
  teamCount?: number;
  me?: MenuViewer | null;
}) {
  const pathname = usePathname();
  const { t } = useTranslation();

  const navItems = [
    { href: "/dashboard", icon: LayoutDashboard, label: t.nav.home, color: "bg-primary" },
    { href: "/attendance", icon: Clock, label: t.nav.attendance, color: "bg-pop-pink" },
    { href: "/payslips", icon: Receipt, label: t.nav.payslips, color: "bg-tertiary" },
    ...(hasTickets
      ? [{ href: "/tickets", icon: Ticket, label: "Tiket", color: "bg-tertiary", badge: ticketCount }]
      : []),
    ...(hasSosmed
      ? [{ href: "/sosmed", icon: Megaphone, label: "Sosmed", color: "bg-pop-pink" }]
      : []),
    ...(hasTeam
      ? [{ href: "/tim", icon: Users, label: "Tim", color: "bg-quaternary", badge: teamCount }]
      : []),
    ...(has360Eval
      ? [{ href: "/evaluasi", icon: ClipboardCheck, label: "Evaluasi", color: "bg-pop-pink" }]
      : []),
    ...(hasSimCards
      ? [
          {
            href: "/sim-cards",
            icon: Smartphone,
            label: "Kartu SIM",
            color: "bg-quaternary",
          },
        ]
      : []),
    ...(hasSopOwner
      ? [{ href: "/sop-saya", icon: ClipboardList, label: "SOP saya", color: "bg-quaternary" }]
      : []),
    ...(hasProcurement
      ? [
          {
            href: "/pengadaan",
            icon: PackageSearch,
            label: "Pengadaan",
            color: "bg-pop-emerald",
          },
        ]
      : []),
    ...(hasCakeOrders
      ? [{ href: "/cake-orders", icon: Cake, label: "Cake", color: "bg-pop-pink" }]
      : []),
    ...(hasCakeProduction
      ? [
          {
            href: "/cake-production",
            icon: Factory,
            label: "Produksi",
            color: "bg-tertiary",
          },
        ]
      : []),
    ...(hasCakeFinance
      ? [
          {
            href: "/admin/cake-orders",
            icon: Cake,
            label: "Finance Cake",
            color: "bg-pop-emerald",
          },
        ]
      : []),
    ...(hasCash
      ? [
          {
            href: "/cash",
            icon: Coins,
            label: "Kas",
            color: "bg-pop-emerald",
          },
        ]
      : []),
    ...(hasFinance
      ? [
          {
            href: "/admin/finance",
            icon: Wallet,
            label: "Keuangan",
            color: "bg-pop-emerald",
          },
        ]
      : []),
    ...(hasYeoboBooth
      ? [
          {
            href: "/admin/yeobo-booth",
            icon: Camera,
            label: "Yeobo Booth",
            color: "bg-pop-emerald",
          },
        ]
      : []),
    ...(hasMetaAds
      ? [
          {
            href: "/admin/ads",
            icon: Target,
            label: "Meta Ads",
            color: "bg-pop-pink",
          },
        ]
      : []),
    ...(assignmentCount > 0
      ? [
          {
            href: "/assignments",
            icon: Inbox,
            label: "Assignment",
            color: "bg-pop-pink",
            badge: assignmentCount,
          },
        ]
      : []),
  ];

  return (
    <aside className={cn("flex flex-col w-60 bg-background border-r-2 border-foreground h-screen sticky top-0", className)}>
      {/* Brand — icon-only (tosca) mirrors admin treatment; reads well on all three themes' light sidebar surfaces */}
      <div className="px-6 py-6 border-b-2 border-foreground">
        <Link prefetch={false} href="/dashboard" className="inline-flex items-center gap-2 group">
          <img
            src="/zota-corp-logo-tosca.png"
            alt="Zota Corp"
            className="h-10 w-auto select-none"
          />
        </Link>
        <p className="eyebrow mt-2 text-muted-foreground">Workspace</p>
      </div>

      {/* Nav — scrolls internally so the footer (profile menu) stays pinned
          and reachable even when there are many nav items on short screens. */}
      <nav className="flex-1 min-h-0 overflow-y-auto px-3 py-4 space-y-1.5">
        {navItems.map((item) => {
          const { href, icon: Icon, label, color } = item;
          const badge = "badge" in item ? item.badge : undefined;
          const active = pathname === href || pathname.startsWith(href + "/");
          return (
            <Link prefetch={false}
              key={href}
              href={href}
              className={cn(
                "group/nav flex items-center gap-3 px-3 py-2.5 rounded-full text-sm font-medium transition-all duration-200",
                active
                  ? "bg-foreground text-background font-bold"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              )}
            >
              <span
                className={cn(
                  "flex items-center justify-center size-7 rounded-full border-2 border-foreground transition-transform duration-200",
                  active ? color + " text-foreground" : "bg-card text-muted-foreground group-hover/nav:rotate-[-6deg]"
                )}
              >
                <Icon size={14} strokeWidth={2.5} />
              </span>
              <span className="flex-1">{label}</span>
              {badge !== undefined && badge > 0 && (
                <span
                  className={cn(
                    "min-w-5 h-5 px-1.5 inline-flex items-center justify-center rounded-full text-[10px] font-bold border-2 border-foreground",
                    active ? "bg-background text-foreground" : "bg-pop-pink text-foreground"
                  )}
                >
                  {badge}
                </span>
              )}
            </Link>
          );
        })}
      </nav>

      {/* Profile / Settings / Sign out — collapsed into one hamburger menu
          so the primary sidebar keeps a tight 3-item focus. */}
      <div className="px-3 py-4 border-t-2 border-foreground">
        <HamburgerMenu variant="sidebar" me={me} />
      </div>
    </aside>
  );
}
