/**
 * The SDK passes an optional progress reporter to capability handlers. It
 * sends throttled, ephemeral frames bound to the call's request id and drops
 * invalid, backward or late reports. Two-argument handlers keep working.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, type PluginManifest } from "@tantalar/contracts";
import { runPlugin, definePlugin, type ReportProgress } from "@tantalar/plugin-sdk";

const sendLine = (msg: Record<string, unknown>): void => {
  process.stdin.emit("data", Buffer.from(`${JSON.stringify(msg)}\n`, "utf8"));
};

const manifest: PluginManifest = {
  id: "dev.tantalar.plugin.progress-probe",
  version: "0.1.0",
  protocolVersion: PROTOCOL_VERSION,
  provides: ["dev.tantalar.capability.importer"],
  requires: [],
  subscriptions: [],
  entry: { command: "node plugin.js" },
};

let written: Array<Record<string, unknown>> = [];
let release: () => void = () => undefined;
let reporter: ReportProgress | undefined;

beforeEach(() => {
  written = [];
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string) => {
    written.push(JSON.parse(chunk) as Record<string, unknown>);
    return true;
  }) as typeof process.stdout.write);
});

afterEach(() => {
  process.stdin.removeAllListeners("data");
  process.stdin.removeAllListeners("end");
  process.stdin.removeAllListeners("close");
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const frames = () => written.filter((msg) => msg.op === "progress");

describe("plugin SDK progress reports", () => {
  it("sends throttled frames bound to the request id and stops after the reply", async () => {
    runPlugin(definePlugin({
      manifest,
      mount: () => undefined,
      unmount: () => undefined,
      handlers: {
        "dev.tantalar.capability.importer": (_operation, _payload, reportProgress) => {
          reporter = reportProgress;
          return new Promise((resolve) => { release = () => resolve({ ok: true }); });
        },
      },
    }));
    sendLine({ id: "s7", op: "call", payload: { capability: "dev.tantalar.capability.importer", operation: "import", payload: {} } });
    await flush();
    const report = reporter!;
    expect(report).toBeTypeOf("function");

    report({ phase: "hashing", bytes: 0, totalBytes: 100 }); // phase start: sent
    report({ phase: "hashing", bytes: 10, totalBytes: 100 }); // within 1 s: dropped
    vi.advanceTimersByTime(1_000);
    report({ phase: "hashing", bytes: 20, totalBytes: 100 }); // sent
    report({ phase: "hashing", bytes: 100, totalBytes: 100 }); // completion: sent at once
    report({ phase: "copying", bytes: 0, totalBytes: 50 }); // new phase: sent at once
    vi.advanceTimersByTime(5_000);
    report({ phase: "hashing", bytes: 1, totalBytes: 100 }); // earlier phase: dropped
    report({ phase: "copying", bytes: 0, totalBytes: 50 }); // no advance: dropped
    report({ phase: "copying", bytes: 60, totalBytes: 50 }); // past total: dropped
    report({ phase: "copying", bytes: 70, totalBytes: 90 }); // total changed within the phase: dropped
    report({ phase: "copying", bytes: Number.NaN, totalBytes: 50 });
    report({ phase: "unpacking" as never, bytes: 1, totalBytes: 50 });
    report(null as never);
    report({ phase: "copying", bytes: 10, totalBytes: 50 }); // valid after the dropped ones: sent

    expect(frames()).toEqual([
      { op: "progress", payload: { requestId: "s7", phase: "hashing", bytes: 0, totalBytes: 100 } },
      { op: "progress", payload: { requestId: "s7", phase: "hashing", bytes: 20, totalBytes: 100 } },
      { op: "progress", payload: { requestId: "s7", phase: "hashing", bytes: 100, totalBytes: 100 } },
      { op: "progress", payload: { requestId: "s7", phase: "copying", bytes: 0, totalBytes: 50 } },
      { op: "progress", payload: { requestId: "s7", phase: "copying", bytes: 10, totalBytes: 50 } },
    ]);
    // A frame is never reply-shaped: it carries no top-level id.
    expect(frames().every((frame) => !("id" in frame))).toBe(true);

    release();
    await flush();
    expect(written.at(-1)).toEqual({ id: "s7", result: { value: { ok: true } } });
    vi.advanceTimersByTime(5_000);
    report({ phase: "verifying", bytes: 1, totalBytes: 50 }); // after the reply: dropped
    expect(frames()).toHaveLength(5);
  });

  it("keeps two-argument handlers and failing handlers working", async () => {
    let reportAfterError: ReportProgress | undefined;
    runPlugin(definePlugin({
      manifest,
      mount: () => undefined,
      unmount: () => undefined,
      handlers: {
        "dev.tantalar.capability.importer": async (operation: string, payload: Record<string, unknown>) => ({ operation, payload }),
        "dev.tantalar.capability.failing": async (_operation, _payload, reportProgress) => {
          reportAfterError = reportProgress;
          throw Object.assign(new Error("disk full"), { code: "io_error" });
        },
      },
    }));
    sendLine({ id: "s1", op: "call", payload: { capability: "dev.tantalar.capability.importer", operation: "list", payload: { a: 1 } } });
    sendLine({ id: "s2", op: "call", payload: { capability: "dev.tantalar.capability.failing", operation: "import", payload: {} } });
    await flush();
    expect(written).toContainEqual({ id: "s1", result: { value: { operation: "list", payload: { a: 1 } } } });
    expect(written).toContainEqual({ id: "s2", result: { error: "io_error: disk full" } });
    reportAfterError!({ phase: "copying", bytes: 1, totalBytes: 2 });
    expect(frames()).toHaveLength(0);
  });
});
