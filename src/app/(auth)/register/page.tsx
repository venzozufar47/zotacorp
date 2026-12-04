"use client";

import { useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import { useTranslation } from "@/lib/i18n/LanguageProvider";

export default function RegisterPage() {
  const { t } = useTranslation();
  const tr = t.register;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Audit 2026-07: akun baru menunggu aktivasi admin — jangan auto sign-in.
  const [pendingActivation, setPendingActivation] = useState(false);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setLoading(true);
    setError(null);

    const formData = new FormData(e.currentTarget);
    const email = formData.get("email") as string;
    const password = formData.get("password") as string;
    const confirmPassword = formData.get("confirm_password") as string;
    const fullName = formData.get("full_name") as string;

    // Dicek SEBELUM akun dibuat. Salah ketik password di sini tidak
    // pernah terlihat karena inputnya tersembunyi, dan akibatnya baru
    // terasa saat login pertama gagal — dengan akun yang terlanjur ada
    // dan hanya bisa dipulihkan lewat reset.
    if (password !== confirmPassword) {
      setError(t.resetPassword.errMismatch);
      setLoading(false);
      return;
    }

    try {
      // Step 1: create user + profile entirely server-side (no Supabase email sent)
      const res = await fetch("/api/profile/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email,
          password,
          full_name: fullName,
        }),
      });

      const resBody = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(resBody.error ?? tr.errFailed);
        setLoading(false);
        return;
      }

      // Akun baru dibuat NONAKTIF (menunggu aktivasi admin) —
      // jangan sign-in; tampilkan notice. Middleware toh akan menolak.
      setPendingActivation(true);
      setLoading(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : tr.errGeneric);
      setLoading(false);
    }
  }

  if (pendingActivation) {
    return (
      <Card>
        <CardContent className="p-6 text-center space-y-3">
          <div className="text-4xl">⏳</div>
          <h2 className="font-display text-xl font-bold">
            Akun berhasil dibuat
          </h2>
          <p className="text-sm text-muted-foreground">
            Akunmu menunggu <strong>aktivasi oleh admin</strong> sebelum bisa
            dipakai login. Hubungi admin untuk mengaktifkan, lalu masuk dari
            halaman login.
          </p>
          <Link
            href="/"
            className="inline-block font-display font-bold text-primary hover:underline underline-offset-4 text-sm"
          >
            Ke halaman login →
          </Link>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader className="pb-4">
        <CardTitle className="text-2xl">
          {tr.title}
          <span className="text-primary">.</span>
        </CardTitle>
        <CardDescription>{tr.subtitle}</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="full_name">{tr.fullNameLabel}</Label>
            <Input
              id="full_name"
              name="full_name"
              type="text"
              placeholder={tr.fullNamePlaceholder}
              required
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="email">{tr.emailLabel}</Label>
            <Input
              id="email"
              name="email"
              type="email"
              placeholder={tr.emailPlaceholder}
              required
              autoComplete="email"
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="password">{tr.passwordLabel}</Label>
            <PasswordInput
              id="password"
              name="password"
              placeholder={tr.passwordPlaceholder}
              required
              minLength={8}
              autoComplete="new-password"
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="confirm_password">
              {t.resetPassword.confirmPassword}
            </Label>
            <PasswordInput
              id="confirm_password"
              name="confirm_password"
              placeholder={tr.passwordPlaceholder}
              required
              minLength={8}
              autoComplete="new-password"
            />
          </div>

          {error && (
            <p className="text-sm text-destructive bg-destructive/10 border-2 border-destructive rounded-xl px-3 py-2 font-medium">
              {error}
            </p>
          )}

          <Button type="submit" size="lg" className="w-full" disabled={loading}>
            {loading ? tr.submitting : tr.submit}
          </Button>
        </form>

        <p className="text-center text-sm text-muted-foreground mt-5 font-medium">
          {tr.alreadyHave}{" "}
          <Link href="/" className="font-display font-bold text-primary hover:underline underline-offset-4">
            {tr.loginCta}
          </Link>
        </p>
      </CardContent>
    </Card>
  );
}
