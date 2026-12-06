import { useState, type FormEvent } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ApiError, post } from "../lib/api.ts";
import { Button, ErrorText, Field, Input } from "../components/ui.tsx";

export function LoginPage() {
  const { t } = useTranslation();
  const nav = useNavigate();
  const qc = useQueryClient();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await post("/auth/login", { username, password });
      qc.clear();
      await nav({ to: "/" });
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? new Error(t("login.failed")) : err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-dvh items-center justify-center p-4">
      <form
        onSubmit={submit}
        className="w-full max-w-sm space-y-4 rounded-xl bg-white p-6 shadow dark:bg-zinc-900"
      >
        <h1 className="text-xl font-semibold">{t("login.title")}</h1>
        <Field label={t("setup.username")}>
          <Input
            required
            autoFocus
            autoComplete="username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
          />
        </Field>
        <Field label={t("setup.password")}>
          <Input
            required
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <ErrorText error={error} />
        <Button type="submit" variant="primary" className="w-full" disabled={busy}>
          {t("login.submit")}
        </Button>
      </form>
    </div>
  );
}
