import type { ChildProcess } from "node:child_process";
import { ServingError } from "@tantalar/contracts";

/** Retain the slot and durable record after a timeout; release only on exit. */
export function stopWorker(child: ChildProcess, release: () => void, log: (message: string) => void): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
    release();
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let killed: ReturnType<typeof setTimeout> | undefined;
    const terminate = setTimeout(() => {
      killed = setTimeout(() => {
        const message = `worker ${child.pid} did not exit after SIGKILL; its slot remains reserved until exit; host recovery may be required`;
        log(message);
        reject(new ServingError("no_worker", message));
      }, 1000);
      killed.unref?.();
      try { child.kill("SIGKILL"); } catch { /* The exit deadline still applies. */ }
    }, 1000);
    terminate.unref?.();
    child.once("exit", () => {
      clearTimeout(terminate);
      clearTimeout(killed);
      release();
      resolve();
    });
    try { child.kill("SIGTERM"); } catch { /* The exit deadline still applies. */ }
  });
}
