import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PictureEditor, ProfilePicture } from "../src/components/ProfilePicture";
import { api } from "../src/api";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("saves bundled artwork through the image API and allows reverting a selection", async () => {
  window.matchMedia = vi.fn().mockImplementation(query => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, blob: async () => new Blob(["image bytes"], { type: "image/jpeg" }) }));
  const save = vi.spyOn(api, "saveUserAvatar").mockResolvedValue({ avatar: { preset: null, url: "/saved.jpg" } });
  vi.spyOn(api, "profileAlbum").mockResolvedValue({ canManage: true, pictures: [], hiddenDefaults: [] });
  const onSaved = vi.fn();
  render(<MantineProvider><QueryClientProvider client={new QueryClient()}><PictureEditor userId="admin" username="admin" onSaved={onSaved} /></QueryClientProvider></MantineProvider>);
  const choices = await screen.findAllByRole("button", { name: /avatar$/ });
  expect(choices).toHaveLength(11);
  expect(choices.every(button => button.getAttribute("aria-pressed") === "false")).toBe(true);
  expect(screen.queryByRole("button", { name: "Delete picture" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Save picture" })).toBeNull();
  fireEvent.keyDown(choices[0]!, { key: "ArrowRight" });
  expect(document.activeElement).toBe(choices[1]);
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "jellyfish avatar" }));
  await waitFor(() => expect((screen.getByRole("button", { name: "Save picture" }) as HTMLButtonElement).disabled).toBe(false));
  expect(choices.filter(button => button.getAttribute("aria-pressed") === "true")).toEqual([screen.getByRole("button", { name: "jellyfish avatar" })]);
  fireEvent.click(screen.getByRole("button", { name: "Save picture" }));
  await waitFor(() => expect(save).toHaveBeenCalledWith("admin", { image: btoa("image bytes") }));
  expect(onSaved).toHaveBeenCalledWith({ preset: null, url: "/saved.jpg" });
  fireEvent.click(screen.getByRole("button", { name: "ghost avatar" }));
  await screen.findByText("Unsaved selection");
  fireEvent.click(screen.getByRole("button", { name: "Revert" }));
  expect(screen.getByRole("button", { name: "ghost avatar" }).getAttribute("aria-pressed")).toBe("false");
});

it("replaces an album choice with a personal upload without changing the album", async () => {
  window.matchMedia = vi.fn().mockImplementation(query => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.spyOn(api, "profileAlbum").mockResolvedValue({ canManage: false, pictures: [], hiddenDefaults: [] });
  const save = vi.spyOn(api, "saveUserAvatar").mockResolvedValue({ avatar: { preset: null, url: "/photo.jpg" } });
  const importPicture = vi.spyOn(api, "importAlbumPicture");
  render(<MantineProvider><QueryClientProvider client={new QueryClient()}><PictureEditor userId="viewer" username="Robin" onSaved={vi.fn()} /></QueryClientProvider></MantineProvider>);
  const ghost = await screen.findByRole("button", { name: "ghost avatar" });
  fireEvent.click(ghost);
  expect(screen.queryByRole("button", { name: "Import pictures" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Delete picture" })).toBeNull();
  expect(screen.getByRole("button", { name: "Export picture" })).toBeTruthy();
  const file = new File(["photo"], "portrait.webp", { type: "image/webp" });
  fireEvent.change(screen.getByLabelText("Upload photo"), { target: { files: [file] } });
  await waitFor(() => expect(ghost.getAttribute("aria-pressed")).toBe("false"));
  expect(screen.queryByRole("button", { name: "Export picture" })).toBeNull();
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Save picture" }));
  await waitFor(() => expect(save).toHaveBeenCalledWith("viewer", { image: btoa("photo") }));
  expect(importPicture).not.toHaveBeenCalled();
});

it("gives a person without a picture one of the bundled pictures, and keeps it", () => {
  const source = (name: string) => { const view = render(<ProfilePicture name={name} avatar={{ preset: "smile" }} />); const src = view.getByRole("img", { name: `${name}'s profile picture` }).getAttribute("src"); view.unmount(); return src; };
  const names = ["Maya", "Theo", "Sam", "Robin", "Kids", "Grandad", "Living room", "Guest"];
  const pictures = names.map(source);
  expect(names.map(source)).toEqual(pictures);
  expect(new Set(pictures).size).toBeGreaterThan(3);
  for (const picture of pictures) expect(picture).toMatch(/profile-artwork\/(?!logo)[a-z]+\.jpg/);
});

it("closes a pending removal if another administrator removes that picture", async () => {
  window.matchMedia = vi.fn().mockImplementation(query => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  const client = new QueryClient();
  vi.spyOn(api, "profileAlbum").mockResolvedValue({ canManage: true, pictures: [], hiddenDefaults: [] });
  render(<MantineProvider><QueryClientProvider client={client}><PictureEditor userId="admin" username="Robin" onSaved={vi.fn()} /></QueryClientProvider></MantineProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "ghost avatar" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete picture" }));
  await screen.findByRole("dialog");
  client.setQueryData(["profile-album"], { canManage: true, pictures: [], hiddenDefaults: ["default:ghost"] });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "whale avatar" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("button", { name: "whale avatar" }).getAttribute("aria-pressed")).toBe("true");
});

it("imports, exports and deletes album pictures, including the last entry", async () => {
  window.matchMedia = vi.fn().mockImplementation(query => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  const hiddenDefaults = ["diver", "ghost", "jellyfish", "monster", "moon", "octopus", "penguin", "popcorn", "projector", "whale", "logo-cinematic"].map(name => `default:${name}`);
  const state = { canManage: true, pictures: [] as Array<{ id: string; name: string; url: string }>, hiddenDefaults };
  vi.spyOn(api, "profileAlbum").mockImplementation(async () => structuredClone(state));
  const importPicture = vi.spyOn(api, "importAlbumPicture").mockImplementation(async name => {
    const picture = { id: name, name, url: "data:image/png;base64,aW1hZ2U=" }; state.pictures.push(picture); return { picture };
  });
  const remove = vi.spyOn(api, "deleteAlbumPicture").mockImplementation(async id => { state.pictures = state.pictures.filter(picture => picture.id !== id); });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, blob: async () => new Blob(["image"], { type: "image/png" }) }));
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  vi.stubGlobal("URL", class extends URL { static createObjectURL() { return "blob:export"; } static revokeObjectURL() {} });
  render(<MantineProvider><QueryClientProvider client={new QueryClient()}><PictureEditor userId="admin" username="admin" onSaved={vi.fn()} /></QueryClientProvider></MantineProvider>);
  await screen.findByText("The profile album is empty.");
  fireEvent.change(screen.getByLabelText("Import album pictures"), { target: { files: [new File(["image"], "one.png", { type: "image/png" }), new File(["image"], "two.png", { type: "image/png" })] } });
  await screen.findByRole("button", { name: "one avatar" });
  expect(importPicture).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "one avatar" }));
  fireEvent.click(await screen.findByRole("button", { name: "Export picture" }));
  await waitFor(() => expect(download).toHaveBeenCalledOnce());
  for (const id of ["one", "two"]) {
    if (id === "two") fireEvent.click(screen.getByRole("button", { name: "two avatar" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Delete picture" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Delete picture" }));
    expect(remove).not.toHaveBeenCalledWith(id);
    expect((await screen.findByRole("dialog")).textContent).toContain(`“${id}”`);
    fireEvent.click(screen.getByRole("button", { name: "Remove from album" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(id));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove from album" })).toBeNull());
    expect(screen.queryByRole("button", { name: "Save picture" })).toBeNull();
  }
  await screen.findByText("The profile album is empty.");
});
