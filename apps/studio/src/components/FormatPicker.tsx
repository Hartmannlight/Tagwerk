// Start page, left column "Was drucken?" (concept 2026-12-06): quick formats and the user's templates in ONE list
// with a search, so choosing what to print happens in a single place.
import { useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ArrowRight, Plus, Search, Square, Star, type LucideIcon } from "lucide-react";
import { QUICK_FORMATS } from "@tagwerk/label-format";
import i18n from "../lib/i18n.ts";
import { get, type Me, type Page } from "../lib/api.ts";
import type { TemplateMetaDto } from "../pages/Templates.tsx";

const strings = (de: boolean) => ({
  title: de ? "Was drucken?" : "What to print?",
  search: de ? "Format oder Vorlage suchen" : "Search formats and templates",
  quick: de ? "Schnell" : "Quick",
  templates: de ? "Meine Vorlagen" : "My templates",
  all: de ? "Alle Vorlagen" : "All templates",
  fits: de ? "passt" : "fits",
  fitsTitle: de ? "passt zur eingelegten Rolle" : "fits the loaded roll",
  none: de ? "Noch keine eigenen Vorlagen." : "No templates of your own yet.",
  noMatch: de ? "Nichts gefunden." : "Nothing found.",
  create: de ? "Vorlage gestalten" : "Design a template",
});
for (const lang of ["de", "en"]) i18n.addResourceBundle(lang, "translation", { pick: strings(lang === "de") }, true, false);

export type Choice = { kind: "quick"; id: string } | { kind: "template"; id: string };

export function FormatPicker({
  value,
  onChange,
  icons,
  profileId,
  me,
}: {
  value: Choice;
  onChange(c: Choice): void;
  icons: Record<string, LucideIcon>;
  profileId: string | null;
  me?: Me;
}) {
  const { t, i18n: i } = useTranslation();
  const lang = i.language === "en" ? "en" : "de";
  const [q, setQ] = useState("");
  const list = useQuery({
    queryKey: ["templates", "picker"],
    queryFn: () => get<Page<TemplateMetaDto>>("/templates?kind=template&sort=used"),
  });
  const canDesign = me?.permissions.includes("templates:write") ?? false;
  const fits = (x: TemplateMetaDto) => !!profileId && x.recommendedMediaProfileIds.includes(profileId);
  const needle = q.trim().toLowerCase();
  const quick = QUICK_FORMATS.filter((f) => !needle || f.name[lang].toLowerCase().includes(needle));
  const templates = useMemo(
    () =>
      [...(list.data?.items ?? [])]
        .filter((x) => !x.archived && (!needle || x.name.toLowerCase().includes(needle) || x.tags.some((g) => g.toLowerCase().includes(needle))))
        .sort((a, b) => Number(fits(b)) - Number(fits(a)) || Number(b.favorite) - Number(a.favorite) || b.printCount - a.printCount),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [list.data, needle, profileId],
  );
  const shown = needle ? templates : templates.slice(0, 8);

  return (
    <section aria-labelledby="pick-title" className="space-y-3 rounded-lg bg-white p-3 shadow-sm dark:bg-zinc-900">
      <h2 id="pick-title" className="text-sm font-semibold text-zinc-600 dark:text-zinc-400">{t("pick.title")}</h2>
      <label className="flex items-center gap-1.5 rounded-md border border-zinc-300 px-2 py-1 text-sm focus-within:border-blue-500 dark:border-zinc-700">
        <Search size={14} className="text-zinc-400" />
        <input aria-label={t("pick.search")} placeholder={t("pick.search")} value={q} onChange={(e) => setQ(e.target.value)} className="min-w-0 flex-1 bg-transparent outline-none" />
      </label>

      {quick.length > 0 && (
        <div>
          <h3 className="mb-1 text-xs text-zinc-500">{t("pick.quick")}</h3>
          <div role="radiogroup" aria-label={t("quick.formats")} className="grid grid-cols-3 gap-1 sm:grid-cols-6 lg:grid-cols-2">
            {quick.map((f) => {
              const Icon = icons[f.icon] ?? Square;
              const active = value.kind === "quick" && value.id === f.id;
              return (
                <button
                  key={f.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => onChange({ kind: "quick", id: f.id })}
                  className={`flex flex-col items-center gap-0.5 rounded-md border px-1 py-1.5 text-center text-xs leading-tight ${active ? "border-blue-600 bg-blue-50 text-blue-800 dark:bg-blue-950 dark:text-blue-200" : "border-zinc-200 hover:border-zinc-400 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"}`}
                >
                  <Icon size={16} />
                  <span>{f.name[lang]}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div>
        <h3 className="mb-1 text-xs text-zinc-500">{t("pick.templates")}</h3>
        {list.isSuccess && templates.length === 0 && <p className="text-xs text-zinc-500">{needle ? t("pick.noMatch") : t("pick.none")}</p>}
        <div role="radiogroup" aria-label={t("pick.templates")} className="space-y-1">
          {shown.map((x) => {
            const active = value.kind === "template" && value.id === x.id;
            return (
              <button
                key={x.id}
                type="button"
                role="radio"
                aria-checked={active}
                data-testid="pick-template"
                onClick={() => onChange({ kind: "template", id: x.id })}
                className={`flex w-full items-center gap-2 rounded-md border p-1 text-left text-sm ${active ? "border-blue-600 bg-blue-50 dark:bg-blue-950" : "border-zinc-200 hover:border-zinc-400 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"}`}
              >
                <span className="flex h-8 w-12 shrink-0 items-center justify-center overflow-hidden rounded bg-zinc-100 dark:bg-zinc-800">
                  <img src={`/api/v1/templates/${x.id}/thumbnail.png?v=${x.currentVersion}`} alt="" loading="lazy" className="max-h-7 max-w-11 bg-white [image-rendering:pixelated]" />
                </span>
                <span className="min-w-0 flex-1 truncate">{x.name}</span>
                {x.favorite && <Star size={12} className="shrink-0 fill-amber-400 text-amber-400" />}
                {fits(x) && <span title={t("pick.fitsTitle")} className="shrink-0 rounded bg-green-100 px-1 text-[10px] text-green-800 dark:bg-green-950 dark:text-green-300">{t("pick.fits")}</span>}
              </button>
            );
          })}
        </div>
        <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs">
          <Link to="/templates" className="flex items-center gap-1 text-blue-700 hover:underline dark:text-blue-300">
            {t("pick.all")} <ArrowRight size={12} />
          </Link>
          {canDesign && (
            <Link to="/designer/new" className="flex items-center gap-1 text-blue-700 hover:underline dark:text-blue-300">
              <Plus size={12} /> {t("pick.create")}
            </Link>
          )}
        </div>
      </div>
    </section>
  );
}
