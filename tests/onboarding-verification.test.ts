import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDatabase } from "@tantalar/db";
import { AuthService } from "../apps/server/src/auth.js";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";
import { buildServer } from "../apps/server/src/http.js";
import { OnboardingService } from "../apps/server/src/onboarding.js";

const dir = mkdtempSync(join(tmpdir(), "tantalar-setup-checks-"));
const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
let app: Awaited<ReturnType<typeof buildServer>>;
let headers: Record<string, string>;
let metadata: { mode: string; state: string } = { mode: "fixture", state: "ready" };
let searches = 0;
let downloadsCreated = 0;
let usenetTests = 0;
let newsServerReady = true;
let torrentRoot = dir;
let libraryAccess: { read: boolean; write: boolean; writeBlockedBy?: string } = { read: true, write: true };
const validateQueries: Record<string, string>[] = [];

const setDraft = (draft: object) => db.updateTable("onboarding_state").set({ steps: JSON.stringify(draft) }).where("id", "=", "global").execute();
const step = async (id: string, action: "complete" | "skip" = "complete") =>
  app.inject({ method: "POST", url: `/api/v1/onboarding/steps/${id}`, headers, payload: { action } });
const check = async (id: string) => {
  const result = await step(id);
  expect(result.statusCode).toBe(200);
  return result.json();
};

beforeAll(async () => {
  await migrate(db);
  const auth = new AuthService(db);
  await auth.createInitialAdmin("admin", "password-admin-1");
  app = await buildServer({ db, auth, bus: new EventBus(db), container: new ServiceContainer(), supervisor: { list: () => [] } as unknown as Supervisor, ready: () => true });
  app.get("/api/v1/libraries/validate", async (request) => {
    validateQueries.push(request.query as Record<string, string>);
    return { results: [{ library: { id: "library", name: "Films", enabled: true }, ok: true, issues: [], access: libraryAccess }] };
  });
  app.get("/api/v1/acquisition/usenet", async () => ({ ready: true, downloadRoots: [dir], servers: [{ id: "server", name: "Primary" }] }));
  app.post("/api/v1/acquisition/usenet/test", async () => { usenetTests++; return { ok: newsServerReady }; });
  app.get("/api/v1/acquisition/torrent", async () => ({ ready: true, downloadRootsConfigured: 1, downloadRoots: [torrentRoot], engine: "native", activeJobs: 0 }));
  app.get("/api/v1/indexers", async () => ({ indexers: [
    { id: "indexer", name: "News", enabled: true, protocol: "newznab" },
    { id: "tracker", name: "Tracker", enabled: true, protocol: "torznab" },
  ] }));
  app.post("/api/v1/indexers/indexer/test", async () => ({ ok: true }));
  app.post("/api/v1/indexers/tracker/test", async () => ({ ok: true }));
  app.get("/api/v1/acquisition/metadata", async () => metadata);
  app.get("/api/v1/acquisition/search", async () => { searches++; return { candidates: [] }; });
  app.post("/api/v1/queue", async () => { downloadsCreated++; return {}; });
  const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "admin", password: "password-admin-1" } });
  headers = { cookie: login.cookies.map(cookie => `${cookie.name}=${cookie.value}`).join("; "), "x-csrf-token": login.json().csrfToken };
});
afterAll(async () => { await app.close(); await db.destroy(); rmSync(dir, { recursive: true, force: true }); });

it("refuses a later step's check before the earlier steps are decided, without contacting a server", async () => {
  await app.inject({ method: "PUT", url: "/api/v1/onboarding/preferences", headers, payload: { acquisitionMode: "usenet" } });
  const result = await step("acquisition");
  expect(result.statusCode).toBe(409);
  expect(result.json().error).toBe("Finish or skip Account first.");
  expect(usenetTests).toBe(0);
});

it("checks paths and downloads for real, records metadata as configuration only, and never searches or downloads", async () => {
  await check("administrator");
  // Appearance needs no check. The theme is already saved to the account, so Continue records the decision only.
  expect((await check("appearance")).steps.appearance).toEqual({ status: "configured" });
  await check("experience");
  expect((await check("libraries")).steps.libraries).toMatchObject({ status: "done", detail: "1 library folder is reachable." });
  expect((await check("acquisition")).steps.acquisition).toMatchObject({ status: "done", detail: expect.stringContaining("No download was started") });
  expect(usenetTests).toBe(1);
  expect((await check("metadata")).steps.metadata).toMatchObject({ status: "configured", detail: "Test metadata is in use on this server." });
  await app.inject({ method: "PUT", url: "/api/v1/onboarding/preferences", headers, payload: { currentStep: "metadata" } });
  metadata = { mode: "direct", state: "unavailable" };
  const rejected = await check("metadata");
  expect(rejected).toMatchObject({ currentStep: "metadata", steps: { metadata: { status: "failed" } } });
  metadata = { mode: "hosted", state: "ready" };
  const hosted = await check("metadata");
  expect(hosted.steps.metadata).toEqual(expect.objectContaining({ status: "configured", detail: "Built-in metadata is selected." }));
  expect(hosted.steps.metadata.status).not.toBe("done");
  expect(hosted.currentStep).toBe("final-health");
  expect((await check("final-health")).complete).toBe(true);
  expect(searches).toBe(0);
  expect(downloadsCreated).toBe(0);
});

it("keeps the news server name out of the shared draft even after a skip", async () => {
  newsServerReady = false;
  try {
    expect((await check("acquisition")).steps.acquisition.status).toBe("failed");
    const skipped = await step("acquisition", "skip");
    expect(skipped.statusCode).toBe(200);
    const draft = await app.inject({ method: "GET", url: "/api/v1/onboarding", headers });
    expect(draft.json().steps.acquisition.detail).toContain("did not connect");
    expect(draft.body).not.toContain("Primary");
  } finally { newsServerReady = true; }
});

it("checks the configured torrent folders before accepting the engine", async () => {
  const changed = await app.inject({ method: "PUT", url: "/api/v1/onboarding/preferences", headers, payload: { acquisitionMode: "torrent", currentStep: "acquisition" } });
  expect(changed.json().steps.acquisition.status).toBe("pending");
  torrentRoot = join(dir, "missing");
  try {
    expect((await check("acquisition")).steps.acquisition).toMatchObject({ status: "failed", detail: expect.stringContaining("torrent download folder") });
  } finally { torrentRoot = dir; }
  expect((await check("acquisition")).steps.acquisition).toMatchObject({ status: "done", detail: expect.stringContaining("Torrent engine") });
});

it("allows a read-only library with a warning, and refuses downloads that have no writable library", async () => {
  libraryAccess = { read: true, write: false, writeBlockedBy: "read_only_mount" };
  try {
    await app.inject({ method: "PUT", url: "/api/v1/onboarding/preferences", headers, payload: { currentStep: "libraries" } });
    expect((await check("libraries")).steps.libraries).toMatchObject({
      status: "done",
      detail: "1 library folder is reachable. It is read-only: playback works, but downloads cannot be imported there.",
    });
    expect((await check("acquisition")).steps.acquisition).toMatchObject({ status: "failed", detail: expect.stringContaining("Every library folder is read-only") });
  } finally { libraryAccess = { read: true, write: true }; }
  expect((await check("acquisition")).steps.acquisition.status).toBe("done");
  // Setup checks the library root folders only. It never asks for a check of each media file.
  expect(validateQueries.length).toBeGreaterThan(0);
  expect(validateQueries.every(query => query.scope === "root")).toBe(true);
});

it("names the exact steps that block finishing", async () => {
  await app.inject({ method: "PUT", url: "/api/v1/onboarding/preferences", headers, payload: { acquisitionMode: "usenet" } });
  const result = await step("final-health");
  expect(result.statusCode).toBe(409);
  expect(result.json().error).toBe("Finish or skip these steps first: Downloads.");
});

it("does not save a check against choices changed in another tab", async () => {
  const service = new OnboardingService(db);
  const snapshot = await service.getState();
  await service.preferences({ acquisitionMode: "torrent" });
  await expect(service.setStep("acquisition", "complete", { status: "done" }, snapshot)).rejects.toMatchObject({ statusCode: 409 });
});

it("lets a draft stuck on pending First title and Playback finish, and keeps their saved evidence", async () => {
  const pending = { status: "pending" };
  await setDraft({ version: 2, currentStep: "final-health", mediaEnabled: true, acquisitionMode: "none", titleFileId: "file", metadataQuery: "Alien", complete: false,
    steps: { administrator: { status: "done" }, experience: { status: "done" }, libraries: { status: "skipped" }, acquisition: { status: "skipped" },
      metadata: { status: "done", detail: "A real metadata title search succeeded." }, "first-title": pending, playback: { status: "done", detail: "The browser reported playback progress for the selected title." }, "final-health": pending } });
  const state = (await app.inject({ method: "GET", url: "/api/v1/onboarding", headers })).json();
  expect(state.currentStep).toBe("final-health");
  const finished = await check("final-health");
  expect(finished).toMatchObject({ complete: true, metadataQuery: "Alien", titleFileId: "file",
    steps: { metadata: { status: "done" }, playback: { status: "done", detail: expect.stringContaining("playback progress") } } });
});

it("keeps the place of drafts saved before the Appearance step existed", async () => {
  const pending = { status: "pending" };
  const older = (administrator: object, currentStep: string) => setDraft({ version: 2, currentStep, mediaEnabled: false, acquisitionMode: "none",
    titleFileId: null, metadataQuery: "", complete: false,
    steps: { administrator, experience: pending, libraries: pending, acquisition: pending, metadata: pending, "first-title": pending, playback: pending, "final-health": pending } });
  await older({ status: "done" }, "experience");
  expect(await new OnboardingService(db).getState()).toMatchObject({ currentStep: "experience", steps: { appearance: { status: "skipped" } } });
  await older(pending, "administrator");
  expect(await new OnboardingService(db).getState()).toMatchObject({ currentStep: "administrator", steps: { appearance: { status: "pending" } } });
  // A newer draft keeps its own Appearance decision.
  await setDraft({ version: 2, currentStep: "appearance", mediaEnabled: false, acquisitionMode: "none", titleFileId: null, metadataQuery: "", complete: false,
    steps: { administrator: { status: "done" }, appearance: pending, experience: pending, libraries: pending, acquisition: pending, metadata: pending,
      "first-title": pending, playback: pending, "final-health": pending } });
  expect(await new OnboardingService(db).getState()).toMatchObject({ currentStep: "appearance", steps: { appearance: { status: "pending" } } });
  const skip = await app.inject({ method: "POST", url: "/api/v1/onboarding/steps/appearance", headers, payload: { action: "skip" } });
  expect(skip.json()).toMatchObject({ currentStep: "experience", steps: { appearance: { status: "skipped" } } });
});

it("moves a draft saved ahead of its first open step back to that step", async () => {
  const pending = { status: "pending" };
  await setDraft({ version: 2, currentStep: "playback", mediaEnabled: false, acquisitionMode: "none", titleFileId: null, metadataQuery: "", complete: false,
    steps: { administrator: { status: "done" }, experience: { status: "done" }, libraries: pending, acquisition: pending, metadata: pending, "first-title": pending, playback: pending, "final-health": pending } });
  expect((await new OnboardingService(db).getState()).currentStep).toBe("libraries");
  await setDraft({ version: 2, currentStep: "final-health", mediaEnabled: false, acquisitionMode: "none", titleFileId: null, metadataQuery: "", complete: false,
    steps: { administrator: { status: "done" }, experience: { status: "done" }, libraries: { status: "skipped" }, acquisition: { status: "failed", detail: "Add a news server." }, metadata: pending, "first-title": pending, playback: pending, "final-health": pending } });
  expect((await new OnboardingService(db).getState()).currentStep).toBe("acquisition");
  const jump = await app.inject({ method: "PUT", url: "/api/v1/onboarding/preferences", headers, payload: { currentStep: "final-health" } });
  expect(jump.statusCode).toBe(409);
  expect(jump.json().error).toBe("Finish or skip Downloads first.");
  const back = await app.inject({ method: "PUT", url: "/api/v1/onboarding/preferences", headers, payload: { currentStep: "experience" } });
  expect(back.json().currentStep).toBe("experience");
});
