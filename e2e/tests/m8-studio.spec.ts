// M8 studio pages and the designer feedback round (2026-12-06): integrations (targets, API keys, webhooks),
// backup download, template strip on the start page, splitting the label into cells and filling them.
import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers.ts";

test.beforeEach(async ({}, info) => {
  test.skip(info.project.name !== "chromium", "studio admin pages run in Chromium");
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

test("INT targets, API keys and webhooks are managed in the studio; the token is shown once", async ({ page }) => {
  await signIn(page);
  await page.getByRole("link", { name: "Integrationen" }).click();
  await expect(page.getByRole("heading", { name: "Integrationen" })).toBeVisible();

  // target
  const slug = `e2e-${Date.now() % 100000}`;
  await page.getByRole("button", { name: "Neu" }).click();
  const dlg = page.getByRole("dialog");
  await dlg.getByLabel("Name", { exact: true }).fill("E2E Ziel");
  await dlg.getByLabel(/Kennung/).fill(slug);
  await dlg.getByRole("button", { name: "Testdrucker" }).click();
  await dlg.getByRole("button", { name: "Speichern" }).click();
  await expect(page.getByTestId("target-card").filter({ hasText: slug })).toBeVisible();

  // API key restricted to the target
  await page.getByRole("tab", { name: "API-Schlüssel" }).click();
  await page.getByRole("button", { name: "Neu" }).click();
  await dlg.getByLabel("Name", { exact: true }).fill("E2E Schlüssel");
  await dlg.getByLabel("E2E Ziel").check();
  await dlg.getByRole("button", { name: "Speichern" }).click();
  const token = await page.getByRole("dialog", { name: "Schlüssel erstellt" }).getByRole("textbox").inputValue();
  expect(token).toMatch(/^tw_[0-9A-Za-z]{43}$/);
  await page.getByRole("button", { name: "OK" }).click();
  const card = page.getByTestId("key-card").filter({ hasText: "E2E Schlüssel" });
  await expect(card).toContainText(slug);
  await expect(card).toContainText(`tw_${token.slice(3, 11)}`);
  await expect(page.locator("body")).not.toContainText(token);

  // the key prints to its target via the API
  const r = await page.request.post("/api/v1/print", {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    data: { template: "qf-text", target: slug, data: { text: "Ziel" } },
  });
  expect(r.status()).toBe(201);

  // webhook: created, secret shown once, then deleted again
  await page.getByRole("tab", { name: "Webhooks" }).click();
  await page.getByRole("button", { name: "Neu" }).click();
  await dlg.getByLabel("Name", { exact: true }).fill("E2E Hook");
  await dlg.getByLabel("URL", { exact: true }).fill("http://127.0.0.1:9/hook");
  await dlg.getByRole("button", { name: "Speichern" }).click();
  await expect(page.getByRole("dialog", { name: "Geheimnis" }).getByRole("textbox")).toHaveValue(/^whsec_/);
  await page.getByRole("button", { name: "OK" }).click();
  const hook = page.getByTestId("webhook-card").filter({ hasText: "E2E Hook" });
  await expect(hook).toBeVisible();
  page.once("dialog", (d) => void d.accept());
  await hook.getByRole("button", { name: "Löschen" }).click();
  await expect(hook).toHaveCount(0);
});

test("ADM-04 the backup is downloaded from the system page", async ({ page }) => {
  await signIn(page);
  await page.getByRole("link", { name: "System" }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Sicherung herunterladen" }).click();
  const d = await download;
  expect(d.suggestedFilename()).toMatch(/^tagwerk-backup-\d{8}T\d{6}Z\.tar\.zst$/);
});

test("start page offers formats and templates; the designer splits the label into cells that are filled from the inspector", async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole("link", { name: "Schnelldruck" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Was drucken?" })).toBeVisible();

  await page.goto("/designer/new");
  const discard = page.getByRole("button", { name: "Verwerfen" });
  if (await discard.isVisible({ timeout: 2000 }).catch(() => false)) await discard.click();
  await page.getByRole("button", { name: "In 2 Spalten teilen" }).click();
  // the empty cell is selected and offers content
  const fill = page.getByTestId("cell-fill");
  await expect(fill).toBeVisible();
  await fill.getByRole("button", { name: "QR-Code" }).click();
  await expect(page.getByTestId("designer-canvas")).toHaveAttribute("data-layout-count", /\d+/);

  // a text gets a new field from the inspector and a preset
  await page.getByRole("tree", { name: "Ebenen" }).getByRole("treeitem").filter({ hasText: "{{text}}" }).click();
  const ins = page.locator("aside").last();
  await ins.getByTestId("text-fields").getByRole("button", { name: "Neues Feld" }).click();
  await expect(ins.getByLabel("Inhalt", { exact: true })).toHaveValue(/\{\{text\}\} \{\{feld_2\}\}/);
  await ins.getByRole("button", { name: /Titel/ }).click();

  await page.getByRole("textbox", { name: "Name" }).first().fill(`Raster ${Date.now() % 100000}`);
  await page.getByRole("button", { name: "Speichern" }).first().click();
  await expect(page).toHaveURL(/\/designer\/(?!new)[^/]+$/, { timeout: 15_000 });
  const id = decodeURIComponent(page.url().split("/").pop()!);
  const tpl = await api<{ document: any }>(page, "GET", `/templates/${id}`);
  const root = tpl.document.pages[0].root;
  expect(root.layout).toMatchObject({ mode: "flow", direction: "row" });
  expect(root.children).toHaveLength(2);
  expect(root.children[0].children[0]).toMatchObject({ type: "text", content: "{{text}} {{feld_2}}", style: { font: { weight: 700 } } });
  expect(root.children[1].children[0]).toMatchObject({ type: "barcode", symbology: "qr", value: "{{text}}" });
  expect(tpl.document.fields.map((f: any) => f.key)).toEqual(["text", "feld_2"]);
});

test("splitting a selected element gives it a cell of its own; hiding it does not move its neighbours", async ({ page }) => {
  await signIn(page);
  await page.goto("/designer/new");
  const discard = page.getByRole("button", { name: "Verwerfen" });
  if (await discard.isVisible({ timeout: 2000 }).catch(() => false)) await discard.click();
  const tree = page.getByRole("tree", { name: "Ebenen" });
  await tree.getByRole("treeitem").filter({ hasText: "{{text}}" }).click();
  await page.getByRole("button", { name: "In 2 Spalten teilen" }).click();
  await page.getByTestId("cell-fill").getByRole("button", { name: "QR-Code" }).click();

  // pictures of the left (text) and right (QR) half of the label, before and after hiding the text in the editor
  const box = (await page.getByTestId("designer-canvas").boundingBox())!;
  const half = (right: boolean) =>
    page.screenshot({ clip: { x: box.x + (right ? box.width * 0.55 : 0), y: box.y, width: box.width * 0.45, height: box.height } });
  const [leftBefore, rightBefore] = [await half(false), await half(true)];
  await tree.getByRole("treeitem").filter({ hasText: "{{text}}" }).getByRole("button", { name: "Im Editor ausblenden" }).click();
  await expect.poll(async () => (await half(false)).equals(leftBefore)).toBe(false); // the text is gone …
  expect((await half(true)).equals(rightBefore)).toBe(true); // … the QR code did not move

  await page.getByRole("textbox", { name: "Name" }).first().fill(`Zelle ${Date.now() % 100000}`);
  await page.getByRole("button", { name: "Speichern" }).first().click();
  await expect(page).toHaveURL(/\/designer\/(?!new)[^/]+$/, { timeout: 15_000 });
  const id = decodeURIComponent(page.url().split("/").pop()!);
  const tpl = await api<{ document: any }>(page, "GET", `/templates/${id}`);
  const row = tpl.document.pages[0].root.children[0];
  expect(row.layout).toMatchObject({ mode: "flow", direction: "row" });
  expect(row.children.map((c: any) => c.type)).toEqual(["frame", "frame"]);
  expect(row.children[0].children[0]).toMatchObject({ type: "text", flex: { grow: 1 } });
  expect(row.children[1].children[0]).toMatchObject({ type: "barcode", symbology: "qr" });
});

test("start page: a template is chosen, filled in and printed without leaving the page", async ({ page }) => {
  await signIn(page);
  const name = `Start ${Date.now() % 100000}`;
  const created = await api<{ id: string }>(page, "POST", "/templates", {
    name,
    document: {
      format: "tagwerk.label/1",
      size: { mode: "flexible", designWidthMm: 50, designHeightMm: 25 },
      fields: [{ key: "ort", label: "Ort", type: "text", required: true, default: "Lager" }],
      pages: [{ id: "p1", root: { id: "root", type: "frame", layout: { mode: "flow", direction: "column" }, children: [{ id: "t", type: "text", content: "{{ort}}", flex: { grow: 1 } }] } }],
    },
  });
  await page.goto("/");
  await page.getByLabel("Format oder Vorlage suchen").fill(name);
  await page.getByTestId("pick-template").filter({ hasText: name }).click();
  const field = page.getByRole("textbox", { name: "Ort", exact: true });
  await expect(field).toHaveValue("Lager"); // default value from the template
  await field.fill("Regal 7");
  await page.getByRole("button", { name: "Drucken", exact: true }).click();
  await expect.poll(async () => {
    const jobs = await api<{ items: { templateId: string | null; title: string }[] }>(page, "GET", "/jobs?limit=5");
    return jobs.items.some((j) => j.templateId === created.id);
  }).toBe(true);
});

test("designer keys: v/h split, q fills the empty cell, the line between cells can be dragged", async ({ page }) => {
  await signIn(page);
  await page.goto("/designer/new");
  const discard = page.getByRole("button", { name: "Verwerfen" });
  if (await discard.isVisible({ timeout: 2000 }).catch(() => false)) await discard.click();
  const tree = page.getByRole("tree", { name: "Ebenen" });
  await tree.getByRole("treeitem").filter({ hasText: "{{text}}" }).click();
  await page.keyboard.press("v"); // vertical line → two columns, the empty one is selected
  await page.keyboard.press("q");
  await expect(tree.getByRole("treeitem").filter({ hasText: /^Code/ })).toHaveCount(1);
  await page.keyboard.press("Escape");

  const divider = page.getByTestId("cell-divider").first();
  const box = (await divider.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();

  await page.getByRole("textbox", { name: "Name" }).first().fill(`Tasten ${Date.now() % 100000}`);
  await page.getByRole("button", { name: "Speichern" }).first().click();
  await expect(page).toHaveURL(/\/designer\/(?!new)[^/]+$/, { timeout: 15_000 });
  const id = decodeURIComponent(page.url().split("/").pop()!);
  const tpl = await api<{ document: any }>(page, "GET", `/templates/${id}`);
  const [a, b] = tpl.document.pages[0].root.children[0].children;
  expect(a.children[0].type).toBe("text");
  expect(b.children[0]).toMatchObject({ type: "barcode", symbology: "qr" });
  expect(a.flex.grow).toBeGreaterThan(b.flex.grow); // the text cell got wider
  expect(a.flex.grow + b.flex.grow).toBeCloseTo(2, 5);
});

test("automatic values: date in a chosen format and the user are inserted as built-ins; a click on text in a cell selects the text", async ({ page }) => {
  await signIn(page);
  await page.goto("/designer/new");
  const discard = page.getByRole("button", { name: "Verwerfen" });
  if (await discard.isVisible({ timeout: 2000 }).catch(() => false)) await discard.click();
  const tree = page.getByRole("tree", { name: "Ebenen" });
  await tree.getByRole("treeitem").filter({ hasText: "{{text}}" }).click();
  await page.keyboard.press("v");
  await page.keyboard.press("q");
  await page.keyboard.press("Escape");

  // click on the text in the canvas (left cell) → the text inspector, not the cell's
  const canvas = page.getByTestId("designer-canvas");
  const box = (await canvas.boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.25, box.y + box.height * 0.5);
  const ins = page.locator("aside").last();
  const content = ins.getByLabel("Inhalt", { exact: true });
  await expect(content).toHaveValue("{{text}}");

  const auto = ins.getByTestId("auto-values");
  await auto.getByRole("combobox").selectOption("DD.MM.YYYY");
  await auto.getByRole("button", { name: "Benutzer" }).click();
  await expect(content).toHaveValue('{{text}} {{today | date("DD.MM.YYYY")}} {{user.name}}');
  await expect(page.getByText("Keine Hinweise")).toBeVisible(); // built-ins are known references
});
