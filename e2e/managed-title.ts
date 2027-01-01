/** The small answers that the title page reads, made from one full title. */
import type { Page } from "@playwright/test";
import { episodeFilesOf, episodesOf, filesOf, summaryOf } from "../apps/web/test/managed-title-answers";

/** The full title. Its fields are loose, because each test invents only what it shows. */
interface InventedTitle {
  readonly item: { readonly id: string; readonly kind: string; readonly episodes: readonly object[] };
  readonly files: readonly object[];
}

const queryOf = (params: URLSearchParams) => ({
  search: params.get("search") ?? "", sort: params.get("sort") ?? "", desc: params.get("desc") === "true",
  page: Number(params.get("page") ?? 1), pageSize: Number(params.get("pageSize") ?? 25),
  filters: Object.fromEntries([...params].filter(([key]) => key.startsWith("filter_")).map(([key, value]) => [key.slice(7), value])),
});

/** Answers `/summary`, `/files` and `/episodes` of the title. It reads `title` again for each request. */
export async function serveTitleLists(page: Page, title: () => InventedTitle): Promise<void> {
  const { id, kind } = title().item;
  const base = `/api/v1/acquisition/managed/${kind}/${encodeURIComponent(id)}/`;
  await page.route(url => ["summary", "files", "episodes"].some(list => url.pathname === base + list), route => {
    const url = new URL(route.request().url());
    const detail = title() as unknown as Parameters<typeof summaryOf>[0];
    return route.fulfill({ json: url.pathname.endsWith("/summary") ? summaryOf(detail)
      : url.pathname.endsWith("/files") ? filesOf(detail, queryOf(url.searchParams)) : (url.searchParams.get("view") === "files" ? episodeFilesOf : episodesOf)(detail, queryOf(url.searchParams)) });
  });
}
