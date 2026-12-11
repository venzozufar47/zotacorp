import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { formatDateID } from "@/lib/utils/date-formats";
import { SP_LEVEL_LABEL } from "@/lib/coaching/constants";
import type { SpLetterListItem } from "@/lib/actions/sp-letter.actions";

/** Surat SP cabang untuk koordinator toko / kepala produksi (di /tim). */
export function SpLetterList({ letters }: { letters: SpLetterListItem[] }) {
  if (letters.length === 0) return null;
  return (
    <section className="space-y-2">
      <h2 className="px-1 text-sm font-semibold">Surat peringatan</h2>
      <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
        {letters.map((l) => (
          <li key={l.id}>
            <Link href={`/sp/${l.id}`} className="flex min-h-14 items-center gap-2 px-4 py-2 hover:bg-muted">
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold">
                  {SP_LEVEL_LABEL[l.level]} · {l.userName}
                </span>
                <span className="block text-[11px] text-muted-foreground">
                  {formatDateID(l.createdAt)}
                  {l.needsMySignature ? "" : l.fullySigned ? " · lengkap" : " · menunggu tanda tangan"}
                </span>
              </span>
              {l.needsMySignature && (
                <span className="rounded-full bg-warning/40 px-2 py-0.5 text-[10.5px] font-bold">Tanda tangani</span>
              )}
              <ChevronRight size={16} className="text-muted-foreground" aria-hidden />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
