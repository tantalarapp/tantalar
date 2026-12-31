import { describe, expect, it } from "vitest";
import { humanizeApiError } from "../src/api";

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
