import type { Kysely } from "kysely";
import type { Db } from "@tantalar/db";
import {
  ONBOARDING_STEPS, SETUP_FLOW, REQUIRED_SETUP_STEPS, SETUP_STEP_NAMES, canOpenSetupStep, isSettledStep, setupBlockers, setupFrontier,
  type OnboardingState, type OnboardingPreferences, type OnboardingStepState, type SetupFlowStepId,
} from "@tantalar/contracts";
export { ONBOARDING_STEPS, SETUP_FLOW } from "@tantalar/contracts";

const ROW_ID = "global";
const initialState = (): OnboardingState => ({
  version: 2,
  steps: Object.fromEntries(ONBOARDING_STEPS.map(id => [id, { status: "pending" }])) as OnboardingState["steps"],
  currentStep: "administrator", mediaEnabled: false, acquisitionMode: "none", titleFileId: null,
  metadataQuery: "", complete: false,
});
const isFlowStep = (id: unknown): id is SetupFlowStepId => (SETUP_FLOW as readonly unknown[]).includes(id);

/** A saved step can never be ahead of the first undecided step. This repairs drafts saved by older setup pages. */
function normalize(state: OnboardingState): OnboardingState {
  if (!canOpenSetupStep(state, state.currentStep)) state.currentStep = setupFrontier(state);
  return state;
}

/** Appearance came after the first guided setup. A saved draft that is past Account does not go back for it. */
function keepPlace(state: OnboardingState): void {
  if (isSettledStep(state.steps.administrator)) state.steps.appearance = { status: "skipped" };
}

function parseState(raw: string | null): OnboardingState {
  const state = initialState();
  if (!raw) return state;
  try {
    const saved = JSON.parse(raw);
    if (!saved || typeof saved !== "object") return state;
    if (saved.version === 2) {
      for (const id of ONBOARDING_STEPS) {
        const step = saved.steps?.[id];
        if (step && ["pending", "configured", "done", "skipped", "failed"].includes(step.status)) {
          state.steps[id] = { status: step.status,
            ...(typeof step.detail === "string" ? { detail: step.detail } : {}),
            ...(typeof step.checkedAt === "string" ? { checkedAt: step.checkedAt } : {}),
          };
        }
      }
      if (!saved.steps?.appearance) keepPlace(state);
      state.mediaEnabled = saved.mediaEnabled === true;
      if (["none", "usenet", "torrent"].includes(saved.acquisitionMode)) state.acquisitionMode = saved.acquisitionMode;
      // Drafts saved on First title or Playback resume at the first undecided step.
      state.currentStep = isFlowStep(saved.currentStep) ? saved.currentStep : "final-health";
      if (typeof saved.titleFileId === "string") state.titleFileId = saved.titleFileId;
      if (typeof saved.metadataQuery === "string") state.metadataQuery = saved.metadataQuery;
      if (saved.releaseTarget && ["movie", "series"].includes(saved.releaseTarget.kind) && typeof saved.releaseTarget.id === "string") {
        state.releaseTarget = { kind: saved.releaseTarget.kind, id: saved.releaseTarget.id,
          ...(typeof saved.releaseTarget.episodeKey === "string" ? { episodeKey: saved.releaseTarget.episodeKey } : {}) };
      }
      if (typeof saved.downloadJobId === "string") state.downloadJobId = saved.downloadJobId;
      state.complete = saved.complete === true;
      return normalize(state);
    }
    // Legacy completion is preserved. A recorded completion was not proof of playback.
    const legacyIds = ["administrator", "storage", "libraries", "download-engines", "indexers", "metadata", "vpn-policy", "final-health"];
    const complete = legacyIds.every(id => ["done", "skipped"].includes(saved[id]?.status));
    state.mediaEnabled = complete || saved.libraries?.status === "done";
    for (const id of ONBOARDING_STEPS) {
      if (saved[id]?.status === "skipped") state.steps[id] = { status: "skipped" };
      else if (saved[id]?.status === "done") state.steps[id] = { status: "configured", detail: "Saved by the previous setup. Not checked." };
      if (complete && !saved[id]) state.steps[id] = { status: "skipped", detail: "Not checked by the previous setup." };
    }
    if (saved.administrator?.status === "done") state.steps.administrator = { status: "done" };
    if (complete) state.steps["final-health"] = { status: "done", detail: "Previous setup completed." };
    state.complete = complete;
    state.currentStep = complete ? "final-health" : "experience";
    keepPlace(state);
    return normalize(state);
  } catch { return state; }
}

export class OnboardingError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message); }
}

const names = (ids: readonly SetupFlowStepId[]) => ids.map(id => SETUP_STEP_NAMES[id]).join(", ");
const lockedStep = (state: OnboardingState) =>
  new OnboardingError(`Finish or skip ${SETUP_STEP_NAMES[setupFrontier(state)]} first.`, 409);

export class OnboardingService {
  constructor(readonly db: Kysely<Db>) {}

  async getState(): Promise<OnboardingState> {
    await this.db.insertInto("onboarding_state").values({ id: ROW_ID, steps: JSON.stringify(initialState()), updatedAt: new Date().toISOString() })
      .onConflict(oc => oc.column("id").doNothing()).execute();
    const row = await this.db.selectFrom("onboarding_state").select("steps").where("id", "=", ROW_ID).executeTakeFirstOrThrow();
    return parseState(row.steps);
  }

  /** Compare-and-swap prevents two tabs from silently replacing each other's progress. */
  async change(update: (state: OnboardingState) => void): Promise<OnboardingState> {
    await this.getState();
    for (let attempt = 0; attempt < 5; attempt++) {
      const row = await this.db.selectFrom("onboarding_state").select("steps").where("id", "=", ROW_ID).executeTakeFirstOrThrow();
      const state = parseState(row.steps);
      update(state);
      normalize(state);
      const result = await this.db.updateTable("onboarding_state").set({ steps: JSON.stringify(state), updatedAt: new Date().toISOString() })
        .where("id", "=", ROW_ID).where("steps", "=", row.steps).executeTakeFirst();
      if (Number(result.numUpdatedRows) === 1) return state;
    }
    throw new OnboardingError("Setup changed in another session. Reload and retry.", 409);
  }

  async preferences(input: OnboardingPreferences): Promise<OnboardingState> {
    return this.change(state => {
      if (input.mediaEnabled !== undefined) state.mediaEnabled = input.mediaEnabled;
      if (input.acquisitionMode !== undefined && input.acquisitionMode !== state.acquisitionMode) {
        state.acquisitionMode = input.acquisitionMode;
        state.steps.acquisition = { status: "pending" };
      }
      if (input.currentStep !== undefined) {
        if (!canOpenSetupStep(state, input.currentStep)) throw lockedStep(state);
        state.currentStep = input.currentStep;
      }
    });
  }

  async setStep(stepId: string, action: "complete" | "skip", check?: OnboardingStepState, checkedState?: OnboardingState): Promise<OnboardingState> {
    if (!isFlowStep(stepId)) throw new OnboardingError(`"${stepId}" is not a setup step. Open Setup.`, 404);
    const id = stepId;
    if (action === "skip" && REQUIRED_SETUP_STEPS.includes(id)) throw new OnboardingError("This step is required and cannot be skipped.", 400);
    return this.change(state => {
      if (checkedState && (["mediaEnabled", "acquisitionMode"] as const).some(key => state[key] !== checkedState[key])) {
        throw new OnboardingError("Setup choices changed during this check. Run it again.", 409);
      }
      if (!canOpenSetupStep(state, id)) throw lockedStep(state);
      if (id === "final-health" && action === "complete") {
        const blockers = setupBlockers(state);
        if (blockers.length) throw new OnboardingError(`Finish or skip these steps first: ${names(blockers)}.`, 409);
        if (check?.status !== "done") throw new OnboardingError("Run the server check before finishing setup.", 409);
        state.complete = true;
      }
      const previous = state.steps[id];
      if (action === "skip") {
        state.steps[id] = { status: "skipped", ...(previous.status === "failed" && previous.detail ? { detail: previous.detail } : {}) };
      } else if (id === "administrator" || id === "experience") {
        state.steps[id] = { status: "done" };
      } else if (id === "appearance") {
        // The theme is saved to the account as soon as it is chosen. This only records the decision.
        state.steps[id] = { status: "configured" };
      } else {
        if (!check) throw new OnboardingError("Run this step's check before continuing.", 409);
        state.steps[id] = { ...check, checkedAt: new Date().toISOString() };
      }
      if (isSettledStep(state.steps[id])) {
        const next = SETUP_FLOW[SETUP_FLOW.indexOf(id) + 1] ?? "final-health";
        state.currentStep = state.complete ? next : setupFrontier(state);
      }
    });
  }
}
