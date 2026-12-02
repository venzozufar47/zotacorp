"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { LayoutDashboard, Clock, Receipt, Wallet, Cake, Factory, Inbox, Camera, Coins, Ticket, Smartphone, PackageSearch, ClipboardCheck, ClipboardList, Target, Users, Megaphone } from "lucide-react";
import { cn } from "@/lib/utils";
import { useTranslation } from "@/lib/i18n/LanguageProvider";
import { HamburgerMenu, type MenuViewer } from "./HamburgerMenu";

export function BottomNav({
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
  hasFinance?: boolean;
  hasCash?: boolean;
  hasCakeOrders?: boolean;
  hasCakeProduction?: boolean;
  hasCakeFinance?: boolean;
  hasYeoboBooth?: boolean;
  /** Show the "Meta Ads" tab for users in the meta_ads_viewers allowlist. */
  hasMetaAds?: boolean;
  hasTickets?: boolean;
  /** Menu "Sosmed" untuk pengisi laporan sosmed mingguan (social_report_editors). */
  hasSosmed?: boolean;
  hasSimCards?: boolean;
  hasSopOwner?: boolean;
  /** Tab "Pengadaan" — array item di file ini TERPISAH dari Sidebar.tsx,
   *  jadi setiap penambahan menu wajib dilakukan di KEDUANYA. */
  hasProcurement?: boolean;
  /** Show "Evaluasi" tab for users with ≥1 pending peer evaluation. */
  has360Eval?: boolean;
  /** Menu "Tim" untuk Team leader (punya >= 1 anggota) — read-only. */
  hasTeam?: boolean;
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
            label: "Fin. Cake",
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
            label: "Booth",
            color: "bg-pop-emerald",
          },
        ]
      : []),
    ...(hasMetaAds
      ? [
          {
            href: "/admin/ads",
            icon: Target,
            label: "Ads",
            color: "bg-pop-pink",
          },
        ]
      : []),
    ...(assignmentCount > 0
      ? [
          {
            href: "/assignments",
            icon: Inbox,
            label: "Assign",
            color: "bg-pop-pink",
            badge: assignmentCount,
          },
        ]
      : []),
  ];

  return (
    <nav
      className="fixed bottom-0 left-0 right-0 bg-background border-t-2 border-foreground z-50 md:hidden"
      style={{ paddingBottom: "calc(0.5rem + env(safe-area-inset-bottom, 0px))" }}
    >
      <div className="flex items-stretch gap-1 px-1 sm:px-2 max-w-lg mx-auto">
        {/* Item row scrollable horizontal — kalau ada banyak modul aktif
            (cake, produksi, keuangan) total item bisa 6 yang tidak muat
            di layar sempit. Pakai overflow-x-auto + fixed-width per
            item supaya item tidak terkompres dan setiap label tetap
            terbaca. Scrollbar disembunyikan via varian arbitrary
            Tailwind. */}
        <div
          className="flex items-center gap-1 flex-1 overflow-x-auto py-1 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden snap-x snap-mandatory"
          aria-label="Main navigation"
        >
          {navItems.map((item) => {
            const { href, icon: Icon, label, color } = item;
            const badge = "badge" in item ? item.badge : undefined;
            const active =
              pathname === href || pathname.startsWith(href + "/");
            return (
              <Link prefetch={false}
                key={href}
                href={href}
                className="snap-start shrink-0 flex flex-col items-center gap-1 w-[64px] py-1 text-[11px] transition-colors"
              >
                <span
                  className={cn(
                    "relative flex items-center justify-center size-9 rounded-full border-2 border-foreground transition-transform duration-200",
                    active
                      ? color + " text-foreground"
                      : "bg-card text-muted-foreground"
                  )}
                >
                  <Icon size={18} strokeWidth={2.5} />
                  {badge !== undefined && badge > 0 && (
                    <span className="absolute -top-1 -right-1 min-w-4 h-4 px-1 inline-flex items-center justify-center rounded-full text-[9px] font-bold bg-pop-pink text-foreground border-2 border-foreground">
                      {badge}
                    </span>
                  )}
                </span>
                <span
                  className={cn(
                    "font-display font-bold uppercase tracking-wide text-[0.625rem] truncate max-w-full",
                    active ? "text-foreground" : "text-muted-foreground"
                  )}
                >
                  {label}
                </span>
              </Link>
            );
          })}
        </div>
        {/* Profile / Settings / Sign out — di luar area scroll supaya
            selalu terlihat (anchor kanan), tidak ikut scroll bersama
            tabs lain. */}
        <div className="shrink-0 flex items-center pl-1 border-l border-border/60">
          <HamburgerMenu variant="bottom" me={me} />
        </div>
      </div>
    </nav>
  );
}
