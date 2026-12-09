import { expect, test } from "@playwright/test";

test("desktop disclosures dismiss outside the active group, switch, and restore focus", async ({ page }) => {
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "Main navigation" });
  const rights = nav.getByRole("button", { name: "Your Rights & CAS Powers" });
  const court = nav.getByRole("button", { name: "Court Process" });

  await rights.click();
  await expect(rights).toHaveAttribute("aria-expanded", "true");
  await nav.click({ position: { x: 5, y: 5 } });
  await expect(rights).toHaveAttribute("aria-expanded", "false");
  await rights.click();
  await court.click();
  await expect(rights).toHaveAttribute("aria-expanded", "false");
  await expect(court).toHaveAttribute("aria-expanded", "true");
  await nav.getByRole("link", { name: "First 5 Days" }).focus();
  await page.keyboard.press("Escape");
  await expect(court).toBeFocused();
  await expect(court).toHaveAttribute("aria-expanded", "false");
});

test("desktop selections and history changes close menus, including same-page selections", async ({ page }) => {
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "Main navigation" });
  const court = nav.getByRole("button", { name: "Court Process" });
  const firstDays = nav.getByRole("link", { name: "First 5 Days" });

  await court.click();
  await firstDays.click();
  await expect(page).toHaveURL(/\/five-day-rule$/);
  await expect(court).toHaveAttribute("aria-expanded", "false");
  await court.click();
  await page.goBack();
  await expect(court).toHaveAttribute("aria-expanded", "false");
  await court.click();
  await page.goForward();
  await expect(page).toHaveURL(/\/five-day-rule$/);
  await expect(court).toHaveAttribute("aria-expanded", "false");
  await court.click();
  await expect(firstDays).toHaveAttribute("aria-current", "page");
  await firstDays.click();
  await expect(court).toHaveAttribute("aria-expanded", "false");
});

test("desktop menus stay inside the viewport and reset after resizing", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 });
  await page.goto("/");
  const resources = page.getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Resources" });
  await resources.click();
  const link = page.getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Data Deletion" });
  await expect(link).toBeVisible();
  const bounds = await link.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(800);
  await page.setViewportSize({ width: 900, height: 600 });
  await expect(resources).toHaveAttribute("aria-expanded", "false");
});

test.describe("mobile navigation", () => {
  test.use({ viewport: { width: 375, height: 360 }, hasTouch: true, isMobile: true });

  test("dismisses on touch, scrolls to the last destination, and resets on rotation", async ({ page }) => {
    await page.goto("/");
    const open = page.getByRole("button", { name: "Open navigation menu" });
    const nav = page.getByRole("navigation", { name: "Mobile navigation" });
    await open.tap();
    await page.locator("#app-header img").tap();
    await expect(nav).toBeHidden();

    await open.tap();
    await nav.getByRole("button", { name: "Resources" }).tap();
    await expect.poll(() => nav.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
    await nav.getByRole("link", { name: "Data Deletion" }).tap();
    await expect(page).toHaveURL(/\/data-deletion$/);
    await expect(nav).toBeHidden();

    await open.tap();
    await nav.getByRole("button", { name: "Resources" }).tap();
    const current = nav.getByRole("link", { name: "Data Deletion" });
    await expect(current).toHaveAttribute("aria-current", "page");
    await current.tap();
    await expect(nav).toBeHidden();

    await open.tap();
    await page.setViewportSize({ width: 600, height: 375 });
    await expect(nav).toBeHidden();
    await open.tap();
    await page.keyboard.press("Escape");
    await expect(open).toBeFocused();
  });

  test("stays open when only the height changes (address bar collapse or on-screen keyboard)", async ({ page }) => {
    await page.goto("/");
    const open = page.getByRole("button", { name: "Open navigation menu" });
    const nav = page.getByRole("navigation", { name: "Mobile navigation" });
    await open.tap();
    await expect(nav).toBeVisible();
    await page.setViewportSize({ width: 375, height: 420 });
    await page.setViewportSize({ width: 375, height: 300 });
    await expect(nav).toBeVisible();
    await page.setViewportSize({ width: 360, height: 300 });
    await expect(nav).toBeHidden();
  });
});

test("the glossary opens as a modal and Escape returns focus to its launcher", async ({ page }) => {
  await page.goto("/");
  const launcher = page.getByRole("button", { name: "CYFSA Glossary", exact: true });
  await launcher.click();
  const dialog = page.getByRole("dialog", { name: "CYFSA Legal Glossary" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Close glossary", exact: true }).first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(launcher).toBeFocused();
});
