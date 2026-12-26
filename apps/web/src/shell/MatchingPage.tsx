/**
 * Control → Media → Matching (`#/admin/media/matching`). Files matches local
 * catalog files to titles, File issues lists files that need attention, and
 * Rename previews new file names. Every match, from the grid or from an
 * issue, opens the same match pane. A suspected duplicate opens a comparison
 * in the same pane, where one chosen file can move to the recycle bin.
 *
 * Address: `?tab=issues|rename`, `?match=all|matched` for the
 * Files grid (without it, Files shows the unmatched files), `?file=<fileId>` to open the match pane of one file, and
 * `?libraryId=` for the library that Rename starts with.
 */
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Button, Group, Stack, Tabs, Text } from "@mantine/core";
import { api, type CatalogItem } from "../api";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { PaneFooter, SidePane } from "../components/SidePane";
import { clearSeriesMatches } from "../media/series-match";
import { DuplicateCompare } from "./DuplicateCompare";
import { FileManagementPanel } from "./FileManagementPanel";
import { LocalCatalogFiles, MatchFile, readableName, useMatchSummary } from "./LocalCatalogFiles";
import { isMatchingTab, matchingHref, type MatchingTab, type MatchingTarget, type MatchingView } from "./control-routes";
import { useSelectedTabInView } from "./selected-tab";

/**
 * The file in the pane. A file issue gives only its ID; the match pane loads
 * the rest. `compare` opens the duplicate comparison of that file instead.
 */
interface PaneFile { readonly fileId: string; readonly file?: CatalogItem; readonly compare?: true }

export function MatchingPage({ target, onTargetChange }: {
  readonly target?: MatchingTarget;
  /** Without it, the tabs change in this page only, as in tests. */
  readonly onTargetChange?: (target?: MatchingTarget) => void;
}) {
  const client = useQueryClient();
  const [localTab, setLocalTab] = useState<MatchingTab>(target?.tab ?? "files");
  const tab = onTargetChange ? target?.tab ?? "files" : localTab;
  const [localView, setLocalView] = useState<MatchingView>(target?.match ?? "unmatched");
  const view = onTargetChange ? target?.match ?? "unmatched" : localView;
  useSelectedTabInView(tab);
  const [pane, setPane] = useState<PaneFile | null>(() => target?.fileId ? { fileId: target.fileId } : null);
  const [notice, setNotice, noticeSeverity, noticeRevision] = useActionFeedback();
  const { summary } = useMatchSummary();

  // A link with `?file=` opens the pane once. The address then drops the file,
  // so a reload or Back does not open the pane again after it closes.
  useEffect(() => {
    if (!target?.fileId) return;
    setPane({ fileId: target.fileId });
    setNotice("");
    if (window.location.hash.startsWith("#/admin/media/matching")) {
      window.history.replaceState(window.history.state, "", matchingHref({ ...target, fileId: undefined }));
    }
  }, [target]);

  const item = useQuery({
    queryKey: ["admin", "catalog", "item", pane?.fileId],
    queryFn: ({ signal }) => api.catalogItem(pane!.fileId, signal).then(result => result.item),
    enabled: pane !== null && !pane.file && !pane.compare,
    retry: false,
  });
  const file = pane ? pane.file ?? item.data : undefined;
  const open = (next: PaneFile) => { setPane(next); setNotice(""); };
  const close = () => {
    if (pane) clearSeriesMatches(client, pane.fileId);
    setPane(null);
  };
  const changeTab = (value: string | null) => {
    if (!isMatchingTab(value) || value === tab) return;
    if (!onTargetChange) { setLocalTab(value); return; }
    // The Files filter and the Rename library belong to their own tab.
    onTargetChange(value === "files" ? undefined : { tab: value, ...(value === "rename" && target?.libraryId ? { libraryId: target.libraryId } : {}) });
  };
  // The view is in the address, so a link, a reload and Back open the same files.
  const changeView = (value: MatchingView) => {
    if (!onTargetChange) { setLocalView(value); return; }
    onTargetChange(value === "unmatched" ? undefined : { match: value });
  };

  return <Stack gap="md" className="tantalar-matching">
    <ActionNotice message={notice} title="File matching" severity={noticeSeverity} revision={noticeRevision} />
    <Tabs value={tab} onChange={changeTab} keepMounted={false}>
      <Tabs.List aria-label="Matching views">
        <Tabs.Tab value="files">Files</Tabs.Tab>
        <Tabs.Tab value="issues">File issues</Tabs.Tab>
        <Tabs.Tab value="rename">Rename</Tabs.Tab>
      </Tabs.List>
      <Tabs.Panel value="files" pt="md">
        <LocalCatalogFiles summary={summary} view={view} onViewChange={changeView} activeFileId={pane?.fileId ?? null} comparing={!!pane?.compare}
          onMatch={selected => open({ fileId: selected.fileId, file: selected })}
          onCompare={selected => open({ fileId: selected.fileId, file: selected, compare: true })} />
      </Tabs.Panel>
      <Tabs.Panel value="issues" pt="md">
        <FileManagementPanel tab="issues" onMatch={fileId => open({ fileId })} onCompare={fileId => open({ fileId, compare: true })} />
      </Tabs.Panel>
      <Tabs.Panel value="rename" pt="md">
        <FileManagementPanel tab="rename" {...(target?.libraryId ? { initialLibraryId: target.libraryId } : {})} />
      </Tabs.Panel>
    </Tabs>
    <SidePane opened={pane !== null} onClose={close} title={pane?.compare ? file ? `Compare copies of ${readableName(file)}` : "Compare copies" : file ? `Match ${readableName(file)}` : "Match file"}
      closeLabel={pane?.compare ? "Close comparison" : "Close matching"}>
      {pane?.compare ? <Stack gap="md">
        <DuplicateCompare key={pane.fileId} fileId={pane.fileId} onRecycled={result => setNotice(result.message)} />
        <PaneFooter><Button variant="default" onClick={close}>Close</Button></PaneFooter>
      </Stack> : file ? <MatchFile key={file.fileId} file={file} initialSingle={!pane?.file} onClose={close} onMatched={(message, warning) => { close(); setNotice(message, warning ? "warning" : "success"); }} />
        : pane ? <Stack gap="md">
          {item.isError
            ? <Alert color="red" title="The file did not load">
              <Group gap="sm"><Text size="sm">{item.error.message}</Text><Button variant="default" size="compact-sm" onClick={() => void item.refetch()}>Retry</Button></Group>
            </Alert>
            : <Text size="sm" c="dimmed" role="status" aria-busy="true">Loading the file…</Text>}
          <PaneFooter><Button variant="default" onClick={close}>Close</Button></PaneFooter>
        </Stack> : null}
    </SidePane>
  </Stack>;
}
