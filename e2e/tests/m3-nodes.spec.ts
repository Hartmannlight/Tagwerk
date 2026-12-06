// M3 in the browser: nodes page with the local node and the pairing dialog (NOD-01, NOD-02).
import { expect, test } from "@playwright/test";
import { signIn } from "./helpers.ts";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("tw.lang", "de"));
});

test("NOD-01 NOD-02 nodes page lists the local node; pairing dialog shows a single-use command", async ({
  page,
}) => {
  await signIn(page);
  await page.goto("/nodes");
  const local = page.getByTestId("node-card").filter({ hasText: "Lokaler Node" });
  await expect(local).toBeVisible({ timeout: 15_000 });
  await expect(local.getByText("Online")).toBeVisible();

  await page.getByRole("button", { name: "Node hinzufügen" }).click();
  const cmd = page.getByRole("dialog").getByLabel("Kopplungsbefehl");
  await expect(cmd).toHaveValue(/^sudo tagwerk-node pair --hub https?:\/\/\S+ --token twp_[A-Za-z0-9]+/);
  await expect(page.getByRole("dialog").getByText(/gültig bis/)).toBeVisible();
});
