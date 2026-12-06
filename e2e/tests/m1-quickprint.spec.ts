// M1 acceptance in the browser (spec 14): fresh hub → setup → test printer → type text → print → completed, history shows the artifact.
import { expect, test } from "@playwright/test";
import { signIn } from "./helpers.ts";

const BUDGET_MS = Number(process.env.TAGWERK_PREVIEW_BUDGET_MS ?? 30);

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("tw.lang", "de"));
});

test("M1 QP-01 QP-02 QP-07 QP-09 setup → test printer → print → completed with artifact in history", async ({
  page,
}, info) => {
  await signIn(page);
  // QP-01: the test printer is preselected and ready
  await expect(page.getByRole("combobox", { name: "Drucker" })).toHaveValue(/prn_/);
  await expect(page.getByText("Bereit").first()).toBeVisible({ timeout: 20_000 });

  const label = `E2E ${info.project.name} ${Date.now() % 100000}`;
  const input = page.getByRole("textbox", { name: "Text" });
  await input.fill(label);
  // QP-02: live preview renders
  await expect(page.getByTestId("preview-ms")).toBeVisible({ timeout: 20_000 });
  const box = await page.getByTestId("preview").boundingBox();
  expect(box!.width).toBeGreaterThan(100);

  // QP-07: Ctrl+Enter prints (multiline text field), toast shows the result
  await input.press("Control+Enter");
  await expect(page.getByRole("status").filter({ hasText: "Gedruckt" })).toBeVisible({ timeout: 20_000 });

  // QP-09: history with thumbnail of the artifact
  const history = page.getByRole("complementary", { name: "Verlauf" });
  const item = history.getByRole("listitem").filter({ hasText: label });
  await expect(item.getByText("Gedruckt")).toBeVisible();
  await expect(item.locator("img")).toHaveJSProperty("complete", true);
  expect(await item.locator("img").evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(100);

  // job list shows the completed job
  await page.goto("/jobs");
  await expect(page.getByTestId("job-row").filter({ hasText: label }).getByText("Gedruckt")).toBeVisible();
});

test("QP-02 preview budget: update after a keystroke (50×25 mm)", async ({ page }, info) => {
  test.skip(info.project.name === "mobile", "budget is defined for laptops");
  await signIn(page);
  const input = page.getByRole("textbox", { name: "Text" });
  await input.fill("Budget");
  await expect(page.getByTestId("preview-ms")).toBeVisible({ timeout: 20_000 });
  const samples: number[] = [];
  for (const ch of "Gewürze 2026") {
    const before = await page.getByTestId("preview-ms").textContent();
    await input.pressSequentially(ch);
    await expect(page.getByTestId("preview-ms"))
      .not.toHaveText(before ?? "", { timeout: 5_000 })
      .catch(() => undefined);
    samples.push(parseFloat((await page.getByTestId("preview-ms").textContent()) ?? "NaN"));
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)]!;
  info.annotations.push({ type: "preview-median-ms", description: String(median) });
  console.log(`[${info.project.name}] preview median ${median} ms, samples ${samples.join(", ")}`);
  expect(median).toBeLessThanOrEqual(BUDGET_MS);
});
