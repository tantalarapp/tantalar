export interface Permission {
  /** The exact scope that the server checks. */
  readonly scope: string;
  /** Short name for the key list. */
  readonly area: string;
  /** What a key with this scope can do. */
  readonly label: string;
}

export const READ_PERMISSIONS: readonly Permission[] = [
  { scope: "events.read", area: "Activity", label: "View activity events" },
  { scope: "operations.read", area: "System status", label: "View system load and plugin status" },
  { scope: "config.read", area: "Configuration", label: "View configuration, with secrets hidden" },
  { scope: "plugins.read", area: "Plugins", label: "View installed plugins" },
  { scope: "library.read", area: "Libraries", label: "View titles, files and library scans" },
  { scope: "acquisition.read", area: "Acquisition", label: "View wanted titles and search releases" },
  { scope: "queue.read", area: "Downloads", label: "View the download queue" },
  { scope: "serving.read", area: "Playback", label: "Stream media and view any user’s watch history" },
];
export const WRITE_PERMISSIONS: readonly Permission[] = [
  { scope: "library.write", area: "Libraries", label: "Start library scans" },
  { scope: "acquisition.write", area: "Acquisition", label: "Add and edit titles, search and grab releases" },
  { scope: "queue.write", area: "Downloads", label: "Manage and remove downloads, block releases" },
  { scope: "serving.write", area: "Playback", label: "Control playback and change any user’s watch history" },
  { scope: "plugins.invoke", area: "Plugins", label: "Call any plugin operation, including file deletion" },
];
