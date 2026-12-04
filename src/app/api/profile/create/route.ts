import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/factory";
import type { Database } from "@/lib/supabase/types";
import { APP_MARKER } from "@/lib/auth/app-marker";
import { cleanFullName } from "@/lib/profile/normalize";

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { email, password } = body;
    let full_name: string = typeof body.full_name === "string" ? body.full_name : "";

    if (!email || !password) {
      return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
    }
    // Validasi minimal (audit 2026-07): endpoint publik, jangan terima
    // input sembarangan.
    if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json({ error: "Email tidak valid" }, { status: 400 });
    }
    if (typeof password !== "string" || password.length < 8) {
      return NextResponse.json(
        { error: "Password minimal 8 karakter" },
        { status: 400 }
      );
    }

    // Aturan baku nama (lib/profile/normalize.ts): format dibenahi, isi salah ditolak.
    if (full_name.trim() !== "") {
      const nameRes = cleanFullName(full_name);
      if (!nameRes.ok) {
        return NextResponse.json({ error: nameRes.error }, { status: 400 });
      }
      full_name = nameRes.value ?? "";
    }

    const adminClient = createClient<Database>(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );

    // Create user server-side with admin API — email_confirm: true means
    // the user is pre-confirmed and Supabase sends NO confirmation email
    const { data: authData, error: authError } = await adminClient.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name, role: "employee", ...APP_MARKER },
    });

    if (authError) {
      console.error("Auth create user error:", authError);
      return NextResponse.json({ error: authError.message }, { status: 500 });
    }

    const userId = authData.user.id;

    // Endpoint publik: selalu karyawan NONAKTIF sampai admin mengaktifkan dari
    // tab Pengguna (middleware is_active memblokir login akun nonaktif). Role
    // dari body tidak pernah dipakai — admin tidak bisa lahir dari sini.
    const { error } = await adminClient.from("profiles").upsert({
      id: userId,
      email,
      full_name: full_name ?? "",
      department: "",
      position: "",
      role: "employee",
      is_active: false,
    });

    if (error) {
      console.error("Profile upsert error:", error);
      // Clean up the auth user if profile creation fails
      await adminClient.auth.admin.deleteUser(userId);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    // pendingActivation memberi tahu client agar TIDAK auto sign-in dan
    // menampilkan notice "menunggu aktivasi admin".
    return NextResponse.json({
      ok: true,
      userId,
      pendingActivation: true,
    });
  } catch (err) {
    console.error("Profile create route error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
