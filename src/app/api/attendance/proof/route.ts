import { NextResponse, type NextRequest } from "next/server";
import { createClient as createAdminClient } from "@/lib/supabase/factory";
import { createClient } from "@/lib/supabase/server";
import type { Database } from "@/lib/supabase/types";

export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    const logId = request.nextUrl.searchParams.get("logId");
    if (!logId) {
      return NextResponse.json({ error: "logId is required" }, { status: 400 });
    }

    const adminClient = createAdminClient<Database>(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );

    // Pemilik, atasan langsungnya, atau admin (admin hanya melihat) boleh membuka bukti.
    // Dibaca lewat service role: atasan non-admin tidak bisa membaca absen orang lain lewat RLS.
    const { data: log } = await adminClient
      .from("attendance_logs")
      .select("user_id, late_proof_url")
      .eq("id", logId)
      .single();

    if (!log || !log.late_proof_url) {
      return NextResponse.json({ error: "Proof not found" }, { status: 404 });
    }

    if (log.user_id !== user.id) {
      const { data: profile } = await supabase
        .from("profiles")
        .select("role")
        .eq("id", user.id)
        .single();
      let allowed = profile?.role === "admin";
      if (!allowed) {
        const { data: link } = await adminClient
          .from("team_members")
          .select("leader_id")
          .eq("member_id", log.user_id)
          .eq("leader_id", user.id)
          .maybeSingle();
        allowed = !!link;
      }
      if (!allowed) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
    }

    const { data, error } = await adminClient.storage
      .from("late-proofs")
      .createSignedUrl(log.late_proof_url, 3600); // 1 hour

    if (error || !data?.signedUrl) {
      return NextResponse.json(
        { error: "Failed to generate signed URL" },
        { status: 500 }
      );
    }

    return NextResponse.json({ url: data.signedUrl });
  } catch (err) {
    console.error("Proof route error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
