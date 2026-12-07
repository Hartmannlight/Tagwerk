// M7 acceptance in the browser (spec 14): rebuild the inventory template (spec 3.10) in the designer, save, check the
// preview matrix, print on 50×25 and 62×29; contract change warns on save; a local system font prints bit-identically
// from a browser that does not have it; designer budgets (spec 13).
import { expect, firefox, test, type Locator, type Page } from "@playwright/test";
import { signIn } from "./helpers.ts";

const PROPERTY_BUDGET_MS = Number(process.env.TAGWERK_DESIGNER_BUDGET_MS ?? 50);
const FRAME_BUDGET_MS = Number(process.env.TAGWERK_DRAG_FRAME_BUDGET_MS ?? 16);

// Chromium runs in the new headless mode with the hub origin treated as secure (playwright.config.ts, D-156).

test.beforeEach(async ({ page }, info) => {
  test.skip(info.project.name !== "chromium", "designer acceptance runs in Chromium (desktop designer, Local Font Access)");
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.addInitScript(() => localStorage.setItem("tw.lang", "de"));
});

async function api<T = unknown>(page: Page, method: string, path: string, body?: unknown): Promise<T> {
  const r = await page.request.fetch(`/api/v1${path}`, {
    method,
    headers: { "X-Tagwerk-CSRF": "1", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    data: body === undefined ? undefined : JSON.stringify(body),
  });
  expect(r.ok(), `${method} ${path} → ${r.status()} ${await r.text()}`).toBeTruthy();
  return r.status() === 204 ? (undefined as T) : ((await r.json()) as T);
}

interface Printer { id: string; name: string }
interface Profile { id: string; name: string; widthMm: number; lengthMm: number | null }
interface Job { id: string; state: string; createdAt: string; links?: { labels: string | null } }

async function testPrinter(page: Page): Promise<Printer> {
  const { items } = await api<{ items: Printer[] }>(page, "GET", "/printers");
  const p = items.find((x) => x.name === "Testdrucker");
  expect(p, "test printer").toBeTruthy();
  return p!;
}

async function profile(page: Page, name: string, widthMm: number, lengthMm: number): Promise<Profile> {
  const { items } = await api<{ items: Profile[] }>(page, "GET", "/media-profiles");
  return items.find((p) => p.widthMm === widthMm && p.lengthMm === lengthMm) ?? (await api<Profile>(page, "POST", "/media-profiles", { name, widthMm, lengthMm, gapMm: 3, sensing: "gap" }));
}

async function loadRoll(page: Page, printerId: string, profileId: string) {
  await api(page, "PUT", `/printers/${printerId}/roll`, { newRoll: { profileId }, previousRollState: "stock" });
}

async function lastJobAfter(page: Page, since: string): Promise<Job> {
  let job: Job | undefined;
  await expect
    .poll(
      async () => {
        const { items } = await api<{ items: Job[] }>(page, "GET", "/jobs?limit=5");
        job = items.find((j) => j.createdAt > since);
        return job?.state;
      },
      { timeout: 30_000 },
    )
    .toBe("completed");
  return job!;
}

async function labelPng(page: Page, jobId: string): Promise<Buffer> {
  const r = await page.request.get(`/api/v1/jobs/${jobId}/labels/0.png`);
  expect(r.ok()).toBeTruthy();
  return r.body();
}

const pngSize = (b: Buffer) => ({ w: b.readUInt32BE(16), h: b.readUInt32BE(20) });

/** Clicks the designer canvas at a relative position (0…1). */
async function clickCanvas(page: Page, fx: number, fy: number) {
  const box = (await page.getByTestId("designer-canvas").boundingBox())!;
  await page.mouse.click(box.x + box.width * fx, box.y + box.height * fy);
}

/** Leaves any inspector input so the designer's shortcuts apply again. */
async function blur(page: Page) {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

/** Inserts with a tool shortcut and waits until the preview has laid out the new node (hits use the last layout). */
async function insert(page: Page, key: string, fx: number, fy: number) {
  const canvas = page.getByTestId("designer-canvas");
  const before = Number(await canvas.getAttribute("data-layout-count"));
  await blur(page);
  // deselect first: a tool key on a selected empty cell would fill that cell right away
  await page.keyboard.press("Escape");
  await page.keyboard.press(key);
  await clickCanvas(page, fx, fy);
  await expect.poll(async () => Number(await canvas.getAttribute("data-layout-count"))).toBeGreaterThan(before);
}

/** opens the text inspector's "Erweitert" section (settings beyond font, size and alignment) */
async function advanced(ins: Locator) {
  const d = ins.getByTestId("text-advanced");
  if (!(await d.evaluate((e) => (e as HTMLDetailsElement).open))) await d.locator("summary").click();
}
const inspector = (page: Page): Locator => page.locator("aside").last();
/** Left designer panel (layers/fields/…); the first <aside> is the app navigation. */
const leftPanel = (page: Page): Locator => page.locator("aside").nth(1);

/** Opens the designer; an autosaved draft from an earlier run is discarded. */
async function openDesigner(page: Page, id = "new") {
  await page.goto(`/designer/${encodeURIComponent(id)}`);
  await expect(page.getByTestId("designer-ms")).toBeVisible({ timeout: 20_000 });
  const discard = page.getByRole("dialog").getByRole("button", { name: "Verwerfen" });
  if (await discard.isVisible({ timeout: 1_500 }).catch(() => false)) await discard.click();
}

async function save(page: Page) {
  await page.keyboard.press("Control+s");
}

test("M7 DES-01 DES-02 TPL-01 inventory template (3.10) built in the designer, matrix, printed on 50×25 and 62×29, contract warning", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page);
  const printer = await testPrinter(page);
  const p50 = await profile(page, "50 × 25 mm", 50, 25);
  const p62 = await profile(page, "62 × 29 mm", 62, 29);

  await openDesigner(page);
  const tree = page.getByRole("tree", { name: "Ebenen" });
  const ins = inspector(page);

  // root: flow row, gap 1.5
  await tree.getByRole("treeitem").filter({ hasText: "root" }).click();
  await ins.getByLabel("Richtung", { exact: true }).selectOption("row");
  await ins.getByLabel("Abstand", { exact: true }).fill("1.5");
  // drop the starter text
  await tree.getByRole("treeitem").filter({ hasText: "{{text}}" }).click();
  await blur(page);
  await page.keyboard.press("Delete");
  await expect(tree.getByRole("treeitem")).toHaveCount(1);

  // fields: name, id, place
  await page.getByRole("tab", { name: "Felder" }).click();
  const fields = leftPanel(page);
  await fields.getByRole("button", { name: /\{\{text\}\}/ }).click();
  await fields.getByLabel("Schlüssel", { exact: true }).fill("name");
  await fields.getByLabel("Schlüssel", { exact: true }).press("Tab");
  await fields.getByLabel("Bezeichnung", { exact: true }).fill("Bezeichnung");
  await fields.getByLabel("Beispielwert", { exact: true }).fill("Akkuschrauber");
  await fields.getByRole("button", { name: "Feld hinzufügen" }).click();
  await fields.getByLabel("Schlüssel", { exact: true }).fill("id");
  await fields.getByLabel("Schlüssel", { exact: true }).press("Tab");
  await fields.getByLabel("Bezeichnung", { exact: true }).fill("Inventar-Nr.");
  await fields.getByLabel("Pflichtfeld", { exact: true }).check();
  await fields.getByLabel("Beispielwert", { exact: true }).fill("INV-00423");
  await fields.getByLabel("Muster (RegEx)", { exact: true }).fill("^[A-Z0-9-]{3,20}$");
  await fields.getByRole("button", { name: "Feld hinzufügen" }).click();
  await fields.getByLabel("Schlüssel", { exact: true }).fill("place");
  await fields.getByLabel("Schlüssel", { exact: true }).press("Tab");
  await fields.getByLabel("Bezeichnung", { exact: true }).fill("Ort");
  await fields.getByLabel("Beispielwert", { exact: true }).fill("Keller / Regal 2");
  await page.getByRole("tab", { name: "Ebenen" }).click();

  // QR code bound to {{id}}, then a column frame that takes the rest
  await insert(page, "q", 0.3, 0.5);
  await ins.getByLabel("Wert", { exact: true }).fill("{{id}}");
  await ins.getByLabel("Wert", { exact: true }).blur();
  await insert(page, "f", 0.85, 0.5);
  await ins.getByLabel("Abstand", { exact: true }).fill("0.5");
  await ins.getByLabel("Abstand", { exact: true }).blur();

  // three texts inside the column
  const texts: { content: string; set(): Promise<void> }[] = [
    {
      content: "{{name}}",
      set: async () => {
        await advanced(ins);
        await ins.getByLabel("Stärke", { exact: true }).selectOption("700");
        await ins.getByLabel("Größe", { exact: true }).fill("6");
        await ins.getByLabel("Einpassen", { exact: true }).selectOption("both");
        await ins.getByLabel("Max. Zeilen", { exact: true }).fill("2");
      },
    },
    {
      content: "{{id}}",
      set: async () => {
        await ins.getByLabel("Schrift", { exact: true }).selectOption("JetBrains Mono");
        await ins.getByLabel("Größe", { exact: true }).fill("2.8");
        await advanced(ins);
        await ins.getByLabel("Einpassen", { exact: true }).selectOption("none");
        await ins.getByLabel("Füllen (wächst mit)", { exact: true }).uncheck();
      },
    },
    {
      content: "{{place}}",
      set: async () => {
        await ins.getByLabel("Größe", { exact: true }).fill("2.4");
        await ins.getByLabel("Füllen (wächst mit)", { exact: true }).uncheck();
        await ins.getByText("Sichtbarkeit").click();
        await ins.getByLabel("Sichtbar wenn", { exact: true }).selectOption("__height");
        await expect(ins.getByLabel("Min", { exact: true }).last()).toHaveValue("20");
      },
    },
  ];
  for (const x of texts) {
    await insert(page, "t", 0.85, 0.5);
    await ins.getByLabel("Inhalt", { exact: true }).fill(x.content);
    await ins.getByLabel("Inhalt", { exact: true }).press("Escape");
    await ins.getByLabel("Inhalt", { exact: true }).blur();
    await x.set();
  }
  await expect(page.getByText("Keine Hinweise")).toBeVisible();

  // undo/redo round trip leaves the document unchanged
  await page.getByRole("button", { name: "Rückgängig" }).click();
  await page.getByRole("button", { name: "Wiederholen" }).click();

  const name = `Inventar E2E ${Date.now() % 100000}`;
  await page.getByRole("textbox", { name: "Name" }).first().fill(name);
  await save(page);
  await expect(page).toHaveURL(/\/designer\/(?!new)[^/]+$/, { timeout: 15_000 });
  const id = decodeURIComponent(page.url().split("/").pop()!);

  // the saved document has the structure of 3.10
  const tpl = await api<{ document: any; currentVersion: number }>(page, "GET", `/templates/${id}`);
  const root = tpl.document.pages[0].root;
  expect(root.layout).toMatchObject({ mode: "flow", direction: "row", gap: 1.5 });
  expect(root.children.map((c: any) => c.type)).toEqual(["barcode", "frame"]);
  expect(root.children[0]).toMatchObject({ symbology: "qr", value: "{{id}}", flex: { aspectRatio: 1 } });
  const col = root.children[1];
  expect(col.layout).toMatchObject({ mode: "flow", direction: "column", gap: 0.5 });
  expect(col.children.map((c: any) => c.content)).toEqual(["{{name}}", "{{id}}", "{{place}}"]);
  expect(col.children[0]).toMatchObject({ style: { font: { weight: 700 }, sizeMm: 6 }, fit: { mode: "both" }, maxLines: 2 });
  expect(col.children[1].style.font.family).toBe("JetBrains Mono");
  expect(col.children[2].visibleWhen).toEqual({ labelHeightMm: { min: 20 } });
  expect(tpl.document.fields.map((f: any) => f.key)).toEqual(["name", "id", "place"]);

  // preview matrix: both recommended sizes render with their aspect ratio
  await api(page, "PATCH", `/templates/${id}`, { recommendedMediaProfileIds: [p50.id, p62.id] });
  await page.goto(`/templates/${encodeURIComponent(id)}`);
  await page.getByRole("tab", { name: "Vorschau-Matrix" }).click();
  for (const p of [p50, p62]) {
    const img = page.getByRole("img", { name: p.name, exact: true });
    await expect(img).toBeVisible({ timeout: 20_000 });
    const dims = await img.evaluate((c: HTMLCanvasElement) => ({ w: c.width, h: c.height }));
    expect(dims.w / dims.h).toBeCloseTo(p.widthMm / p.lengthMm!, 1);
  }

  // print from the library on 50×25, then on 62×29
  for (const p of [p50, p62]) {
    await loadRoll(page, printer.id, p.id);
    await page.goto(`/templates/${encodeURIComponent(id)}`);
    await page.getByRole("textbox", { name: "Bezeichnung", exact: true }).fill("Akkuschrauber");
    await page.getByRole("textbox", { name: "Inventar-Nr.", exact: true }).fill("INV-00423");
    await page.getByRole("combobox", { name: "Drucker", exact: true }).selectOption(printer.id);
    await expect(page.getByText("Die Vorlage passt nicht")).toHaveCount(0);
    const since = new Date(Date.now() - 1000).toISOString();
    await page.getByRole("button", { name: "1 Etikett drucken" }).click();
    const job = await lastJobAfter(page, since);
    const { w, h } = pngSize(await labelPng(page, job.id));
    expect(w / h).toBeCloseTo(p.widthMm / p.lengthMm!, 1);
  }
  await loadRoll(page, printer.id, p50.id);

  // contract change: a new field warns on save and asks for a note
  await openDesigner(page, id);
  await page.getByRole("tab", { name: "Felder" }).click();
  await leftPanel(page).getByRole("button", { name: "Feld hinzufügen" }).click();
  await blur(page);
  await save(page);
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Feldvertrag ändert sich" })).toBeVisible();
  await expect(dialog.getByText("Feld neu: feld")).toBeVisible();
  await dialog.getByLabel("Änderungsnotiz", { exact: true }).fill("Feld ergänzt (E2E)");
  await dialog.getByRole("button", { name: "Speichern" }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await api<{ currentVersion: number }>(page, "GET", `/templates/${id}`)).currentVersion).toBe(2);
});

test("M7 FNT-02 a local system font prints bit-identically from a browser without that font", async ({ page, context }) => {
  test.setTimeout(180_000);
  await context.grantPermissions(["local-fonts"]);
  await signIn(page);
  const printer = await testPrinter(page);
  const p50 = await profile(page, "50 × 25 mm", 50, 25);
  await loadRoll(page, printer.id, p50.id);

  await openDesigner(page);
  await page.getByRole("tree", { name: "Ebenen" }).getByRole("treeitem").filter({ hasText: "{{text}}" }).click();
  const ins = inspector(page);
  await ins.getByRole("button", { name: "Systemschriften …" }).click();
  const dialog = page.getByRole("dialog");
  const ack = dialog.getByRole("button", { name: "Verstanden" });
  if (await ack.isVisible().catch(() => false)) await ack.click();
  await dialog.getByLabel("Suchen", { exact: true }).fill("Liberation Serif");
  await dialog.getByRole("button", { name: /Liberation Serif/ }).first().click();
  await expect(dialog).toBeHidden();
  await advanced(ins);
  await expect(ins.getByText("Schriftdatei fest gebunden")).toBeVisible();

  await page.getByRole("textbox", { name: "Name" }).first().fill(`Lokale Schrift ${Date.now() % 100000}`);
  await save(page);
  await expect(page).toHaveURL(/\/designer\/(?!new)[^/]+$/, { timeout: 30_000 });
  const id = decodeURIComponent(page.url().split("/").pop()!);
  const tpl = await api<{ document: any }>(page, "GET", `/templates/${id}`);
  const font = tpl.document.pages[0].root.children[0].style.font;
  expect(font.family).toBe("Liberation Serif");
  expect(font.assetId).toMatch(/^sha256:[0-9a-f]{64}$/);
  const head = await page.request.head(`/api/v1/assets/${font.assetId}`);
  expect(head.ok(), "font uploaded on save").toBeTruthy();

  const printFrom = async (p: Page) => {
    await p.goto(`/templates/${encodeURIComponent(id)}`);
    await p.getByRole("textbox", { name: "Text", exact: true }).fill("Hamburgefonstiv 0123");
    await p.getByRole("combobox", { name: "Drucker", exact: true }).selectOption(printer.id);
    const since = new Date(Date.now() - 1000).toISOString();
    await p.getByRole("button", { name: "1 Etikett drucken" }).click();
    return labelPng(page, (await lastJobAfter(page, since)).id);
  };
  const a = await printFrom(page);

  // a second browser (Firefox: no Local Font Access, the font is not installed for it either) prints the same bytes
  const ff = await firefox.launch({ channel: undefined, args: [] }); // not the file's chromium channel/flags
  try {
    const ctx = await ff.newContext({ baseURL: test.info().project.use.baseURL, storageState: await context.storageState(), viewport: { width: 1600, height: 1000 } });
    const p2 = await ctx.newPage();
    await p2.addInitScript(() => localStorage.setItem("tw.lang", "de"));
    expect(await p2.evaluate(() => "queryLocalFonts" in window).catch(() => false)).toBe(false);
    const b = await printFrom(p2);
    expect(Buffer.compare(a, b)).toBe(0);
  } finally {
    await ff.close();
  }
});

test("M7 spec 13 designer budgets: re-render after a property change (30 nodes), overlay follows a drag", async ({ page }, info) => {
  test.setTimeout(120_000);
  await signIn(page);
  // a document with 30 nodes on an absolute canvas
  const children = Array.from({ length: 29 }, (_, i) => ({
    id: `t${i}`,
    type: "text",
    content: `Zeile ${i} {{text}}`,
    style: { sizeMm: 2 },
    box: { x: (i % 3) * 16, y: Math.floor(i / 3) * 2.4, width: 15, height: 2.3 },
  }));
  const created = await api<{ id: string }>(page, "POST", "/templates", {
    name: `Budget ${Date.now() % 100000}`,
    document: {
      format: "tagwerk.label/1",
      meta: { name: "Budget" },
      size: { mode: "fixed", widthMm: 50, heightMm: 25 },
      fields: [{ key: "text", label: "Text", type: "text", required: false, sample: "x" }],
      pages: [{ id: "p1", root: { id: "root", type: "frame", layout: { mode: "absolute" }, children } }],
    },
  });
  await openDesigner(page, created.id);

  // property change → re-render time (median over several edits)
  await page.getByRole("tree", { name: "Ebenen" }).getByRole("treeitem").filter({ hasText: "Zeile 4 " }).click();
  const size = inspector(page).getByLabel("Größe", { exact: true });
  const samples: number[] = [];
  for (const v of ["2.1", "2.2", "2.3", "2.4", "2.5", "2.2", "2.1", "2"]) {
    const before = await page.getByTestId("designer-ms").textContent();
    await size.fill(v);
    await expect(page.getByTestId("designer-ms")).not.toHaveText(before ?? "", { timeout: 5_000 }).catch(() => undefined);
    samples.push(parseFloat((await page.getByTestId("designer-ms").textContent()) ?? "NaN"));
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)]!;
  info.annotations.push({ type: "designer-render-median-ms", description: String(median) });
  console.log(`designer re-render median ${median} ms (samples ${samples.join(", ")})`);
  expect(median).toBeLessThanOrEqual(PROPERTY_BUDGET_MS);

  // drag: frame intervals while the overlay follows the mouse
  await size.blur();
  const canvas = page.getByTestId("designer-canvas");
  const box = (await canvas.boundingBox())!;
  const start = { x: box.x + (box.width * 23.5) / 50, y: box.y + (box.height * 3.55) / 25 }; // centre of node t4
  await page.evaluate(() => {
    (window as any).__frames = [];
    let last = performance.now();
    const tick = (t: number) => {
      (window as any).__frames.push(t - last);
      last = t;
      if ((window as any).__frames.length < 400) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let i = 1; i <= 40; i++) await page.mouse.move(start.x + i * 4, start.y + i);
  await page.mouse.up();
  const frames: number[] = await page.evaluate(() => (window as any).__frames.slice(1));
  frames.sort((a, b) => a - b);
  const p50f = frames[Math.floor(frames.length / 2)]!;
  info.annotations.push({ type: "designer-drag-frame-median-ms", description: p50f.toFixed(1) });
  console.log(`designer drag frame median ${p50f.toFixed(1)} ms, p90 ${frames[Math.floor(frames.length * 0.9)]!.toFixed(1)} ms over ${frames.length} frames`);
  expect(p50f).toBeLessThanOrEqual(FRAME_BUDGET_MS + 1);
});
