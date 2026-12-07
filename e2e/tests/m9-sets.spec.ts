// Label sets (D-169), cut lines (D-170) and repeat frames over list fields (D-171) in the studio.
import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers.ts";

test.beforeEach(async ({}, info) => {
  test.skip(info.project.name !== "chromium", "studio pages run in Chromium");
});

async function api<T = unknown>(page: Page, method: string, path: string, body?: unknown): Promise<T> {
  const r = await page.request.fetch(`/api/v1${path}`, {
    method,
    headers: { "X-Tagwerk-CSRF": "1", ...(body ? { "Content-Type": "application/json" } : {}) },
    data: body ? JSON.stringify(body) : undefined,
  });
  expect(r.ok(), `${method} ${path} → ${r.status()}`).toBeTruthy();
  return (r.status() === 204 ? undefined : await r.json()) as T;
}

const portsTemplate = (name: string) => ({
  name,
  document: {
    format: "tagwerk.label/1",
    size: { mode: "fixed", widthMm: 50, heightMm: 25 },
    fields: [
      { key: "host", label: "Host", type: "text", required: true, sample: "srv1" },
      { key: "ports", label: "Ports", type: "list", required: true, itemFields: [{ key: "name", label: "Port", type: "text", required: true }] },
    ],
    pages: [
      {
        id: "p1",
        root: {
          id: "root",
          type: "frame",
          layout: { mode: "flow", direction: "column" },
          children: [
            { id: "h", type: "text", content: "{{host}}", flex: { grow: 1 } },
            {
              id: "row",
              name: "Portreihe",
              type: "frame",
              flex: { grow: 1 },
              layout: { mode: "flow", direction: "row", dividers: { widthMm: 0.2, role: "cut" } },
              repeat: { field: "ports" },
              children: [{ id: "pt", type: "text", content: "{{item.name}}", flex: { grow: 1, basis: 0 } }],
            },
          ],
        },
      },
    ],
  },
});

test("REP repeat frame in the designer: list chips inside, repeat select on the frame, cut dividers", async ({ page }) => {
  await signIn(page);
  const created = await api<{ id: string }>(page, "POST", "/templates", portsTemplate(`Ports ${Date.now() % 100000}`));
  await page.goto(`/designer/${created.id}`);
  const discard = page.getByRole("button", { name: "Verwerfen" });
  if (await discard.isVisible({ timeout: 2000 }).catch(() => false)) await discard.click();
  const tree = page.getByRole("tree", { name: "Ebenen" });
  const ins = page.locator("aside").last();

  await tree.getByRole("treeitem").filter({ hasText: "{{item.name}}" }).click();
  const chips = ins.getByTestId("item-fields");
  await expect(chips).toContainText("Ports");
  await chips.getByRole("button", { name: "1/n" }).click();
  await expect(ins.getByLabel("Inhalt", { exact: true })).toHaveValue("{{item.name}} {{repeat.index}}/{{repeat.count}}");
  await expect(page.getByText("Keine Hinweise")).toBeVisible();

  await tree.getByRole("treeitem").filter({ hasText: "Portreihe" }).first().click();
  const repeat = ins.getByTestId("repeat-controls").getByRole("combobox", { name: "Wiederholen für" });
  await expect(repeat).toHaveValue("ports");
  await expect(ins.getByLabel("Trennlinien: Schnittlinie")).toBeChecked();
  await repeat.selectOption("");
  // outside a repeat frame item.* is an unknown reference
  await tree.getByRole("treeitem").filter({ hasText: "{{item.name}}" }).click();
  await expect(ins.getByText("Unbekannte Referenzen: item, repeat")).toBeVisible();
  await expect(ins.getByTestId("item-fields")).toHaveCount(0);
  await tree.getByRole("treeitem").filter({ hasText: "Portreihe" }).first().click();
  await ins.getByTestId("repeat-controls").getByRole("combobox", { name: "Wiederholen für" }).selectOption("ports");
  await tree.getByRole("treeitem").filter({ hasText: "{{item.name}}" }).click();
  await expect(ins.getByTestId("item-fields")).toBeVisible();
});

test("REP a list field is filled as a table on the start page and printed", async ({ page }) => {
  await signIn(page);
  const name = `Portliste ${Date.now() % 100000}`;
  const created = await api<{ id: string }>(page, "POST", "/templates", portsTemplate(name));
  await page.goto("/");
  await page.getByLabel("Format oder Vorlage suchen").fill(name);
  await page.getByTestId("pick-template").filter({ hasText: name }).click();
  await page.getByRole("textbox", { name: "Host", exact: true }).fill("srv-db-01");
  const list = page.getByTestId("list-ports");
  await list.getByRole("button", { name: "Eintrag", exact: true }).click();
  await list.getByRole("button", { name: "Eintrag", exact: true }).click();
  await list.getByRole("textbox", { name: "Ports 1 Port" }).fill("eth0");
  await list.getByRole("textbox", { name: "Ports 2 Port" }).fill("eth1");
  await list.getByRole("button", { name: "Aus Tabelle einfügen" }).click();
  await list.getByRole("textbox", { name: "Aus Tabelle einfügen" }).fill("ipmi\n");
  await list.getByRole("button", { name: "Übernehmen" }).click();
  await expect(list.getByRole("textbox", { name: "Ports 3 Port" })).toHaveValue("ipmi");
  await page.getByRole("button", { name: "Drucken", exact: true }).click();
  await expect
    .poll(async () => {
      const jobs = await api<{ items: { id: string; templateId: string | null }[] }>(page, "GET", "/jobs?limit=5");
      const j = jobs.items.find((x) => x.templateId === created.id);
      if (!j) return null;
      const d = await api<{ records?: { ports: { name: string }[] }[] }>(page, "GET", `/jobs/${j.id}`);
      return d.records?.[0]?.ports.map((p) => p.name) ?? null;
    })
    .toEqual(["eth0", "eth1", "ipmi"]);
});

test("SET label sets appear on the jobs page and can be reprinted as a whole", async ({ page }) => {
  await signIn(page);
  const title = `Satz ${Date.now() % 100000}`;
  const set = await api<{ id: string }>(page, "POST", "/print/batch", {
    title,
    items: [
      { template: "qf-text", data: { text: "PSU1" } },
      { template: "qf-text", data: { text: "PSU2" } },
    ],
  });
  await page.goto("/jobs");
  const row = page.getByTestId("batch-row").filter({ hasText: title });
  await expect(row).toBeVisible();
  await expect(row).toContainText("fertig", { timeout: 20_000 });
  await expect(page.getByTestId("job-row").filter({ hasText: `${title} · 1/2` })).toContainText("Satz");
  await row.getByRole("button", { name: "Satz nachdrucken" }).click();
  await expect(page.getByTestId("batch-row").filter({ hasText: title })).toHaveCount(2);
  const sets = await api<{ items: { reprintOf: string | null }[] }>(page, "GET", `/batches?q=${encodeURIComponent(title)}`);
  expect(sets.items.some((b) => b.reprintOf === set.id)).toBe(true);
});
