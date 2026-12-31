import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { InstallKind, UpdateProgress, UpdateStage, UpdateStatus } from "@tantalar/contracts";
import { api } from "../api";
import { show } from "../notifications";

export const UPDATES_HREF = "#/admin/system/updates";
export const BACKUPS_HREF = "#/admin/system/backups";
export const UPDATES_KEY = ["system-updates"];

const POLL_MS = 2_000;
const LATE_MS = 5 * 60_000;
const COMPLETED_STORAGE_KEY = "tantalar:update-completed";

/** Tracks how many UpdatesPage instances currently own active update polling. */
let primaryWatchers = 0;

/** One cached status for the header, the Overview, Activity and the page. The server checks one time a day. */
export function useUpdates(enabled = true) {
  return useQuery({
    queryKey: UPDATES_KEY,
    queryFn: ({ signal }) => api.updates({ signal }),
    enabled,
    retry: false,
    staleTime: 10 * 60_000,
    refetchInterval: 60 * 60_000,
  });
}

export interface CompletedUpdateNotice {
  readonly from: string;
  readonly version: string;
  readonly label: string;
  readonly finishedAt: string;
}

export function saveCompletedUpdate(notice: CompletedUpdateNotice): void {
  try {
    window.sessionStorage.setItem(COMPLETED_STORAGE_KEY, JSON.stringify(notice));
  } catch {
    // Private browsing or sandboxed storage may reject writes.
  }
}

export function consumeCompletedUpdate(): CompletedUpdateNotice | null {
  try {
    const raw = window.sessionStorage.getItem(COMPLETED_STORAGE_KEY);
    if (!raw) return null;
    window.sessionStorage.removeItem(COMPLETED_STORAGE_KEY);
    const parsed = JSON.parse(raw) as Partial<CompletedUpdateNotice>;
    if (typeof parsed.version === "string" && typeof parsed.label === "string" && typeof parsed.from === "string" && typeof parsed.finishedAt === "string") {
      return parsed as CompletedUpdateNotice;
    }
    return null;
  } catch {
    return null;
  }
}

const clampPercent = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : 0;

export function effectiveUpdateStage(progress: UpdateProgress): UpdateStage {
  if (progress.stage) return progress.stage;
  return progress.state === "downloading" ? "downloading" : "installing";
}

export interface UpdateStepView {
  readonly id: "verifying" | "downloading" | "installing" | "restarting";
  readonly label: string;
  readonly status: "done" | "active" | "pending";
  readonly detail?: string;
}

export interface UpdateProgressSummary {
  readonly stage: UpdateStage;
  readonly stageLabel: string;
  /** Overall monotonic percentage (0-100) for the progress bar, or null when a legacy host script reports no stage. */
  readonly overallPercent: number | null;
  readonly stepNumber: number | null;
  readonly totalSteps: 4;
  readonly detail: string | null;
  readonly steps: readonly UpdateStepView[];
  readonly reconnecting: boolean;
}

/**
 * Translate raw installer progress into a monotonic 4-step view and overall
 * percentage. Download progress maps smoothly across 10%..80% so the bar never
 * moves backwards across stage transitions. A legacy Docker host script that
 * omits `stage` stays honest and indeterminate instead of showing a fixed percent.
 */
export function summarizeUpdateProgress(progress: UpdateProgress, install: InstallKind): UpdateProgressSummary {
  const docker = install === "docker" || install === "unraid" || install === "kubernetes";
  if (docker && progress.state === "installing" && !progress.stage) {
    return {
      stage: "installing",
      stageLabel: "Updating Tantalar",
      overallPercent: null,
      stepNumber: null,
      totalSteps: 4,
      detail: progress.detail ?? "Checking download and backing up database",
      steps: [],
      reconnecting: false,
    };
  }
  const stage = effectiveUpdateStage(progress);
  const downloadLabel = docker ? "Download update image" : "Download update";
  const stageLabel: Record<UpdateStage, string> = {
    verifying: "Verifying release",
    downloading: docker ? "Downloading image" : "Downloading update",
    backing_up: "Backing up database",
    installing: "Installing update",
    restarting: "Restarting Tantalar",
  };

  let overallPercent: number;
  let activeStepIndex: number;
  if (stage === "verifying") {
    overallPercent = progress.percent !== undefined ? Math.max(5, Math.min(10, clampPercent(progress.percent))) : 5;
    activeStepIndex = 0;
  } else if (stage === "downloading") {
    const raw = progress.state === "downloading" ? clampPercent(progress.percent) : clampPercent(progress.percent);
    overallPercent = 10 + Math.round(raw * 0.7);
    activeStepIndex = 1;
  } else if (stage === "backing_up") {
    overallPercent = 84;
    activeStepIndex = 2;
  } else if (stage === "installing") {
    overallPercent = 88;
    activeStepIndex = 2;
  } else {
    overallPercent = 94;
    activeStepIndex = 3;
  }

  const detail = progress.detail ?? (
    stage === "downloading" && progress.state === "downloading" ? `${clampPercent(progress.percent)}% downloaded`
      : stage === "restarting" ? "Waiting for Tantalar to come back online"
        : null
  );

  const definitions: ReadonlyArray<{ id: UpdateStepView["id"]; label: string }> = [
    { id: "verifying", label: "Verify signed release" },
    { id: "downloading", label: downloadLabel },
    { id: "installing", label: "Back up database and install" },
    { id: "restarting", label: "Restart and reconnect" },
  ];

  const steps: UpdateStepView[] = definitions.map((step, index) => ({
    ...step,
    status: index < activeStepIndex ? "done" : index === activeStepIndex ? "active" : "pending",
    ...(index === activeStepIndex && detail ? { detail } : {}),
  }));

  return {
    stage,
    stageLabel: stageLabel[stage],
    overallPercent,
    stepNumber: activeStepIndex + 1,
    totalSteps: 4,
    detail,
    steps,
    reconnecting: stage === "restarting",
  };
}

export function updateTargetLabel(status: UpdateStatus, progress: UpdateProgress): string {
  return status.available?.version === progress.version ? status.available.label : progress.version;
}

/** Tabular mm:ss elapsed clock for the live update view. */
export function formatUpdateElapsed(startedAt: string | undefined, now = Date.now()): string | null {
  if (!startedAt) return null;
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return null;
  const totalSeconds = Math.max(0, Math.floor((now - started) / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

export function installMethodLabel(install: InstallKind, dockerManaged?: boolean): string {
  switch (install) {
    case "docker": return dockerManaged ? "Docker (host service)" : "Docker";
    case "unraid": return "Unraid (Docker)";
    case "kubernetes": return "Kubernetes";
    case "mac": return "macOS app";
    case "windows": return "Windows app";
    case "linux": return "Linux service";
    case "source": return "Source build";
  }
}

/**
 * Follow a running update. The server stops in the middle of it, so a failed
 * request is normal. A new version number means that the update is complete.
 * `primary` is true on UpdatesPage (which owns polling and reloads on finish);
 * ActivityIndicator passes `primary: false` so background updates stay live
 * after navigating away without duplicate polling.
 */
export function useUpdateWatch(
  status: UpdateStatus | undefined,
  options: { readonly onUpdated?: () => void; readonly primary?: boolean } = {},
): { readonly late: boolean; readonly reconnecting: boolean } {
  const { onUpdated, primary = true } = options;
  const client = useQueryClient();
  const [late, setLate] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const updated = useRef(onUpdated);
  updated.current = onUpdated;
  const targetLabelRef = useRef<string | null>(null);
  if (status?.progress) {
    targetLabelRef.current = updateTargetLabel(status, status.progress);
  }

  useEffect(() => {
    if (!primary) return;
    primaryWatchers += 1;
    return () => { primaryWatchers = Math.max(0, primaryWatchers - 1); };
  }, [primary]);

  const running = Boolean(status?.progress);
  const from = status?.current.version;
  const install = status?.install;

  useEffect(() => {
    if (!running || !from) {
      setLate(false);
      setReconnecting(false);
      return;
    }
    let stopped = false;
    let waitingSince: number | null = null;
    let timer = 0;

    const tick = async () => {
      if (stopped) return;
      // When UpdatesPage is mounted, it owns polling; ActivityIndicator skips ticks.
      if (!primary && primaryWatchers > 0) {
        timer = window.setTimeout(() => void tick(), POLL_MS);
        return;
      }
      const answer = await api.version().then((value) => value, () => null);
      if (stopped) return;
      if (answer?.version && answer.version !== from) {
        const label = answer.label ?? targetLabelRef.current ?? answer.version;
        if (primary) {
          saveCompletedUpdate({ from, version: answer.version, label, finishedAt: new Date().toISOString() });
          updated.current?.();
        } else {
          // Clear cached progress at once so Activity resumes polling even if the next status read fails.
          client.setQueryData<UpdateStatus>(UPDATES_KEY, (last) => last ? {
            ...last,
            current: { ...last.current, version: answer.version, label },
            available: null,
            progress: null,
          } : last);
          show({
            key: `system-update-done:${answer.version}`,
            severity: "success",
            title: `Updated to ${label}`,
            message: "Tantalar restarted on the new version. Reload to use the updated interface.",
            route: { name: "admin", area: "system", child: "updates" },
            actionLabel: "Open Updates",
          });
          void client.invalidateQueries({ queryKey: ["jobs", "activity"] });
          void client.invalidateQueries({ queryKey: ["admin", "queue", "activity"] });
          void client.invalidateQueries({ queryKey: ["admin", "catalog", "rematch"] });
          const refreshed = await api.updates().catch(() => null);
          if (!stopped && refreshed) client.setQueryData(UPDATES_KEY, refreshed);
        }
        return;
      }

      const next = answer?.version ? await api.updates().catch(() => null) : null;
      if (stopped) return;

      if (next) {
        setReconnecting(false);
        client.setQueryData(UPDATES_KEY, next);
        if (!next.progress && next.lastResult && !next.lastResult.installed) {
          show({
            key: `system-update-failed:${next.lastResult.at}`,
            severity: "error",
            title: `${targetLabelRef.current ?? next.lastResult.version} did not install`,
            message: next.lastResult.error ?? "Open Updates for details.",
            route: { name: "admin", area: "system", child: "updates" },
            actionLabel: "Open Updates",
          });
          return;
        }
      } else if (!answer?.version) {
        setReconnecting(true);
        // The server often stops before this page hears that the download is complete.
        client.setQueryData<UpdateStatus>(UPDATES_KEY, (last) => {
          if (!last?.progress) return last;
          const existingLog = last.progress.log ?? [];
          const reconnectNote = "Server stopped for restart; waiting to reconnect...";
          const hasReconnectNote = existingLog.some((line) => line.includes(reconnectNote));
          const stamp = new Date().toISOString().slice(11, 19);
          const log = hasReconnectNote ? existingLog : [...existingLog, `[${stamp}] ${reconnectNote}`].slice(-40);
          return {
            ...last,
            progress: {
              state: "installing",
              stage: "restarting",
              version: last.progress.version,
              ...(last.progress.startedAt ? { startedAt: last.progress.startedAt } : {}),
              detail: "Waiting for Tantalar to come back online",
              log,
            },
          };
        });
      }

      if (next?.progress?.state === "downloading") waitingSince = null;
      else waitingSince ??= Date.now();
      setLate(waitingSince !== null && Date.now() - waitingSince >= (install === "docker" ? 4 * LATE_MS : LATE_MS));
      timer = window.setTimeout(() => void tick(), POLL_MS);
    };

    timer = window.setTimeout(() => void tick(), POLL_MS);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      setLate(false);
      setReconnecting(false);
    };
  }, [running, from, client, install, primary]);

  return { late, reconnecting };
}

/**
 * "Topic: text", the form of docs/release-notes.md. The page shows the two
 * apart, so the text starts with a capital. A point without a short topic stays whole.
 */
export function splitPoint(point: string): { topic: string | null; text: string } {
  const end = point.indexOf(": ");
  if (end <= 0 || end > 60) return { topic: null, text: point };
  const text = point.slice(end + 2);
  return { topic: point.slice(0, end), text: text.charAt(0).toUpperCase() + text.slice(1) };
}

/** What a restart interrupts now, as a sentence. Null when nothing runs. */
export function interruptions({ streams, downloads }: UpdateStatus["active"]): string | null {
  const parts = [
    streams > 0 ? `${streams} ${streams === 1 ? "person is" : "people are"} watching` : null,
    downloads > 0 ? `${downloads} ${downloads === 1 ? "download is" : "downloads are"} running` : null,
  ].filter((part) => part !== null);
  return parts.length ? `${parts.join(" and ")} now.` : null;
}

export interface Command {
  readonly text: string;
  readonly command?: string;
}

export type DockerUpdateMode = "compose" | "run";

/** Manual update steps for generic Docker without the host update service. */
export function dockerUpdateSteps(mode: DockerUpdateMode, version: string): readonly Command[] {
  if (mode === "run") {
    return [
      { text: "Pull the new image tag:", command: `docker pull ghcr.io/tantalarapp/tantalar:${version}` },
      { text: "Stop and remove your existing container using its container name, then start a new container with the same -v volume mounts so your data stays." },
    ];
  }
  return [
    { text: "If your .env file pins TANTALAR_IMAGE_TAG, update it to this version first:", command: `TANTALAR_IMAGE_TAG=${version}` },
    { text: "In the folder with your Compose file, pull the new image and recreate the container:", command: "docker compose pull && docker compose up -d" },
  ];
}

/** Manual update steps for Unraid containers. */
export function unraidUpdateSteps(version: string): readonly Command[] {
  return [
    { text: "Open the Docker tab in Unraid and select Check for Updates." },
    {
      text: "Select apply update next to Tantalar. If you pin a specific image tag in your container template or Compose Manager .env file, update it to this tag first:",
      command: version,
    },
  ];
}

/** Manual update steps for Kubernetes deployments. */
export function kubernetesUpdateSteps(version: string): readonly Command[] {
  return [
    { text: "Update the container image tag in your Deployment, StatefulSet, or Helm values:", command: `ghcr.io/tantalarapp/tantalar:${version}` },
    { text: "Apply your manifest or upgrade your Helm release to roll out the updated pod." },
  ];
}

/** Direct install commands for non-container platforms. */
export const UPDATE_COMMANDS: Record<InstallKind, readonly Command[]> = {
  docker: [],
  unraid: [],
  kubernetes: [],
  mac: [{ text: "Run this command in Terminal. Your data and settings stay.", command: "curl -fsSL https://tantalar.app/install.sh | sh" }],
  linux: [{ text: "Run this command again, as the same user as before. Your data and settings stay.", command: "curl -fsSL https://tantalar.app/install.sh | sh" }],
  windows: [{ text: "Run this command in PowerShell. Your data and settings stay.", command: "irm https://tantalar.app/install.ps1 | iex" }],
  source: [],
};

/** What to do when the server does not come back after an update. */
export const NO_ANSWER: Record<InstallKind, string> = {
  mac: "On the computer that runs Tantalar, look for its icon in the menu bar. If it is not there, open Tantalar from Applications. If the icon is there and Tantalar does not answer, choose Open log in its menu.",
  windows: "On the computer that runs Tantalar, look for its icon next to the clock. If it is not there, open Tantalar from the Start menu. If the icon is there and Tantalar does not answer, choose Open log in its menu.",
  linux: "On the computer that runs Tantalar, look at the service with systemctl --user status tantalar. If you installed it as root, use systemctl status tantalar.",
  docker: "Check the Docker update service log on the host.",
  unraid: "Open the Docker tab in Unraid and check the log of your Tantalar container.",
  kubernetes: "Check the Tantalar pod status and container logs in your cluster.",
  source: "Look at the terminal that runs Tantalar.",
};

export const GUIDE_HREF = "https://docs.tantalar.app/install/update/";
export const UNRAID_UPDATE_HREF = "https://docs.tantalar.app/install/unraid/#update";
export const DOCKER_COMPOSE_UPDATE_HREF = "https://docs.tantalar.app/install/update/#with-docker-compose";
export const DOCKER_RUN_UPDATE_HREF = "https://docs.tantalar.app/install/update/#with-docker-without-a-compose-file";
export const RELEASES_HREF = "https://github.com/tantalarapp/tantalar/releases";
export const GO_BACK_HREF = "https://docs.tantalar.app/install/update/#if-the-new-version-does-not-work";

export function updateGuideFor(install: InstallKind, dockerMode: DockerUpdateMode = "compose"): { readonly href: string; readonly label: string } {
  if (install === "unraid") return { href: UNRAID_UPDATE_HREF, label: "Unraid update guide" };
  if (install === "docker") {
    return dockerMode === "run"
      ? { href: DOCKER_RUN_UPDATE_HREF, label: "Docker update guide" }
      : { href: DOCKER_COMPOSE_UPDATE_HREF, label: "Docker Compose update guide" };
  }
  return { href: GUIDE_HREF, label: "update guide" };
}
