import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("Activity asks once per account, even when the first click keeps the download", async ({ page, request }) => {
  const admin = await request.post("/api/v1/auth/login", { data: { username: "admin", password: "password-admin-1" } });
  expect(admin.ok()).toBe(true);
  const { csrfToken } = await admin.json();
  const credentials = { username: `cancel-${randomUUID()}`, password: "password-quick-cancel-1" };
  const created = await request.post("/api/v1/users", {
    headers: { "x-csrf-token": csrfToken }, data: { ...credentials, role: "admin" },
  });
  expect(created.ok()).toBe(true);

  // The account and its preferences use the fixture server. Downloads never leave this test.
  let jobs = ["one", "two"].map(jobId => ({ jobId, title: `Example ${jobId}`, progressPercent: 25, sizeBytes: 400, receivedBytes: 100, etaAt: null }));
  const actions: unknown[] = [];
  await page.route("**/api/v1/queue/active", route => route.fulfill({ json: { jobs, total: jobs.length } }));
  await page.route("**/api/v1/queue/*/actions", route => {
    const id = route.request().url().split("/").at(-2);
    actions.push({ id, ...route.request().postDataJSON() });
    jobs = jobs.filter(job => job.jobId !== id);
    return route.fulfill({ json: { removed: true, dataFilesDeleted: false } });
  });
  const signIn = async () => {
    expect((await page.request.post("/api/v1/auth/login", { data: credentials })).ok()).toBe(true);
    await page.goto("/#/admin");
    await page.getByTestId("activity-indicator").click();
  };
  await signIn();
  const saved = page.waitForResponse(r => r.url().endsWith("/ui-preferences") && r.request().method() === "PUT"
    && !!r.request().postDataJSON()?.preferences?.activity?.quickCancelPromptedAt);
  await page.getByTestId("quick-cancel-one").click();
  const dialog = page.getByRole("dialog", { name: "Cancel this download?", exact: true });
  await expect(dialog).toContainText("Example one");
  await dialog.getByRole("button", { name: "Keep downloading", exact: true }).click();
  expect((await saved).ok()).toBe(true);
  expect(actions).toEqual([]);

  await page.goto("about:blank");
  await page.context().clearCookies();
  await page.setViewportSize({ width: 360, height: 740 });
  await signIn();
  await page.getByTestId("quick-cancel-two").click();
  await expect(page.getByTestId("quick-cancel-two")).toHaveCount(0);
  await expect(page.getByTestId("quick-cancel-one")).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect(actions).toEqual([{ id: "two", action: "remove", expectedState: "downloading", deleteDataFiles: false }]);
});
