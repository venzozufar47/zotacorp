import {
  getLeaveApprovalQueue,
  getLeaveRequestsSummary,
  getRecentLeaveDecisions,
  listHaengbocakeColleagues,
  listInputableMembers,
} from "@/lib/actions/leave-requests.actions";
import { LeaveApproverPanel } from "@/components/leave/LeaveParts";
import { LateProofApprovals } from "@/components/leave/LateProofApprovals";
import { getLateProofQueue } from "@/lib/actions/late-proof-queue.actions";
import { LEAVE_KIND_LABEL, serverNowMs } from "@/lib/leave/constants";
import { formatLeaveRange } from "@/lib/leave/dates";

const STATUS_LABEL: Record<string, string> = {
  pending: "Menunggu",
  approved: "Disetujui",
  rejected: "Ditolak",
};

/**
 * Izin di sisi Owner — tab "Izin" pada halaman Kehadiran. Owner hanya memutuskan izin
 * bawahan langsungnya sendiri (pemimpin tim yang atasannya Owner), lewat panel yang sama dengan
 * atasan lain. Izin karyawan lain tidak bisa diputuskan Owner; untuk itu tersedia ringkasan 14
 * hari, dibaca kapan mau dan tidak didorong per-pengajuan.
 */
export async function AdminLeaveSection() {
  const [res, queue, decisions, colleagues, inputMembers, lateProofs] = await Promise.all([
    getLeaveRequestsSummary(14),
    getLeaveApprovalQueue(),
    getRecentLeaveDecisions(),
    listHaengbocakeColleagues(),
    listInputableMembers(),
    getLateProofQueue(),
  ]);
  const rows = res.ok ? res.data ?? [] : [];
  const hasReports = inputMembers.length > 0;

  return (
    <div className="space-y-4">
      {hasReports && (
        <div className="space-y-2">
          <div>
            <h2 className="text-base font-bold text-foreground">Bawahan langsung</h2>
            <p className="text-sm text-muted-foreground">
              Izin dari orang yang atasannya kamu.
            </p>
          </div>
          <LateProofApprovals items={lateProofs} />
          <LeaveApproverPanel
            queue={queue}
            recentDecisions={decisions}
            colleagues={colleagues}
            inputMembers={inputMembers}
            nowMs={serverNowMs()}
          />
        </div>
      )}
      <div>
        <h2 className="text-base font-bold text-foreground">Ringkasan izin</h2>
        <p className="text-sm text-muted-foreground">
          14 hari terakhir, semua karyawan. Diputuskan atasan masing-masing; bagian ini hanya untuk dipantau.
        </p>
      </div>

      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">Belum ada pengajuan dalam 14 hari terakhir.</p>
      ) : (
        <div className="space-y-2">
          {rows.map((r) => (
            <div key={r.id} className="rounded-xl border border-border bg-card p-3 text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">{r.userName}</span>
                <span className="text-xs text-muted-foreground">
                  {new Date(r.createdAt).toLocaleString("id-ID", {
                    day: "numeric",
                    month: "short",
                    hour: "2-digit",
                    minute: "2-digit",
                    timeZone: "Asia/Jakarta",
                  })}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                {LEAVE_KIND_LABEL[r.kind]}
                {r.startDate && r.endDate ? ` · ${formatLeaveRange(r.startDate, r.endDate)}` : ""}
                {r.filedLate ? " (susulan)" : ""} · {STATUS_LABEL[r.status]}
                {r.approverName ? ` oleh ${r.approverName}` : ""}
                {r.enteredByName ? ` · diinput ${r.enteredByName}` : ""}
              </p>
              <p className="mt-1">{r.reason}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
