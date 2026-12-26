import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api";

afterEach(() => vi.unstubAllGlobals());

describe("library API", () => {
  it("updates a definition and its enabled state through the existing routes", async () => {
    const library = {
      id: "lib-1",
      name: "Films",
      rootPath: "/srv/films",
      kind: "movie",
      enabled: false,
      createdAt: "2026-08-24T00:00:00.000Z",
    };
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ library }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })));
    vi.stubGlobal("fetch", fetchMock);

    await api.updateLibrary("lib-1", { name: "Films", rootPath: "/srv/films" });
    await api.setLibraryEnabled("lib-1", false);

    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/v1/libraries/lib-1", expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({ name: "Films", rootPath: "/srv/films" }),
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/v1/libraries/lib-1/enabled", expect.objectContaining({
      method: "PUT",
      body: JSON.stringify({ enabled: false }),
    }));
  });
});

describe("library folder API", () => {
  it("encodes the folder and search and passes the abort signal", async () => {
    const listing = { roots: [{ path: "/media", available: true }], path: "/media", parent: null, folders: [], truncated: false };
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify(listing), {
      status: 200,
      headers: { "content-type": "application/json" },
    })));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();

    await expect(api.libraryFolders({ path: "/media/TV & Film", q: "a b" }, { signal: controller.signal })).resolves.toEqual(listing);
    await api.libraryFolders();

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/libraries/folders?path=%2Fmedia%2FTV+%26+Film&q=a+b");
    expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/v1/libraries/folders");
  });

  it("exposes the server error code", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "outside", code: "outside_roots" }), {
      status: 403,
      headers: { "content-type": "application/json" },
    })));
    await expect(api.libraryFolders({ path: "/mnt/user" })).rejects.toMatchObject({ status: 403, code: "outside_roots" });
  });
});
