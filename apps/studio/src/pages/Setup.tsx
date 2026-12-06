import { useState, type FormEvent } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { post } from "../lib/api.ts";
import { setLanguage } from "../lib/i18n.ts";
import { Button, ErrorText, Field, Input, Select } from "../components/ui.tsx";

export function SetupPage() {
  const { t, i18n } = useTranslation();
  const nav = useNavigate();
  const qc = useQueryClient();
  const [f, setF] = useState({
    username: "admin",
    displayName: "",
    password: "",
    password2: "",
    hubName: "Tagwerk",
    locale: (i18n.language === "en" ? "en" : "de") as "de" | "en",
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Berlin",
  });
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (f.password !== f.password2) return setError(new Error(t("setup.mismatch")));
    setBusy(true);
    setError(null);
    try {
      const { password2: _, ...body } = f;
      await post("/setup", body);
      setLanguage(f.locale);
      qc.clear();
      await nav({ to: "/" });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-dvh items-center justify-center p-4">
      <form
        onSubmit={submit}
        className="w-full max-w-md space-y-4 rounded-xl bg-white p-6 shadow dark:bg-zinc-900"
      >
        <h1 className="text-xl font-semibold">{t("setup.title")}</h1>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">{t("setup.intro")}</p>
        <Field label={t("setup.username")}>
          <Input
            required
            autoComplete="username"
            value={f.username}
            onChange={set("username")}
            minLength={2}
          />
        </Field>
        <Field label={t("setup.displayName")}>
          <Input value={f.displayName} onChange={set("displayName")} />
        </Field>
        <Field label={t("setup.password")} hint={t("setup.passwordHint")}>
          <Input
            required
            type="password"
            autoComplete="new-password"
            value={f.password}
            onChange={set("password")}
          />
        </Field>
        <Field label={t("setup.password2")}>
          <Input
            required
            type="password"
            autoComplete="new-password"
            value={f.password2}
            onChange={set("password2")}
          />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label={t("setup.hubName")}>
            <Input required value={f.hubName} onChange={set("hubName")} />
          </Field>
          <Field label={t("setup.language")}>
            <Select value={f.locale} onChange={set("locale")}>
              <option value="de">Deutsch</option>
              <option value="en">English</option>
            </Select>
          </Field>
        </div>
        <Field label={t("setup.timeZone")}>
          <Input required value={f.timeZone} onChange={set("timeZone")} />
        </Field>
        <ErrorText error={error} />
        <Button type="submit" variant="primary" className="w-full" disabled={busy}>
          {t("setup.submit")}
        </Button>
      </form>
    </div>
  );
}
