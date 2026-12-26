import { describe, expect, it } from "vitest";
import { classifyActivity } from "@tantalar/contracts";

describe("operations log taxonomy", () => {
  it.each([
    ["user.password.reset", "Access"],
    ["dev.tantalar.event.plugin.crashed", "Plugins"],
    ["dev.tantalar.event.download.progress", "Acquisition"],
    ["acquisition.vpn.preflight", "Acquisition"],
    ["dev.tantalar.event.library.rescan.completed", "Media"],
    ["dev.tantalar.event.playback.started", "Playback"],
    ["webhook.tested", "Automation"],
    ["client.incident.reported", "System"],
    ["dev.example.unknown", "Other"],
  ] as const)("classifies %s as %s", (action, expected) => {
    expect(classifyActivity(action)).toBe(expected);
  });
});
