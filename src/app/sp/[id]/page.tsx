export const dynamic = "force-dynamic";

import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getCurrentRole, getCurrentUser } from "@/lib/supabase/cached";
import { getSpLetter } from "@/lib/actions/sp-letter.actions";
import { SpLetterPage } from "@/components/sp/SpLetterPage";

/** Satu surat SP. Di luar grup admin/karyawan karena keduanya membuka alamat yang sama. */
export default async function SpPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) redirect("/");
  const { id } = await params;
  const [sp, role] = await Promise.all([getSpLetter(id), getCurrentRole()]);
  if (!sp) notFound();

  return (
    <main className="mx-auto w-full max-w-2xl space-y-3 px-4 py-6">
      <Link
        href={role === "admin" ? "/admin/sp" : "/dashboard"}
        className="inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft size={16} aria-hidden /> Kembali
      </Link>
      <SpLetterPage sp={sp} />
    </main>
  );
}
