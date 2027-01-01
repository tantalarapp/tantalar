import { afterEach, describe, expect, it, vi } from "vitest";
import { api, humanizeApiError } from "../src/api";
import { formatUpcomingTime } from "../src/date";

afterEach(() => vi.unstubAllGlobals());

describe("humanizeApiError", () => {
  it("strips known machine-code prefixes and sentence-cases the human message", () => {
    expect(humanizeApiError("invalid_request: download root does not exist")).toEqual({
      message: "Download root does not exist",
      code: "invalid_request",
    });
    expect(humanizeApiError("bad_request: port must be a valid integer")).toEqual({
      message: "Port must be a valid integer",
      code: "bad_request",
    });
    expect(humanizeApiError("conflict: an indexer with that name already exists.")).toEqual({
      message: "An indexer with that name already exists.",
      code: "conflict",
    });
    expect(humanizeApiError("custom_machine_code: Database is busy")).toEqual({
      message: "Database is busy",
      code: "custom_machine_code",
    });
  });

  it("leaves plain human messages untouched", () => {
    expect(humanizeApiError("Port 8200 is already in use on this server.")).toEqual({
      message: "Port 8200 is already in use on this server.",
    });
    expect(humanizeApiError("Warning: check port 80")).toEqual({
      message: "Warning: check port 80",
    });
  });
});

it("adds the time of the next try in the clock of the reader", async () => {
  const retryAt = new Date(Date.now() + 90 * 60_000).toISOString();
  const refuse = (body: object) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 409 })));
  refuse({ error: "The grab limit of Example Index is reached.", retryAt });
  await expect(api.indexers()).rejects.toThrow(`The grab limit of Example Index is reached. You can try again from ${formatUpcomingTime(retryAt)}.`);
  refuse({ error: "The grab limit of Example Index is reached.", retryAt: "soon" });
  await expect(api.indexers()).rejects.toThrow(/reached\.$/);
});
