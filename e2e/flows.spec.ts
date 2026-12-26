import { expect, test, type Locator, type Page } from "@playwright/test";
import { fillSafely, signIn } from "./helpers";

/** Mantine textareas need the textarea value setter (see `fillSafely`). */
async function fillTextarea(locator: Locator, value: string): Promise<void> {
  await locator.focus();
  await locator.evaluate((element, next) => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(element, next);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
}

async function chooseOption(page: Page, select: Locator, option: string): Promise<void> {
  await select.click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

async function noHorizontalOverflow(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
}

test("Admin builds, tests, toggles, finds and deletes a flow; screens fit desktop and phone in dark and light", async ({ page }, testInfo) => {
  test.slow();
  let scheme: "dark" | "light" = "dark";
  await page.route("**/api/v1/users/*/ui-preferences", route => route.fulfill({ json: { preferences: { colorScheme: scheme, tokenOverrides: {} } } }));
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);

  // Control → Flows (directly after Jobs in the navigation).
  await page.goto("/#/admin/jobs");
  await page.getByTestId("control-nav-flows").click();
  await expect(page).toHaveURL(/#\/admin\/flows$/);
  await expect(page.getByRole("heading", { name: "Flows", exact: true })).toBeVisible();
  const nav = await page.locator("[data-testid^='control-nav-']").evaluateAll(items => items.map(item => item.getAttribute("data-testid")));
  expect(nav.indexOf("control-nav-flows")).toBe(nav.indexOf("control-nav-jobs") + 1);
  await expect(page.getByTestId("flow-policy-strip")).toContainText("HTTP allowlist: 1 host");
  await expect(page.getByTestId("flow-policy-strip")).toContainText("Scripts: off");

  // Create from a starter template in the guided empty state.
  await expect(page.getByTestId("flows-empty")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("flows-empty-dark-1280.png"), fullPage: true, animations: "disabled" });
  await page.getByRole("button", { name: "Start from template: 4K import alert" }).click();
  const editor = page.getByTestId("flow-editor");
  await expect(editor).toBeVisible();
  await expect(page.getByTestId("flow-block-step1")).toContainText("event.payload.quality");

  // Both outcomes and the inspector fit beside one another on a laptop.
  const thenPath = page.getByTestId("flow-branch-step1-then");
  const otherwisePath = page.getByTestId("flow-branch-step1-otherwise");
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  const left = (await thenPath.boundingBox())!;
  const right = (await otherwisePath.boundingBox())!;
  expect(left.y).toBe(right.y);
  expect(left.x + left.width).toBeLessThanOrEqual(right.x);
  expect(right.x + right.width).toBeLessThanOrEqual((await inspector.boundingBox())!.x);
  await expect(page.getByTestId("flow-block-step4")).toBeInViewport();

  // Reorder with the handle, then move the same action across the fork and back.
  const refresh = page.getByTestId("flow-block-step3");
  const grip = refresh.getByRole("button", { name: "Move Refresh metadata", exact: true });
  const firstNote = page.getByTestId("flow-block-step2");
  const thenCards = thenPath.locator("[data-step]");
  const otherwiseCards = otherwisePath.locator("[data-step]");
  await expect(page.getByTestId("flow-block-trigger").locator(".flow-grip")).toHaveCount(0);
  await grip.dragTo(firstNote, { targetPosition: { x: 64, y: 8 } });
  await expect(thenCards.first()).toHaveAttribute("data-step", "step3");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await grip.dragTo(otherwisePath.getByRole("button", { name: "Add block to Otherwise branch" }));
  await expect(otherwiseCards.last()).toHaveAttribute("data-step", "step3");
  await expect(thenCards).toHaveCount(1);

  // The keyboard menu also reaches other lists.
  await grip.focus();
  await grip.press("Enter");
  await page.getByRole("menuitem", { name: "Before Add activity note (step2)" }).click();
  await expect(thenCards.first()).toHaveAttribute("data-step", "step3");

  // Move a card out of a branch, then move the whole condition past it.
  await refresh.locator(".flow-block__title").dragTo(page.getByTestId("flow-block-step1"), { targetPosition: { x: 80, y: 8 } });
  const mainCards = page.locator(".flow-stack--main > [data-step]");
  await expect(mainCards.first()).toHaveAttribute("data-step", "step3");
  const conditionGrip = page.getByRole("button", { name: "Move Condition", exact: true });
  await conditionGrip.dragTo(firstNote);
  await expect(mainCards.last()).toHaveAttribute("data-step", "step1");
  await conditionGrip.dragTo(refresh);
  await expect(mainCards.first()).toHaveAttribute("data-step", "step1");
  await expect(thenCards).toHaveCount(1);
  await expect(otherwiseCards).toHaveCount(1);
  await grip.dragTo(firstNote, { targetPosition: { x: 64, y: 8 } });
  await expect(thenCards.first()).toHaveAttribute("data-step", "step3");

  // Escape cancels a drag and clears its marker.
  await grip.hover();
  await page.mouse.down();
  await firstNote.hover();
  await expect(thenPath.locator("[data-drop]")).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath("flows-drag.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(page.locator("[data-drop], .flow-drag-preview")).toHaveCount(0);
  await expect(thenCards.first()).toHaveAttribute("data-step", "step3");

  // Edit a block in the inspector and insert a variable.
  await page.getByRole("button", { name: "Edit Add activity note" }).first().click();
  const message = page.getByLabel("Message", { exact: true });
  await fillTextarea(message, "UHD ready: ");
  await message.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(element.value.length, element.value.length));
  await page.getByRole("button", { name: "Insert event.payload.libraryName" }).click();
  await expect(message).toHaveValue("UHD ready: {{event.payload.libraryName}}");
  await expect(page.getByTestId("flow-block-step2")).toContainText("UHD ready:");
  await expect(page.getByTestId("flow-safety-policy")).toContainText("never run the action");
  await page.screenshot({ path: testInfo.outputPath("flows-editor-settings-dark-1280.png"), fullPage: true, animations: "disabled" });

  // Save.
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Saved", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Back to flows" }).click();
  await page.getByRole("button", { name: "Edit 4K import alert" }).click();
  await expect(thenCards.first()).toHaveAttribute("data-step", "step3");

  // Dry run with the 2160p sample: the Then branch runs.
  await page.getByRole("button", { name: "Test run", exact: true }).first().click();
  const trace = page.getByTestId("flow-run-trace");
  await expect(trace).toBeVisible();
  await expect(page.getByTestId("flow-correlation-id")).toHaveText(/^[0-9a-f-]{36}$/);
  const firstCorrelation = await page.getByTestId("flow-correlation-id").textContent();
  await expect(page.getByTestId("flow-branch-step1-then")).toHaveAttribute("data-taken", "true");
  await expect(page.getByTestId("flow-branch-step1-otherwise")).toHaveAttribute("data-taken", "false");
  await expect(page.getByTestId("flow-trace-step2")).toContainText("Dry run ok");
  await expect(page.getByTestId("flow-trace-step4")).toHaveText("Skipped");
  await expect(trace).toContainText("Loop protection active");

  // Desktop screenshots of the editor and its trace, dark then light.
  const shots: string[] = [];
  const shot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`);
    await page.screenshot({ path, fullPage: true, animations: "disabled" });
    shots.push(path);
  };
  await shot("flows-editor-trace-dark-1280");

  // 1080p sample: the Otherwise branch runs.
  await chooseOption(page, page.getByRole("textbox", { name: "Test sample" }), "1080p import");
  await page.getByRole("button", { name: "Test run", exact: true }).first().click();
  await expect(page.getByTestId("flow-branch-step1-otherwise")).toHaveAttribute("data-taken", "true");
  await expect(page.getByTestId("flow-correlation-id")).not.toHaveText(firstCorrelation ?? "");
  await expect(page.getByTestId("flow-trace-step2")).toHaveText("Skipped");
  await expect(page.getByTestId("flow-trace-step4")).toContainText("Dry run ok");

  // History lists both test runs.
  await page.getByRole("tab", { name: "History" }).click();
  await expect(page.getByTestId("flow-run-history")).toContainText("2 runs");

  // Phone layout of the editor: one column, no sideways scroll.
  await page.setViewportSize({ width: 390, height: 844 });
  await noHorizontalOverflow(page);
  await shot("flows-editor-dark-390");
  const upper = (await thenPath.boundingBox())!;
  expect(upper.y + upper.height).toBeLessThanOrEqual((await otherwisePath.boundingBox())!.y);
  const editNote = page.getByRole("button", { name: "Edit Add activity note" }).first();
  await editNote.click();
  const backToDiagram = inspector.getByRole("button", { name: "Back to diagram" });
  await expect(backToDiagram).toBeInViewport();
  await expect(message).toBeInViewport();
  await backToDiagram.click();
  await expect(editNote).toBeFocused();
  await expect(editNote).toBeInViewport();
  await page.setViewportSize({ width: 1280, height: 800 });

  // Back to the list, toggle, search and filter.
  await page.getByRole("button", { name: "Back to flows" }).click();
  const row = page.getByRole("row").filter({ hasText: "4K import alert" });
  await expect(row).toBeVisible();
  await expect(row).toContainText("Paused");
  const options = page.getByRole("button", { name: "View options" });
  const layout = page.getByRole("button", { name: "List layout" });
  await expect(layout).toBeHidden();
  await options.click();
  await expect(layout).toBeVisible();
  await options.click();
  await expect(layout).toBeHidden();
  await row.getByRole("button", { name: "Enable 4K import alert" }).click();
  await expect(row).toContainText("Enabled");
  await fillSafely(page.getByLabel("Filter Flows"), "4K");
  await expect(row).toBeVisible();
  await page.getByLabel("Status filter").getByText("Paused", { exact: true }).click();
  await expect(page.getByText("No matching flows for 4K")).toBeVisible();
  await page.getByLabel("Status filter").getByText("Enabled", { exact: true }).click();
  await expect(row).toBeVisible();
  await page.getByLabel("Status filter").getByText("All", { exact: true }).click();
  await fillSafely(page.getByLabel("Filter Flows"), "");
  await expect(row).toBeVisible();

  // Screens in both themes at both widths.
  for (const theme of ["dark", "light"] as const) {
    scheme = theme;
    await page.reload();
    await expect(row).toBeVisible();
    for (const [width, height] of [[1280, 800], [390, 844]] as const) {
      // Reload at each width: phones start in the List layout.
      await page.setViewportSize({ width, height });
      await page.reload();
      await expect(page.getByText("4K import alert").first()).toBeVisible();
      await noHorizontalOverflow(page);
      await shot(`flows-list-${theme}-${width}`);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.reload();
    await row.getByRole("button", { name: "Test run 4K import alert" }).click();
    await expect(page.getByTestId("flow-run-trace")).toBeVisible();
    for (const [width, height] of [[1280, 800], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      await noHorizontalOverflow(page);
      await shot(`flows-editor-${theme}-${width}`);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("button", { name: "Back to flows" }).click();
  }

  // Delete with a focused confirmation.
  await row.getByRole("button", { name: "Delete 4K import alert" }).click();
  await page.getByRole("dialog", { name: "Delete 4K import alert?" }).getByRole("button", { name: "Delete flow", exact: true }).click();
  await expect(page.getByRole("row").filter({ hasText: "4K import alert" })).toHaveCount(0);
  testInfo.annotations.push({ type: "screenshots", description: shots.join("\n") });
});
