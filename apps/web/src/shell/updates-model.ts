import { useQuery } from "@tanstack/react-query";
import type { InstallKind, UpdateStatus } from "@tantalar/contracts";
import { api } from "../api";

export const UPDATES_HREF = "#/admin/system/updates";
export const UPDATES_KEY = ["system-updates"];

/** One cached status for the header, the Overview and the page. The server checks one time a day. */
export function useUpdates(enabled = true) {
  return useQuery({
    queryKey: UPDATES_KEY,
    queryFn: ({ signal }) => api.updates({ signal }),
    enabled,
    staleTime: 10 * 60_000,
    refetchInterval: 60 * 60_000,
  });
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
  readonly command: string;
}

/** The update commands of docs/deploy.md. */
export const UPDATE_COMMANDS: Record<InstallKind, readonly Command[]> = {
  docker: [
    { text: "Save a copy of the database. With PostgreSQL, use pg_dump instead.", command: "docker exec tantalar tantalar-entrypoint backup" },
    { text: "Go to the folder of your Compose file. Get the new version and start it.", command: "docker compose pull && docker compose up -d" },
  ],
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
  docker: "Look at the log of the container with docker logs tantalar.",
  source: "Look at the terminal that runs Tantalar.",
};

export const GUIDE_HREF = "https://github.com/tantalarapp/tantalar/blob/main/docs/deploy.md";
export const GO_BACK_HREF = `${GUIDE_HREF}#go-back-to-the-version-before`;
