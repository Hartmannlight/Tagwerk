import { Link, Outlet, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LayoutTemplate, ListChecks, LogOut, Moon, Network, Printer as PrinterIcon, Tag, Languages, Plug, Settings, BarChart3 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useEffect } from "react";
import { get, post, type Me, type Page, type Printer } from "../lib/api.ts";
import { onHubEvent, useHubEvents } from "../lib/events.ts";
import { toast } from "../lib/toast.ts";
import { setLanguage } from "../lib/i18n.ts";
import { toggleTheme } from "../lib/theme.ts";
import { Toaster } from "./ui.tsx";

export function Shell() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const nav = useNavigate();
  const me = useQuery({ queryKey: ["me"], queryFn: () => get<Me>("/auth/me"), staleTime: 60_000 });
  useHubEvents(qc, !!me.data);
  // MED-03: roll warnings everywhere in the studio
  useEffect(
    () =>
      onHubEvent((type, p) => {
        if (type !== "media.low" && type !== "media.empty") return;
        const printers = qc.getQueryData<Page<Printer>>(["printers"])?.items ?? [];
        const name = printers.find((x) => x.id === p.printerId)?.name ?? "";
        toast({
          title: t(type === "media.low" ? "media.low" : "media.empty"),
          body: t("media.remaining", { printer: name, n: Math.max(0, Math.round(Number(p.remaining))) }),
          tone: type === "media.low" ? "warn" : "error",
        });
      }),
    [qc, t],
  );

  const isAdmin = me.data?.permissions.includes("admin") ?? false;
  const links = [
    { to: "/", label: t("nav.quick"), icon: Tag },
    { to: "/templates", label: t("nav.templates"), icon: LayoutTemplate },
    { to: "/jobs", label: t("nav.jobs"), icon: ListChecks },
    { to: "/printers", label: t("nav.printers"), icon: PrinterIcon },
    ...(me.data?.permissions.includes("stats:read") ? [{ to: "/stats", label: t("nav.stats"), icon: BarChart3 }] : []),
    ...(isAdmin
      ? [
          { to: "/nodes", label: t("nav.nodes"), icon: Network },
          { to: "/integrations", label: t("nav.integrations"), icon: Plug },
          { to: "/system", label: t("nav.system"), icon: Settings },
        ]
      : []),
  ] as const;

  async function logout() {
    await post("/auth/logout").catch(() => undefined);
    qc.clear();
    await nav({ to: "/login" });
  }

  return (
    <div className="flex min-h-dvh">
      <aside className="hidden w-52 shrink-0 flex-col border-r border-zinc-200 bg-white p-3 md:flex dark:border-zinc-800 dark:bg-zinc-900">
        <div className="mb-4 px-2 text-lg font-semibold tracking-tight">{me.data?.hubName ?? "Tagwerk"}</div>
        <nav className="flex flex-col gap-1">
          {links.map((l) => (
            <Link
              key={l.to}
              to={l.to}
              activeOptions={{ exact: l.to === "/" }}
              className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-zinc-100 data-[status=active]:bg-zinc-900 data-[status=active]:text-white dark:hover:bg-zinc-800 dark:data-[status=active]:bg-zinc-100 dark:data-[status=active]:text-zinc-900"
            >
              <l.icon size={16} /> {l.label}
            </Link>
          ))}
        </nav>
        <div className="mt-auto space-y-1 text-sm">
          <div className="px-2 pb-1 text-xs text-zinc-500">
            {me.data?.user.displayName || me.data?.user.username}
          </div>
          <button
            type="button"
            onClick={toggleTheme}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <Moon size={16} /> {t("nav.theme")}
          </button>
          <button
            type="button"
            onClick={() => setLanguage(i18n.language === "de" ? "en" : "de")}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <Languages size={16} /> {t("nav.language")}
          </button>
          <button
            type="button"
            onClick={logout}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <LogOut size={16} /> {t("nav.logout")}
          </button>
        </div>
      </aside>
      <main className="min-w-0 flex-1 pb-16 md:pb-0">
        <Outlet />
      </main>
      <nav className="fixed inset-x-0 bottom-0 z-30 flex overflow-x-auto border-t border-zinc-200 bg-white md:hidden dark:border-zinc-800 dark:bg-zinc-900">
        {links.map((l) => (
          <Link
            key={l.to}
            to={l.to}
            activeOptions={{ exact: l.to === "/" }}
            className="flex min-w-16 flex-1 flex-col items-center gap-0.5 py-2 text-xs data-[status=active]:text-blue-600"
          >
            <l.icon size={18} /> {l.label}
          </Link>
        ))}
        <button
          type="button"
          onClick={logout}
          className="flex min-w-16 flex-1 flex-col items-center gap-0.5 py-2 text-xs"
        >
          <LogOut size={18} /> {t("nav.logout")}
        </button>
      </nav>
      <Toaster />
    </div>
  );
}
