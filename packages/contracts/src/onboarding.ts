/** Every step id a saved setup draft can hold. Older drafts may hold evidence for the diagnostic steps. */
export const ONBOARDING_STEPS = [
  "administrator", "appearance", "experience", "libraries", "acquisition", "metadata", "first-title", "playback", "final-health",
] as const;
export type OnboardingStepId = typeof ONBOARDING_STEPS[number];
/** The guided setup, in order. First title and playback are diagnostics in Control, not setup steps. */
export const SETUP_FLOW = ["administrator", "appearance", "experience", "libraries", "acquisition", "metadata", "final-health"] as const;
export type SetupFlowStepId = typeof SETUP_FLOW[number];
/** Steps that cannot be skipped. Every other flow step is optional. */
export const REQUIRED_SETUP_STEPS: readonly SetupFlowStepId[] = ["administrator", "experience", "final-health"];
export type OnboardingStepStatus = "pending" | "configured" | "done" | "skipped" | "failed";
export interface OnboardingStepState {
  status: OnboardingStepStatus;
  detail?: string;
  checkedAt?: string;
}
export interface OnboardingState {
  version: 2;
  steps: Record<OnboardingStepId, OnboardingStepState>;
  currentStep: SetupFlowStepId;
  mediaEnabled: boolean;
  acquisitionMode: "none" | "usenet" | "torrent";
  /** Read-only fields from older drafts. They stay so that saved evidence is not lost. */
  titleFileId: string | null;
  metadataQuery: string;
  releaseTarget?: { kind: "movie" | "series"; id: string; episodeKey?: string } | null;
  downloadJobId?: string | null;
  complete: boolean;
}
/** Only these non-secret choices may be saved in a setup draft. */
export type OnboardingPreferences = Partial<Pick<OnboardingState, "currentStep" | "mediaEnabled" | "acquisitionMode">>;

/** A step is settled when the user made a decision about it: checked, saved or skipped. */
export const isSettledStep = (step: OnboardingStepState): boolean =>
  step.status === "done" || step.status === "configured" || step.status === "skipped";

/** Flow steps that stop the review, in order. */
export function setupBlockers(state: Pick<OnboardingState, "steps">): SetupFlowStepId[] {
  return SETUP_FLOW.filter(id => id !== "final-health" && !isSettledStep(state.steps[id]));
}

/** The furthest step the user may open. A finished setup may open every step. */
export function setupFrontier(state: Pick<OnboardingState, "steps" | "complete">): SetupFlowStepId {
  if (state.complete) return "final-health";
  return setupBlockers(state)[0] ?? "final-health";
}

export function canOpenSetupStep(state: Pick<OnboardingState, "steps" | "complete">, id: SetupFlowStepId): boolean {
  return SETUP_FLOW.indexOf(id) <= SETUP_FLOW.indexOf(setupFrontier(state));
}

/** Plain step names shared by the setup page and the server messages. */
export const SETUP_STEP_NAMES: Record<SetupFlowStepId, string> = {
  administrator: "Account", appearance: "Appearance", experience: "How you watch", libraries: "Libraries",
  acquisition: "Downloads", metadata: "Metadata", "final-health": "Review",
};
