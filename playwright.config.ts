import { defineConfig } from "@playwright/test";
const webPort = process.env.TANTALAR_WEB_PORT ?? "5173";

export default defineConfig({
  testDir: "./e2e",
  globalSetup: "./e2e/global-setup.ts",
  timeout: 60_000,
  use: {
    baseURL: process.env.TANTALAR_WEB_URL ?? `http://127.0.0.1:${webPort}`,
    launchOptions: {
      ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    },
    trace: "retain-on-failure",
  },
  webServer: process.env.TANTALAR_WEB_URL
    ? undefined
    : {
        // Serve the built app. The dev server sends each module as its own request on every page load.
        command: `pnpm --filter @tantalar/web build && pnpm --filter @tantalar/web exec vite preview --host 127.0.0.1 --port ${webPort} --strictPort`,
        env: { TANTALAR_API: `http://127.0.0.1:${process.env.TANTALAR_API_PORT ?? 3199}` },
        url: `http://127.0.0.1:${webPort}`,
        reuseExistingServer: true,
        // Includes the web build.
        timeout: 240_000,
      },
});
