import { Sidebar } from "@/components/layout/Sidebar";
import { BottomNav } from "@/components/layout/BottomNav";
import { PullToRefresh } from "@/components/layout/PullToRefresh";
import { RouteProgressBar } from "@/components/ui/RouteProgressBar";
import { listMyAssignedBankAccountIds, hasAssignedCashDashboard } from "@/lib/cashflow/access";
import { countMyAssignments } from "@/lib/actions/cashflow-assignments.actions";
import { getCurrentProfile } from "@/lib/supabase/cached";
import { getMyCakeAccess, isCakeFinanceAdmin } from "@/lib/cake-orders/access";
import { isYeoboBoothAdmin } from "@/lib/yeobo-booth/access";
import { isMetaAdsViewer } from "@/lib/meta-ads/access";
import { canFileTickets } from "@/lib/tickets/access";
import { getTicketNavBadge } from "@/lib/actions/tickets.actions";
import { isSocialReportEditor } from "@/lib/social/access";
import { isSimPic } from "@/lib/sim-cards/access";
import { isSopOwner } from "@/lib/cleaning/owner-access";
import { isProcurementStaff } from "@/lib/procurement/access";
import { hasPending360Evaluation } from "@/lib/evaluation-360/access";
import { EMPLOYEE_HOME_FEATURES as FEATURES } from "@/lib/features/employee-home";
import { isTeamLeader } from "@/lib/tasks/team-access";
import { getPendingLeaveApprovalCountForMe } from "@/lib/actions/leave-requests.actions";

export default async function EmployeeLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Expose conditional tabs (Keuangan / Pesanan Cake / Produksi Cake /
  // Yeobo Booth) only when the user actually has access. All queries run
  // in parallel — each is a cheap indexed lookup scoped to the current
  // user via RLS.
  const [
    assignedIds,
    profile,
    cakeAccess,
    assignmentCount,
    hasYeoboBooth,
    hasCash,
    ticketNav,
    hasSosmed,
    hasSimCards,
    hasProcurement,
    has360Eval,
    hasCakeFinance,
    hasMetaAds,
    hasTeam,
    hasSopOwner,
    teamCount,
  ] = await Promise.all([

    listMyAssignedBankAccountIds(),
    getCurrentProfile(),
    getMyCakeAccess(),
    countMyAssignments(),
    isYeoboBoothAdmin(),
    hasAssignedCashDashboard(),
    // Angka penanda dihitung hanya bila menu Tiket tampil; gagal menghitung tidak boleh menjatuhkan layout.
    canFileTickets().then(async (ok) => ({
      ok,
      count: ok ? await getTicketNavBadge().catch(() => 0) : 0,
    })),
    isSocialReportEditor(),
    isSimPic(),
    isProcurementStaff(),
    hasPending360Evaluation(),
    isCakeFinanceAdmin(),
    isMetaAdsViewer(),
    isTeamLeader().then((leader) => leader || FEATURES.pengaduan),
    isSopOwner(),
    // Angka menu Tim: izin + bukti telat bawahan langsung yang menunggu keputusan. Gagal menghitung tidak boleh menjatuhkan layout.
    getPendingLeaveApprovalCountForMe().catch(() => 0),
  ]);
  const hasTickets = ticketNav.ok;
  const hasFinance = assignedIds.length > 0;
  const me = profile
    ? {
        id: profile.id,
        full_name: profile.full_name ?? null,
        avatar_url: profile.avatar_url ?? null,
        avatar_seed: profile.avatar_seed ?? null,
      }
    : null;

  return (
    <div className="flex min-h-screen bg-background">
      <RouteProgressBar />
      <PullToRefresh />
      <Sidebar
        className="hidden md:flex"
        hasFinance={hasFinance}
        hasCash={hasCash}
        hasCakeOrders={cakeAccess.hasOrders}
        hasCakeProduction={cakeAccess.hasProduction}
        hasCakeFinance={hasCakeFinance}
        hasYeoboBooth={hasYeoboBooth}
        hasMetaAds={hasMetaAds}
        hasTickets={hasTickets}
        hasSosmed={hasSosmed}
        hasSimCards={hasSimCards}
        hasSopOwner={hasSopOwner}
        hasProcurement={hasProcurement}
        has360Eval={has360Eval}
        hasTeam={hasTeam}
        assignmentCount={assignmentCount}
        ticketCount={ticketNav.count}
        teamCount={teamCount}
        me={me}
      />
      <main className="flex-1 min-w-0">
        <div className="max-w-[1700px] mx-auto px-4 py-6 pb-[calc(6.5rem+env(safe-area-inset-bottom,0px))] md:px-6 md:pb-8">
          {children}
        </div>
      </main>
      <BottomNav
        hasFinance={hasFinance}
        hasCash={hasCash}
        hasCakeOrders={cakeAccess.hasOrders}
        hasCakeProduction={cakeAccess.hasProduction}
        hasCakeFinance={hasCakeFinance}
        hasYeoboBooth={hasYeoboBooth}
        hasMetaAds={hasMetaAds}
        hasTickets={hasTickets}
        hasSosmed={hasSosmed}
        hasSimCards={hasSimCards}
        hasSopOwner={hasSopOwner}
        hasProcurement={hasProcurement}
        has360Eval={has360Eval}
        hasTeam={hasTeam}
        assignmentCount={assignmentCount}
        ticketCount={ticketNav.count}
        teamCount={teamCount}
        me={me}
      />
    </div>
  );
}
