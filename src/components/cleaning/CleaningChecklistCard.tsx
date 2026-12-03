"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import {
  Sparkles,
  Camera,
  Check,
  CheckCircle2,
  Circle,
  Lock,
  Clock,
  ChevronDown,
  Loader2,
  FlaskConical,
  MessageSquareWarning,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { SelfieCaptureDialog } from "@/components/attendance/SelfieCaptureDialog";
import { extensionFor } from "@/lib/images/compress-image";
import { createClient as createSupabaseClient } from "@/lib/supabase/client";
import { cleaningRefUrl } from "@/lib/utils/cleaning-refs";
import { formatDateID } from "@/lib/utils/date-formats";
import { reportItemIssue } from "@/lib/actions/cleaning-governance.actions";
import {
  completeCleaningItem,
  uncompleteCleaningItem,
  getTodayCleaningTasks,
  type TodayCleaningTasks,
  type TodayUnit,
} from "@/lib/actions/cleaning.actions";

interface Props {
  initial: TodayCleaningTasks;
}

const unitKey = (itemId: string, photoReqId: string | null) =>
  `${itemId}|${photoReqId ?? ""}`;

/** Lazy signed-URL thumbnail for an uploaded evidence photo. */
function EvidenceThumb({ completionId }: { completionId: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    fetch(`/api/cleaning/photo?completionId=${completionId}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (alive && d?.url) setUrl(d.url);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [completionId]);

  if (!url) {
    return <div className="size-11 shrink-0 rounded-lg bg-muted animate-pulse" />;
  }
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className="shrink-0">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={url}
        alt="Bukti"
        loading="lazy"
        decoding="async"
        className="size-11 rounded-lg border-2 border-foreground object-cover"
      />
    </a>
  );
}

/** Best-effort geolocation (no geofence — just metadata). Never rejects. */
function getCoords(): Promise<{ lat: number | null; lng: number | null }> {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve({ lat: null, lng: null });
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      () => resolve({ lat: null, lng: null }),
      { enableHighAccuracy: false, timeout: 5000, maximumAge: 60000 }
    );
  });
}

/**
 * Action control for a single unit (photo button / checkbox / undo).
 *
 * Top-level (not defined inside CleaningChecklistCard) on purpose: an inline
 * component gets a new type identity every parent render, which makes React
 * remount the whole subtree — including EvidenceThumb — on every busyKey/task
 * update. That remount storm was refetching signed photo URLs thousands of
 * times/hour during closing-time checklist submissions.
 */
function UnitControls({
  assignmentId,
  itemId,
  unit,
  windowOpen,
  checkedIn,
  busy,
  onUndo,
  onStartPhoto,
  onMarkDone,
}: {
  assignmentId: string;
  itemId: string;
  unit: TodayUnit;
  windowOpen: boolean;
  checkedIn: boolean;
  busy: boolean;
  onUndo: (itemId: string, photoReqId: string | null) => void;
  onStartPhoto: (
    assignmentId: string,
    itemId: string,
    photoReqId: string | null,
    referencePath: string | null,
    windowOpen: boolean
  ) => void;
  onMarkDone: (assignmentId: string, itemId: string, windowOpen: boolean) => void;
}) {
  const done = !!unit.completion;
  return (
    <div className="flex items-center gap-2 shrink-0">
      {done && unit.completion?.photo_path && unit.completion.id && (
        <EvidenceThumb completionId={unit.completion.id} />
      )}
      {done ? (
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => onUndo(itemId, unit.photo_req_id)}
        >
          {busy ? <Loader2 className="size-4 animate-spin" /> : "Batal"}
        </Button>
      ) : unit.requires_photo ? (
        <Button
          size="sm"
          disabled={busy || !checkedIn || !windowOpen}
          onClick={() =>
            onStartPhoto(assignmentId, itemId, unit.photo_req_id, unit.reference_photo_path, windowOpen)
          }
        >
          {busy ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <>
              <Camera className="size-4 mr-1.5" />
              Foto
            </>
          )}
        </Button>
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={busy || !checkedIn || !windowOpen}
          onClick={() => onMarkDone(assignmentId, itemId, windowOpen)}
        >
          {busy ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <>
              <Check className="size-4 mr-1.5" />
              Selesai
            </>
          )}
        </Button>
      )}
    </div>
  );
}

export function CleaningChecklistCard({ initial }: Props) {
  const [tasks, setTasks] = useState(initial.tasks);
  // Sinkronkan state lokal saat server mengirim data baru (mis. setelah check in
  // dari halaman yang sama → revalidatePath("/dashboard")). `useState(initial…)`
  // hanya membaca nilai awal, jadi tanpa ini kartu tetap "belum check in".
  const [prevInitial, setPrevInitial] = useState(initial);
  if (initial !== prevInitial) {
    setPrevInitial(initial);
    setTasks(initial.tasks);
  }
  // Checklist yang jendelanya BELUM buka tampil ringkas (satu baris); id di sini = sedang dibuka
  // untuk dilihat (mode baca saja — tidak ada tombol isi sampai jendelanya buka).
  const [peeking, setPeeking] = useState<Set<string>>(() => new Set());
  const togglePeek = (id: string) =>
    setPeeking((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const checkedIn = initial.checked_in;
  const [isPending, startTransition] = useTransition();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [selfieOpen, setSelfieOpen] = useState(false);
  const [referenceUrl, setReferenceUrl] = useState<string | undefined>(undefined);
  // Form "ada kendala / masukan?" yang sedang terbuka (satu titik pada satu waktu).
  const [issueFor, setIssueFor] = useState<{ assignmentId: string; itemId: string } | null>(null);
  const [issueText, setIssueText] = useState("");
  const [issueSending, setIssueSending] = useState(false);
  // Which (assignment, item, slot) the in-flight photo capture is for.
  const pendingRef = useRef<{
    assignmentId: string;
    itemId: string;
    photoReqId: string | null;
  } | null>(null);

  if (!tasks.length) return null;

  async function refreshTasks() {
    try {
      const fresh = await getTodayCleaningTasks();
      setTasks(fresh.tasks);
    } catch {
      // non-fatal
    }
  }

  function startPhoto(
    assignmentId: string,
    itemId: string,
    photoReqId: string | null,
    referencePath: string | null,
    windowOpen: boolean
  ) {
    if (!checkedIn) {
      toast.error("Check in dulu untuk mengisi checklist.");
      return;
    }
    if (!windowOpen) return;
    pendingRef.current = { assignmentId, itemId, photoReqId };
    setReferenceUrl(referencePath ? cleaningRefUrl(referencePath) : undefined);
    setSelfieOpen(true);
  }

  async function handleSelfieConfirmed(blob: Blob) {
    const target = pendingRef.current;
    if (!target) return;
    const key = unitKey(target.itemId, target.photoReqId);
    startTransition(async () => {
      setBusyKey(key);
      const supabase = createSupabaseClient();
      const { data: authData } = await supabase.auth.getUser();
      const uid = authData.user?.id;
      if (!uid) {
        toast.error("Sesi tidak valid.");
        setBusyKey(null);
        return;
      }
      const today = new Date().toISOString().slice(0, 10);
      const slot = target.photoReqId ?? "main";
      const path = `${uid}/${today}/${target.itemId}-${slot}-${crypto.randomUUID()}.${extensionFor(blob)}`;
      const { error: upErr } = await supabase.storage
        .from("cleaning-photos")
        .upload(path, blob, { contentType: blob.type, upsert: false });
      if (upErr) {
        toast.error("Gagal mengunggah foto.");
        setBusyKey(null);
        return;
      }
      const coords = await getCoords();
      const res = await completeCleaningItem({
        assignment_id: target.assignmentId,
        item_id: target.itemId,
        photo_req_id: target.photoReqId,
        photo_path: path,
        latitude: coords.lat,
        longitude: coords.lng,
      });
      if ("error" in res) {
        // Alasan penolakan gate AI cukup panjang: beri waktu membacanya.
        toast.error(res.error, { duration: 10_000 });
        // Foto sudah ter-upload tapi penyimpanan checklist gagal → hapus
        // lagi supaya tidak jadi file yatim di storage (best-effort).
        void supabase.storage.from("cleaning-photos").remove([path]);
        setBusyKey(null);
        return;
      }
      setSelfieOpen(false);
      setBusyKey(null);
      toast.success("Foto tersimpan ✓");
      void refreshTasks();
    });
  }

  function markDoneNoPhoto(assignmentId: string, itemId: string, windowOpen: boolean) {
    if (!checkedIn) {
      toast.error("Check in dulu untuk mengisi checklist.");
      return;
    }
    if (!windowOpen) return;
    const key = unitKey(itemId, null);
    startTransition(async () => {
      setBusyKey(key);
      const coords = await getCoords();
      const res = await completeCleaningItem({
        assignment_id: assignmentId,
        item_id: itemId,
        latitude: coords.lat,
        longitude: coords.lng,
      });
      if ("error" in res) {
        toast.error(res.error);
        setBusyKey(null);
        return;
      }
      toast.success("Item selesai ✓");
      setBusyKey(null);
      void refreshTasks();
    });
  }

  async function sendIssue() {
    if (!issueFor) return;
    const reason = issueText.trim();
    if (reason.length < 3) {
      toast.error("Tuliskan kendala atau masukanmu dulu.");
      return;
    }
    setIssueSending(true);
    const res = await reportItemIssue({
      assignment_id: issueFor.assignmentId,
      item_id: issueFor.itemId,
      reason,
    });
    setIssueSending(false);
    if (!res.ok) {
      toast.error(res.error);
      return;
    }
    toast.success("Terkirim ke pemilik SOP");
    setIssueFor(null);
    setIssueText("");
  }

  function undo(itemId: string, photoReqId: string | null) {
    const key = unitKey(itemId, photoReqId);
    startTransition(async () => {
      setBusyKey(key);
      const res = await uncompleteCleaningItem({ item_id: itemId, photo_req_id: photoReqId });
      if ("error" in res) {
        toast.error(res.error);
        setBusyKey(null);
        return;
      }
      setBusyKey(null);
      void refreshTasks();
    });
  }

  return (
    <section
      aria-label="Checklist SOP"
      className="animate-fade-up animate-fade-up-delay-1"
    >
      <div className="flex items-center justify-between px-1 mb-2.5">
        <span className="eyebrow text-muted-foreground">SOP</span>
        <span
          aria-hidden
          className="h-px flex-1 ml-3 bg-gradient-to-r from-border to-transparent"
        />
      </div>

      <div className="panel-sticker p-5 space-y-5">
        {!checkedIn && (
          <p className="text-xs text-muted-foreground">
            Check in dulu untuk mulai mengisi checklist.
          </p>
        )}

        {tasks.map((task) => {
          const done = task.items.filter((i) => i.done).length;
          const total = task.items.length;
          const allDone = done === total;
          // Jendela waktu belum buka (atau sudah tutup): tak ada yang bisa diisi sekarang, jadi
          // tampilkan ringkas — hanya hal penting (nama, progres, kapan boleh dikerjakan).
          // Jendela waktu belum buka (atau sudah tutup): tak ada yang bisa diisi sekarang, jadi
          // tampilkan ringkas — hanya hal penting (nama, progres, kapan boleh dikerjakan).
          const locked = !task.window_open;
          const peek = locked && peeking.has(task.assignment_id);
          // Satu baris header yang SAMA untuk tertutup maupun terbuka: seluruh baris = tombol
          // buka/tutup, chevron selalu di kanan pada posisi yang sama (hanya berputar).
          const lockedHeader = locked ? (
            <button
              type="button"
              onClick={() => togglePeek(task.assignment_id)}
              aria-expanded={peek}
              aria-label={`${peek ? "Ringkas" : "Buka"} ${task.checklist_name}`}
              className={`flex min-h-14 w-full items-center gap-3 border-2 border-foreground/15 bg-card px-3 py-2.5 text-left hover:bg-muted/40 ${
                peek ? "rounded-t-xl" : "rounded-xl"
              }`}
            >
              {allDone ? (
                <CheckCircle2 className="size-4 shrink-0 text-accent-foreground" />
              ) : (
                <Lock className="size-4 shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <span className="truncate font-display text-sm font-bold">
                    {task.checklist_name}
                  </span>
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 text-[0.6875rem] font-bold ${
                      allDone
                        ? "bg-accent text-accent-foreground"
                        : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {done}/{total}
                  </span>
                </span>
                <span className="block truncate text-xs text-muted-foreground">
                  {[
                    task.window_label,
                    task.trial
                      ? `Masa uji${task.trial_until ? ` s/d ${formatDateID(task.trial_until)}` : ""}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </span>
              <ChevronDown
                className={`size-4 shrink-0 text-muted-foreground transition-transform duration-200 ${
                  peek ? "rotate-180" : ""
                }`}
              />
            </button>
          ) : null;
          if (locked && !peek) return <div key={task.assignment_id}>{lockedHeader}</div>;
          return (
            <div key={task.assignment_id} className="space-y-3">
              {lockedHeader}
              {!locked && (
                <div className="flex items-center gap-2 flex-wrap">
                  <Sparkles className="size-4 text-accent-foreground" />
                  <h3 className="font-display font-bold text-sm">
                    {task.checklist_name}
                  </h3>
                  <span
                    className={`text-[0.6875rem] font-bold rounded-full px-2 py-0.5 ${
                      allDone
                        ? "bg-accent text-accent-foreground"
                        : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {done}/{total}
                  </span>
                  {task.deadline_passed && !allDone && (
                    <span className="text-[0.6875rem] font-bold rounded-full px-2 py-0.5 bg-destructive text-white">
                      Terlambat
                    </span>
                  )}
                  {task.block_checkout && (
                    <span className="inline-flex items-center gap-1 text-[0.6875rem] font-bold rounded-full px-2 py-0.5 bg-primary text-primary-foreground">
                      <Lock className="size-3" />
                      Wajib sebelum pulang
                    </span>
                  )}
                </div>
              )}

              {task.window_label && !locked && (
                <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Clock className="size-3.5" />
                  {task.window_label}
                </p>
              )}
              {task.trial && (
                <p className="flex items-start gap-1.5 rounded-xl border-2 border-sky-500/40 bg-sky-500/10 px-3 py-2 text-xs font-medium text-sky-800 dark:text-sky-300">
                  <FlaskConical className="mt-0.5 size-3.5 shrink-0" />
                  <span>
                    Masa uji{task.trial_until ? ` sampai ${formatDateID(task.trial_until)}` : ""} — SOP ini
                    belum dihitung dan tidak mengunci absen pulang. Coba kerjakan dan laporkan
                    titik yang sulit atau beri masukan lewat tombol Ada kendala / masukan di bawah tiap titik.
                  </span>
                </p>
              )}
              {task.deadline_passed && !allDone && (
                <p className="rounded-xl border-2 border-destructive/50 bg-destructive/10 px-3 py-2 text-xs font-medium text-destructive">
                  Lewat batas waktu{task.deadline_time ? ` ${task.deadline_time}` : ""} —{" "}
                  <b>
                    {done} dari {total} titik selesai
                  </b>
                  , {total - done} belum. SOP ini tercatat tidak selesai tepat waktu. Tetap
                  selesaikan sekarang; yang dikerjakan setelah batas ditandai Telat.
                </p>
              )}
              {task.deadline_passed && allDone && task.items.some((i) => i.completed_late) && (
                <p className="rounded-xl border-2 border-amber-500/50 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-700 dark:text-amber-400">
                  Semua titik selesai, tapi {task.items.filter((i) => i.completed_late).length}{" "}
                  titik dikerjakan setelah batas waktu
                  {task.deadline_time ? ` ${task.deadline_time}` : ""} — tercatat Telat.
                </p>
              )}

              <ul className="space-y-2">
                {task.items.map((item) => {
                  const multi = item.units.length > 1;
                  return (
                    <li
                      key={item.id}
                      className={`rounded-xl border-2 p-3 ${
                        item.done
                          ? "border-foreground/15 bg-accent/30"
                          : "border-foreground/15 bg-card"
                      }`}
                    >
                      <div className="flex items-start gap-3">
                        <span className="mt-0.5 shrink-0">
                          {item.done ? (
                            <CheckCircle2 className="size-5 text-accent-foreground" />
                          ) : (
                            <Circle className="size-5 text-muted-foreground" />
                          )}
                        </span>
                        <div className="min-w-0 flex-1">
                          <p
                            className={`text-sm font-medium ${
                              item.done ? "line-through text-muted-foreground" : ""
                            }`}
                          >
                            {item.title}
                            {multi && (
                              <span className="ml-2 text-[0.6875rem] font-bold text-muted-foreground">
                                {item.units.filter((u) => u.completion).length}/
                                {item.units.length} foto
                              </span>
                            )}
                          </p>
                          {item.completed_late && (
                            <span className="mt-1 inline-block text-[0.6875rem] font-bold rounded-full px-1.5 py-0.5 bg-amber-500/20 text-amber-700 dark:text-amber-400">
                              Telat — dikerjakan setelah batas waktu
                            </span>
                          )}
                          {item.note && (
                            <p className="text-xs text-muted-foreground mt-0.5">
                              {item.note}
                            </p>
                          )}
                          {!item.done && (
                            <button
                              type="button"
                              onClick={() => {
                                const same =
                                  issueFor?.assignmentId === task.assignment_id &&
                                  issueFor.itemId === item.id;
                                setIssueFor(same ? null : { assignmentId: task.assignment_id, itemId: item.id });
                                setIssueText("");
                              }}
                              className="mt-1 inline-flex items-center gap-1 text-[0.6875rem] font-semibold text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                            >
                              <MessageSquareWarning className="size-3" />
                              Ada kendala / masukan?
                            </button>
                          )}
                          {issueFor?.assignmentId === task.assignment_id &&
                            issueFor.itemId === item.id && (
                              <div className="mt-2 space-y-1.5">
                                <textarea
                                  value={issueText}
                                  onChange={(e) => setIssueText(e.target.value)}
                                  rows={2}
                                  maxLength={500}
                                  placeholder="Mis. keran rusak, alat tidak ada, standarnya kurang jelas, atau usul cara yang lebih baik…"
                                  className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
                                />
                                <div className="flex gap-2">
                                  <Button
                                    type="button"
                                    size="sm"
                                    onClick={sendIssue}
                                    disabled={issueSending}
                                    className="h-8 gap-1.5 text-xs"
                                  >
                                    {issueSending && <Loader2 className="size-3 animate-spin" />}
                                    Kirim ke pemilik SOP
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={() => setIssueFor(null)}
                                    disabled={issueSending}
                                    className="h-8 text-xs"
                                  >
                                    Batal
                                  </Button>
                                </div>
                              </div>
                            )}
                        </div>
                        {/* Single-unit item: action lives on the header row. */}
                        {!multi && !locked && (
                          <UnitControls
                            assignmentId={task.assignment_id}
                            itemId={item.id}
                            unit={item.units[0]}
                            windowOpen={task.window_open}
                            checkedIn={checkedIn}
                            busy={
                              busyKey === unitKey(item.id, item.units[0].photo_req_id) && isPending
                            }
                            onUndo={undo}
                            onStartPhoto={startPhoto}
                            onMarkDone={markDoneNoPhoto}
                          />
                        )}
                      </div>

                      {/* Multi-photo item: one row per requested photo. */}
                      {multi && (
                        <ul className="mt-2 space-y-1.5 pl-8">
                          {item.units.map((unit, i) => (
                            <li
                              key={unit.photo_req_id ?? `u${i}`}
                              className="flex items-center gap-3"
                            >
                              <span className="shrink-0">
                                {unit.completion ? (
                                  <CheckCircle2 className="size-4 text-accent-foreground" />
                                ) : (
                                  <Circle className="size-4 text-muted-foreground" />
                                )}
                              </span>
                              {unit.reference_photo_path && !unit.completion && (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img
                                  src={cleaningRefUrl(unit.reference_photo_path)}
                                  alt="Contoh"
                                  title="Contoh"
                                  loading="lazy"
                                  decoding="async"
                                  className="size-9 rounded-md border border-border object-cover shrink-0"
                                />
                              )}
                              <span className="min-w-0 flex-1 text-xs text-foreground">
                                {unit.label || `Foto ${i + 1}`}
                              </span>
                              {!locked && (
                                <UnitControls
                                  assignmentId={task.assignment_id}
                                  itemId={item.id}
                                  unit={unit}
                                  windowOpen={task.window_open}
                                  checkedIn={checkedIn}
                                  busy={
                                    busyKey === unitKey(item.id, unit.photo_req_id) && isPending
                                  }
                                  onUndo={undo}
                                  onStartPhoto={startPhoto}
                                  onMarkDone={markDoneNoPhoto}
                                />
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>

      <SelfieCaptureDialog
        open={selfieOpen}
        onOpenChange={setSelfieOpen}
        onConfirm={handleSelfieConfirmed}
        title="Foto bukti SOP"
        description="Ambil foto langsung sebagai bukti item ini sudah dikerjakan."
        referenceUrl={referenceUrl}
        defaultFacingMode="environment"
      />
    </section>
  );
}
