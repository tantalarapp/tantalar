/**
 * Demo server for Matching > File issues > Review all fixes, with the invented library of file-review-library.ts.
 *
 *   pnpm build && pnpm --filter @tantalar/web build
 *   node tests/fixtures/file-review-demo.mjs [port]
 *
 * It uses a new temporary folder and removes it when it stops. Sign in as admin with the password demo-password.
 */
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boot } from "../../apps/server/dist/kernel.js";
import { OnboardingService, SETUP_FLOW } from "../../apps/server/dist/onboarding.js";
import { LibraryRepository, MediaCatalogRepository } from "../../packages/db/dist/index.js";
import { createReviewLibrary } from "./file-review-library.ts";

const root = await realpath(await mkdtemp(join(tmpdir(), "tantalar-file-review-")));
const start = () => boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false },
  database: { dialect: "sqlite", sqlite: { path: join(root, "catalog.db") } } } });
let kernel = await start();
const stop = async () => { await kernel.shutdown(); await rm(root, { recursive: true, force: true }); process.exit(0); };
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
const onboarding = new OnboardingService(kernel.db);
for (const step of SETUP_FLOW) await onboarding.setStep(step, "complete", { status: "done", detail: "Demo library." });
await kernel.auth.createUser("admin", "demo-password", "admin");
await createReviewLibrary(kernel, new LibraryRepository(kernel.db), new MediaCatalogRepository(kernel.db), join(root, "movies"));
// The second start registers the jobs of the new library.
await kernel.shutdown();
kernel = await start();
console.log(`Ready: ${await kernel.listen("127.0.0.1", Number(process.argv[2] ?? 8799))}`);
