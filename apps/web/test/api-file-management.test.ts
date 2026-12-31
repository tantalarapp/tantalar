import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api";

afterEach(() => vi.unstubAllGlobals());

function stubFetch(body: unknown) {
  const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("file management API", () => {
  it("reads file issues with only the filters that are set", async () => {
    const fetchMock = stubFetch({ items: [], total: 0, fixable: 0, counts: { duplicate: 0, misplaced: 0, name: 0 } });
    await api.fileIssues({ libraryId: "lib 1", scheme: "default", page: 2, pageSize: 25 });
    await api.fileIssues({ libraryId: "lib", scheme: "plex", page: 1, pageSize: 50, search: "Harbour", sort: "destination", dir: "desc", issue: "duplicate", duplicateGroup: "abc123" });
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/v1/jobs/file-issues?libraryId=lib+1&scheme=default&page=2&pageSize=25");
    expect(fetchMock.mock.calls[1]![0]).toBe("/api/v1/jobs/file-issues?libraryId=lib&scheme=plex&page=1&pageSize=50&search=Harbour&sort=destination&dir=desc&issue=duplicate&duplicateGroup=abc123");
  });

  it("reads and saves the daily rename settings", async () => {
    const settings = { libraryId: "lib", enabled: true, scheme: "default", time: "04:00" };
    const fetchMock = stubFetch(settings);
    expect(await api.renameSettings("lib")).toEqual(settings);
    await api.saveRenameSettings(settings);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/v1/jobs/rename-settings?libraryId=lib");
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/v1/jobs/rename-settings", expect.objectContaining({ method: "PUT", body: JSON.stringify(settings) }));
  });

  it("sends the preview scope and applies only the chosen files", async () => {
    const fetchMock = stubFetch({ runId: "run" });
    await api.filePreview({ libraryId: "lib", kind: "rename", scheme: "default", page: 3, fileIds: ["a", "b"] });
    await api.filePreview({ libraryId: "lib", kind: "rename", page: 1, titles: [{ kind: "series", id: "s1" }] });
    await api.applyFilePreview("token", ["a"]);
    await api.applyFilePreview("token");
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ libraryId: "lib", kind: "rename", scheme: "default", page: 3, fileIds: ["a", "b"] });
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toEqual({ libraryId: "lib", kind: "rename", page: 1, titles: [{ kind: "series", id: "s1" }] });
    expect(JSON.parse(fetchMock.mock.calls[2]![1].body)).toEqual({ token: "token", fileIds: ["a"] });
    // The recycle and whole-preview contract is unchanged.
    expect(JSON.parse(fetchMock.mock.calls[3]![1].body)).toEqual({ token: "token" });
  });

  it("filters the catalog to suspected duplicates and sends the duplicate comparison and removal", async () => {
    const fetchMock = stubFetch({ items: [], total: 0 });
    await api.catalogPage({ page: 1, pageSize: 25, match: "matched", duplicate: true, includeDuplicates: true });
    await api.catalogPage({ page: 1, pageSize: 25 });
    await api.previewDuplicateRemoval({ fileId: "extra" });
    await api.previewDuplicateRemoval({ fileId: "extra", keepFileId: "installed" });
    await api.recycleDuplicate({ fileId: "extra", keepFileId: "installed", token: "t1" });
    await api.recycleDuplicate({ fileId: "extra", keepFileId: "installed", token: "t2", transfer: true });
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/v1/catalog/page?page=1&pageSize=25&match=matched&duplicate=1&includeDuplicates=1");
    expect(fetchMock.mock.calls[1]![0]).toBe("/api/v1/catalog/page?page=1&pageSize=25");
    expect(fetchMock).toHaveBeenNthCalledWith(3, "/api/v1/catalog/duplicates/preview", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(fetchMock.mock.calls[2]![1].body)).toEqual({ fileId: "extra", compare: true, transfer: true });
    expect(JSON.parse(fetchMock.mock.calls[3]![1].body)).toEqual({ fileId: "extra", keepFileId: "installed", transfer: true });
    expect(fetchMock).toHaveBeenNthCalledWith(5, "/api/v1/catalog/duplicates/recycle", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(fetchMock.mock.calls[4]![1].body)).toEqual({ fileId: "extra", keepFileId: "installed", token: "t1" });
    // Only a reviewed transfer sends the flag again.
    expect(JSON.parse(fetchMock.mock.calls[5]![1].body)).toEqual({ fileId: "extra", keepFileId: "installed", token: "t2", transfer: true });
  });

  it("waits for the copy of a duplicate to a recycle folder on another disk", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      vi.stubGlobal("fetch", vi.fn((_path: string, init: RequestInit) => { signal = init.signal!; return new Promise(() => undefined); }));
      void api.recycleDuplicate({ fileId: "extra", keepFileId: "installed", token: "t1" }).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(signal?.aborted).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("sends the CSRF token on mutations", async () => {
    document.cookie = "tantalar_csrf=csrf-value";
    const fetchMock = stubFetch({ libraryId: "lib", enabled: false, scheme: "default", time: "04:00" });
    await api.saveRenameSettings({ libraryId: "lib", enabled: false, scheme: "default", time: "04:00" });
    expect(fetchMock.mock.calls[0]![1].headers).toMatchObject({ "x-csrf-token": "csrf-value" });
  });
});
