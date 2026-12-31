import { Fragment, useEffect, useState } from "react";
import { api } from "../api";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { ReleaseSearchPage } from "./ReleaseSearchPage";
import { ManagedTitlePage, type ManagedTitleTarget } from "./ManagedTitlePage";
import { JobsPage } from "./JobsPage";
import { MatchingPage } from "./MatchingPage";
import { FlowsPage } from "./FlowsPage";
import { ConfigurationBackup } from "../components/ConfigurationBackup";
import { PageActionsTarget } from "../components/PageActions";
import { VersionProfilesPage } from "./VersionProfilesPage";
import { QualityPage } from "./QualityPage";
import { UpdatesPage } from "./UpdatesPage";
import {
  Menu,
  NavLink,
  Switch,
  Stack,
  Tabs,
  Title,
  VisuallyHidden,
} from "@mantine/core";
import {
  IconArrowUpCircleFill,
  IconBoltBadgeAutomatic,
  IconBooksVertical,
  IconGearshape,
  IconLink,
  IconChevronDown,
  IconChevronRight,
  IconMinus,
  IconPerson2,
  IconPuzzlepieceExtension,
  IconSquareGrid2x2,
  IconTextDocument,
  IconTrayAndArrowDown,
  IconTv,
  type IconComponent,
} from "symbols-react";
import {
  ActivityView,
  AuditView,
  ClientAppsView,
  PluginsView,
  UsersView,
} from "../admin/views";
import { LibraryManager } from "../components/LibraryManager";
import { ImportVerificationSetting } from "../components/ImportVerificationSetting";
import { LibraryDefaultsSetting } from "../components/LibraryDefaultsSetting";
import { NotificationsPage } from "../notifications";
import { IntegrationsSection } from "../pages/IntegrationsOverview";
import { AppearanceSettings, McpSettings } from "../pages/SettingsPage";
import {
  AcquisitionControl,
  DiscoveryView,
  ManagedTitlesControl,
  MetadataControl,
  PlaybackControl,
  type AcquisitionSection,
  type ManagedReleaseTarget,
} from "./OperationsViews";
import { OverviewDashboard, SystemHealthDashboard } from "./HealthViews";
import { FilmListsView } from "./FilmListsView";
import type { NavActivity, NavCounts } from "./ActivityIndicator";
import { IssuePanel, focusIssue } from "./IssuePanel";
import "./settings-panels.css";

export const CONTROL_AREAS = [
  { value: "overview", label: "Overview", description: "", icon: IconSquareGrid2x2 },
  { value: "media", label: "Media", description: "Discovery, libraries and metadata", icon: IconBooksVertical },
  { value: "acquisition", label: "Acquisition", description: "Search, downloads and quality", icon: IconTrayAndArrowDown },
  { value: "jobs", label: "Jobs", description: "Schedules and run history", icon: IconGearshape },
  { value: "flows", label: "Flows", description: "Event and schedule automations", icon: IconBoltBadgeAutomatic },
  { value: "integrations", label: "Integrations", description: "API access, webhooks and MCP", icon: IconLink },
  { value: "extensions", label: "Plugins", description: "Installed capabilities", icon: IconPuzzlepieceExtension },
  { value: "people", label: "People", description: "Users and access", icon: IconPerson2 },
  { value: "playback", label: "Playback", description: "Sessions, transcodes and playback policy", icon: IconTv },
  { value: "audit", label: "Audit", description: "", icon: IconTextDocument },
  { value: "system", label: "System", description: "Health and appearance", icon: IconGearshape },
] as const satisfies ReadonlyArray<{ value: string; label: string; description: string; icon: IconComponent }>;

import {
  issueHref,
  CONTROL_CHILDREN,
  childrenFor,
  defaultControlChild,
  isControlArea,
  isControlChild,
  type ControlArea,
  type ControlChild,
  type ControlRecord,
  type ControlTab,
  type MatchingTarget,
} from "./control-routes";
export {
  CONTROL_CHILDREN,
  childrenFor,
  defaultControlChild,
  isControlArea,
  isControlChild,
  type ControlArea,
  type ControlChild,
  type ControlTab,
};

const IDLE: NavCounts = { running: 0, failed: 0, warnings: 0 };

/** Open work that belongs to a navigation destination. Libraries, Downloads and Indexers also mark their group. */
export function navActivityCounts(activity: NavActivity | undefined, area: ControlArea, child?: ControlChild): NavCounts {
  if (!activity) return IDLE;
  if (area === "media") {
    const matching = activity.matching ?? 0;
    if (child === "libraries") return activity.scans;
    if (child === "matching") return { ...IDLE, running: matching };
    if (child === undefined) return { ...activity.scans, running: activity.scans.running + matching };
  }
  if (area === "overview") return activity.backlogs ?? IDLE;
  if (area === "acquisition") {
    const indexers = activity.indexers ?? IDLE;
    if (child === "downloads") return activity.downloads;
    if (child === "indexers") return indexers;
    if (child === undefined) return { ...activity.downloads, warnings: activity.downloads.warnings + indexers.warnings };
  }
  if (area === "playback") return activity.playback ?? IDLE;
  if (area === "jobs" && child === undefined) return activity.jobs;
  if (area === "system" && (child === undefined || child === "updates")) return activity.updates ?? IDLE;
  return IDLE;
}

const hasActivity = (counts: NavCounts) => counts.failed + counts.warnings + counts.running > 0 || Boolean(counts.update);

/** "1 failed, 2 warnings, 3 running": the most urgent first. Empty when idle. */
export function navActivityWords(counts: NavCounts): string {
  const words: string[] = [];
  if (counts.failed) words.push(`${counts.failed} failed`);
  if (counts.warnings) words.push(`${counts.warnings} ${counts.warnings === 1 ? "warning" : "warnings"}`);
  if (counts.running) words.push(`${counts.running} running`);
  if (counts.update) words.push("update available");
  return words.join(", ");
}

/** The most urgent kind: the single cell on the collapsed rail and the mark on a group heading. */
function urgentKind(counts: NavCounts): "failed" | "warning" | "running" | "update" {
  return counts.failed ? "failed" : counts.warnings ? "warning" : counts.running || !counts.update ? "running" : "update";
}

/** Counts past 99 show as 99+, so three marks keep their width. The row's name has the exact number. */
const shortCount = (value: number) => value > 99 ? "99+" : String(value);

/**
 * Failures, warnings and running work: each one solid cell, the shape of the
 * header square's lit cell, in the danger, warning or accent colour, and a
 * count. The words are in the row's name and title.
 * An available update is not work, so it has its own arrow and no count.
 * `urgentOnly` keeps the most urgent kind, for a group heading beside its label.
 */
function NavActivityMarks({ counts, urgentOnly = false }: { readonly counts: NavCounts; readonly urgentOnly?: boolean }) {
  const kind = urgentKind(counts);
  const show = (candidate: typeof kind, value: number) => value > 0 && (!urgentOnly || kind === candidate);
  return (
    <span className="tantalar-nav-activity" data-testid="nav-activity" aria-hidden="true">
      {show("failed", counts.failed) ? <span className="tantalar-nav-activity__item" data-kind="failed"><i />{shortCount(counts.failed)}</span> : null}
      {show("warning", counts.warnings) ? <span className="tantalar-nav-activity__item" data-kind="warning"><i />{shortCount(counts.warnings)}</span> : null}
      {show("running", counts.running) ? <span className="tantalar-nav-activity__item" data-kind="running"><i />{shortCount(counts.running)}</span> : null}
      {counts.update && (!urgentOnly || kind === "update") ? <span className="tantalar-nav-activity__item" data-kind="update"><IconArrowUpCircleFill /></span> : null}
    </span>
  );
}

/**
 * The badge on a group heading. The heading only opens its group, so a link
 * lies over the mark and goes to the issue on the page that has it.
 */
function NavIssueLink({ area, activity, onOpen }: { readonly area: ControlArea; readonly activity: NavActivity | undefined; readonly onOpen: (child: ControlChild, counts: NavCounts) => void }) {
  const child = area === "media" ? "libraries" : area === "acquisition" ? "downloads" : undefined;
  // The counts of that page only: the heading can also mark other pages of its group.
  const counts = navActivityCounts(activity, area, child);
  if (!child || !counts.issue) return null;
  const { issue } = counts;
  const page = childrenFor(area).find((item) => item.value === child)!.label;
  const name = `Open the issue on ${page}: ${navActivityWords({ ...counts, running: 0 })}`;
  // A second click keeps the same address, so navigate here: that also closes the phone menu. Modified clicks stay with the browser.
  return <a className="tantalar-nav-issue" href={issueHref(area, child, issue)} aria-label={name} title={name} onClick={(event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onOpen(child, counts);
  }} />;
}

function NavLabel({ label, counts }: { readonly label: string; readonly counts: NavCounts }) {
  const words = navActivityWords(counts);
  return <>{label}{words ? <VisuallyHidden>, {words}</VisuallyHidden> : null}</>;
}

export function ControlNavigation({
  area,
  child,
  collapsed = false,
  mobile = false,
  activity,
  onNavigate,
}: {
  /** Absent on a page outside the areas, for example the account screen. */
  readonly area?: ControlArea;
  readonly child?: ControlChild;
  readonly collapsed?: boolean;
  readonly mobile?: boolean;
  /** Running work from the header indicator's cache. Absent means idle. */
  readonly activity?: NavActivity;
  /** `issue` names the issue behind the badge, so the page opens at it. */
  readonly onNavigate: (area: ControlArea, child?: ControlChild, issue?: string) => void;
}) {
  const open = (nextArea: ControlArea, nextChild: ControlChild | undefined, counts: NavCounts) => {
    onNavigate(nextArea, nextChild, counts.issue);
    if (counts.issue) focusIssue(counts.issue);
  };
  const [expandedArea, setExpandedArea] = useState<ControlArea | null>(() =>
    area && childrenFor(area).length > 0 ? area : null,
  );
  useEffect(() => {
    // Without an area, keep the group that was open.
    if (area) setExpandedArea(childrenFor(area).length > 0 ? area : null);
  }, [area]);

  if (collapsed) {
    return (
      <Stack gap={2} p="xs" className="tantalar-navigation" data-collapsed="true">
        {CONTROL_AREAS.map((item) => {
          const AreaIcon = item.icon;
          const counts = navActivityCounts(activity, item.value);
          const active = hasActivity(counts);
          const name = active ? `${item.label}, ${navActivityWords(counts)}` : item.label;
          const children = childrenFor(item.value).filter((nested) => nested.value !== "notifications");
          const link = (
            <NavLink
              component="button"
              className="tantalar-nav-link tantalar-nav-link--rail"
              data-testid={`control-nav-${item.value}`}
              data-activity={active || undefined}
              aria-label={name}
              title={name}
              leftSection={(
                <span className="tantalar-nav-rail-icon">
                  <AreaIcon className="tantalar-nav-icon" fill="currentColor" aria-hidden="true" />
                  {active ? <span className="tantalar-nav-activity tantalar-nav-activity--rail" data-testid="nav-activity" data-kind={urgentKind(counts)} aria-hidden="true">{urgentKind(counts) === "update" ? <IconArrowUpCircleFill /> : <i />}</span> : null}
                </span>
              )}
              active={area === item.value}
              aria-current={area === item.value && children.length === 0 ? "page" : undefined}
              onClick={children.length === 0 ? () => open(item.value, undefined, counts) : undefined}
            />
          );
          if (children.length === 0) return <Fragment key={item.value}>{link}</Fragment>;
          // On the rail a group opens a list of its pages beside the icon. It never changes the page itself.
          const current = area === item.value ? child ?? defaultControlChild(area) : undefined;
          return (
            <Menu key={item.value} position="right-start" offset={8} width={232} withinPortal>
              <Menu.Target>{link}</Menu.Target>
              <Menu.Dropdown className="tantalar-nav-flyout" data-testid={`control-nav-${item.value}-menu`}>
                <Menu.Label>{item.label}</Menu.Label>
                {children.map((nested) => {
                  const nestedCounts = navActivityCounts(activity, item.value, nested.value);
                  const nestedActive = hasActivity(nestedCounts);
                  const selected = current === nested.value;
                  return (
                    <Menu.Item
                      key={nested.value}
                      className="tantalar-nav-flyout__item"
                      data-testid={`control-nav-${item.value}-${nested.value}`}
                      data-active={selected || undefined}
                      aria-current={selected ? "page" : undefined}
                      title={nestedActive ? `${nested.label}, ${navActivityWords(nestedCounts)}` : undefined}
                      rightSection={nestedActive ? <NavActivityMarks counts={nestedCounts} /> : undefined}
                      onClick={() => open(item.value, nested.value, nestedCounts)}
                    >
                      <NavLabel label={nested.label} counts={nestedCounts} />
                    </Menu.Item>
                  );
                })}
              </Menu.Dropdown>
            </Menu>
          );
        })}
      </Stack>
    );
  }

  return (
    <Stack gap={2} p="xs" className="tantalar-navigation" data-collapsed="false">
      {CONTROL_AREAS.map((item) => {
        const AreaIcon = item.icon;
        const children = childrenFor(item.value).filter((nested) => nested.value !== "notifications");
        const expanded = expandedArea === item.value && children.length > 0;
        const Chevron = expanded ? IconChevronDown : IconChevronRight;
        const childrenId = `control-nav-${item.value}-children`;
        const areaCounts = navActivityCounts(activity, item.value);
        // An open group shows the update on its Updates page only.
        const counts = expanded ? { ...areaCounts, update: false } : areaCounts;
        const active = hasActivity(counts);
        // A group heading shows the most urgent kind only, so its label keeps its width. Its pages
        // show every kind. Every count stays in the name and the title.
        const headingMark = active;
        const chevron = children.length > 0 ? <Chevron aria-hidden="true" width={16} height={16} fill="currentColor" /> : null;
        return (
          <div className="tantalar-nav-group" key={item.value}>
            <div className="tantalar-nav-row">
            <NavLink
              component="button"
              className="tantalar-nav-link"
              data-testid={`control-nav-${item.value}`}
              data-activity={active || undefined}
              label={<NavLabel label={item.label} counts={counts} />}
              leftSection={<AreaIcon className="tantalar-nav-icon" fill="currentColor" aria-hidden="true" />}
              active={area === item.value}
              aria-current={area === item.value && children.length === 0 ? "page" : undefined}
              aria-expanded={children.length > 0 ? expanded : undefined}
              aria-controls={children.length > 0 ? childrenId : undefined}
              title={active ? `${item.label}, ${navActivityWords(counts)}` : undefined}
              rightSection={headingMark || chevron
                ? <span className="tantalar-nav-end">{headingMark ? <NavActivityMarks counts={counts} urgentOnly={children.length > 0} /> : null}{chevron}</span>
                : undefined}
              onClick={() => {
                if (children.length === 0) {
                  open(item.value, undefined, counts);
                  return;
                }
                // A group heading only shows or hides its pages. Each page stays one click away in the list.
                setExpandedArea((current) => current === item.value ? null : item.value);
              }}
            />
            {children.length > 0 ? <NavIssueLink area={item.value} activity={activity} onOpen={(nested, issue) => open(item.value, nested, issue)} /> : null}
            </div>
            {children.length > 0 ? (
              <div className="tantalar-nav-children" id={childrenId} hidden={!expanded}>
                {children.map((nested) => {
                  const nestedCounts = navActivityCounts(activity, item.value, nested.value);
                  const nestedActive = hasActivity(nestedCounts);
                  return (
                  <NavLink
                    key={nested.value}
                    component="button"
                    className="tantalar-nav-link tantalar-nav-link--child"
                    data-testid={`control-nav-${item.value}-${nested.value}`}
                    data-activity={nestedActive || undefined}
                    title={nestedActive ? `${nested.label}, ${navActivityWords(nestedCounts)}` : undefined}
                    label={<NavLabel label={nested.label} counts={nestedCounts} />}
                    rightSection={nestedActive ? <NavActivityMarks counts={nestedCounts} /> : undefined}
                    leftSection={mobile ? undefined : <IconMinus className="tantalar-nav-icon" fill="currentColor" aria-hidden="true" />}
                    active={area === item.value && (child ?? defaultControlChild(area)) === nested.value}
                    aria-current={area === item.value && (child ?? defaultControlChild(area)) === nested.value ? "page" : undefined}
                    onClick={() => open(item.value, nested.value, nestedCounts)}
                  />
                  );
                })}
              </div>
            ) : null}
          </div>
        );
      })}
    </Stack>
  );
}

function People() {
  return <UsersView />;
}

type AuditSection = "log" | "trace" | "mcp";

function Audit({ child, onChildChange }: { readonly child?: ControlChild; readonly onChildChange: (child: AuditSection) => void }) {
  const requested: AuditSection = child === "trace" || child === "mcp" ? child : "log";
  const [active, setActive] = useState<AuditSection>(requested);
  useEffect(() => setActive(requested), [requested]);

  return (
    <Tabs
      value={active}
      onChange={(value) => {
        const next: AuditSection = value === "trace" || value === "mcp" ? value : "log";
        setActive(next);
        onChildChange(next);
      }}
      keepMounted={false}
    >
      <Tabs.List aria-label="Audit views">
        <Tabs.Tab value="log">Audit log</Tabs.Tab>
        <Tabs.Tab value="trace">Trace</Tabs.Tab>
        <Tabs.Tab value="mcp">MCP calls</Tabs.Tab>
      </Tabs.List>
      <Tabs.Panel value="log" pt="md"><AuditView /></Tabs.Panel>
      <Tabs.Panel value="trace" pt="md"><ActivityView /></Tabs.Panel>
      <Tabs.Panel value="mcp" pt="md"><AuditView typePrefix="dev.tantalar.event.mcp.call" /></Tabs.Panel>
    </Tabs>
  );
}

type IntegrationsSectionName = "overview" | "mcp";

function Integrations({
  child,
  onChildChange,
  onOpenAudit,
}: {
  readonly child?: ControlChild;
  readonly onChildChange: (child: IntegrationsSectionName) => void;
  readonly onOpenAudit: () => void;
}) {
  const requested: IntegrationsSectionName = child === "mcp" ? "mcp" : "overview";
  const [active, setActive] = useState<IntegrationsSectionName>(requested);
  useEffect(() => setActive(requested), [requested]);

  return (
    <Tabs
      value={active}
      onChange={(value) => {
        const next: IntegrationsSectionName = value === "mcp" ? "mcp" : "overview";
        setActive(next);
        onChildChange(next);
      }}
      keepMounted={false}
    >
      <Tabs.List aria-label="Integration views">
        <Tabs.Tab value="overview">API and webhooks</Tabs.Tab>
        <Tabs.Tab value="mcp">MCP</Tabs.Tab>
      </Tabs.List>
      <Tabs.Panel value="overview" pt="md">
        <IntegrationsSection onOpenMcp={() => onChildChange("mcp")} />
      </Tabs.Panel>
      <Tabs.Panel value="mcp" pt="md">
        <McpSettings onOpenAudit={onOpenAudit} />
      </Tabs.Panel>
    </Tabs>
  );
}

type SystemSection = "health" | "appearance";

function System({
  adminId,
  child,
  onChildChange,
  onNavigate,
}: {
  readonly adminId: string | null;
  readonly child?: ControlChild;
  readonly onChildChange: (child: SystemSection) => void;
  readonly onNavigate: (area: ControlArea, child?: ControlChild) => void;
}) {
  const requested: SystemSection = child === "appearance" ? "appearance" : "health";
  const [active, setActive] = useState<SystemSection>(requested);
  useEffect(() => setActive(requested), [requested]);

  return (
    <Tabs
      value={active}
      onChange={(value) => {
        const next: SystemSection = value === "appearance" ? "appearance" : "health";
        setActive(next);
        onChildChange(next);
      }}
      keepMounted={false}
    >
      <Tabs.List aria-label="System views">
        <Tabs.Tab value="health">Health</Tabs.Tab>
        <Tabs.Tab value="appearance">Appearance</Tabs.Tab>
      </Tabs.List>
      <Tabs.Panel value="health" pt="md"><SystemHealthDashboard onNavigate={onNavigate} /></Tabs.Panel>
      <Tabs.Panel value="appearance" pt="md">
        <AppearanceSettings adminId={adminId} />
      </Tabs.Panel>
    </Tabs>
  );
}

/** Settings forms read best in a narrower centred column; lists and grids use the wide one. */
function pageWidth(area: ControlArea, child: ControlChild | undefined): "compact" | "narrow" | "wide" {
  if (area === "integrations") return "narrow";
  if (area === "media" && child === "metadata") return "compact";
  // Indexers, Usenet, Torrents, VPN and Downloads share one tab row, so they share the wide column and
  // the title and tabs stay in place between them. The setup tabs cap their own forms at the narrow width.
  if (area === "acquisition" && (child === "quality" || child === "versions" || child === "lists")) return "narrow";
  if (area === "system" && (child === "backups" || child === "jellyfin" || child === "emby" || child === "updates")) return "narrow";
  return "wide";
}

function isAcquisitionSection(value: ControlChild | undefined): value is AcquisitionSection {
  return value === "indexers" || value === "usenet" || value === "torrent" || value === "vpn" || value === "downloads";
}

export function ControlPage({
  area,
  child,
  release,
  manage,
  discoverRequest,
  tab,
  issue,
  record,
  onRecordClose,
  onTabChange,
  matching,
  onMatchingChange,
  adminId,
  managedReleaseTarget,
  onManagedReleaseTargetChange,
  onOpenRelease,
  onNavigate,
  mediaEnabled = true,
  onMediaEnabledChange,
}: {
  readonly area: ControlArea;
  readonly child?: ControlChild;
  readonly release?: ManagedReleaseTarget;
  readonly tab?: ControlTab;
  /** Open issue that the sidebar badge names. */
  readonly issue?: string;
  /** Download, job or run that the address names. */
  readonly record?: ControlRecord;
  /** Leaves the named record and shows the full list. */
  readonly onRecordClose?: () => void;
  readonly onTabChange?: (tab?: ControlTab) => void;
  /** Tab, filter and file of the Matching page, from its address. */
  readonly matching?: MatchingTarget;
  readonly onMatchingChange?: (target?: MatchingTarget) => void;

  /** Full management page of one managed title. */
  readonly manage?: ManagedTitleTarget;
  /** Title to search for when Discover opens. */
  readonly discoverRequest?: { readonly query?: string; readonly kind?: "movie" | "series" };
  readonly adminId: string | null;
  readonly managedReleaseTarget?: ManagedReleaseTarget | null;
  readonly onManagedReleaseTargetChange?: (target: ManagedReleaseTarget | null) => void;
  readonly onOpenRelease?: (target: ManagedReleaseTarget) => void;
  readonly onNavigate: (area: ControlArea, child?: ControlChild) => void;
  readonly mediaEnabled?: boolean;
  readonly onMediaEnabledChange?: (enabled: boolean) => void;
}) {
  const metadata = CONTROL_AREAS.find((item) => item.value === area)!;
  const [actionsTarget, setActionsTarget] = useState<HTMLElement | null>(null);
  if (manage) return <ManagedTitlePage key={`${manage.kind}:${manage.id}`} kind={manage.kind} id={manage.id} section={manage.section} />;
  if (release) return <ReleaseSearchPage key={`${release.kind}:${release.id}:${release.versionId ?? "default"}`} target={release} />;
  const openReleaseTarget = (target: ManagedReleaseTarget) => {
    const next: ManagedReleaseTarget = {
      kind: target.kind,
      id: target.id,
      ...(target.episodeKey ? { episodeKey: target.episodeKey } : {}),
      ...(target.versionId ? { versionId: target.versionId } : {}),
    };
    if (onOpenRelease) {
      onOpenRelease(next);
      return;
    }
    onManagedReleaseTargetChange?.(next);
    onNavigate("media", "managed");
  };
  let content;

  switch (area) {
    case "overview":
      content = <OverviewDashboard onNavigate={onNavigate} />;
      break;
    case "media":
      content = child === "managed"
        ? (
              <ManagedTitlesControl
                releaseTarget={managedReleaseTarget}
                onReleaseTargetOpened={() => onManagedReleaseTargetChange?.(null)}
              />
            )
        : child === "matching"
          ? <MatchingPage target={matching} onTargetChange={onMatchingChange} />
        : child === "libraries"
          ? (
              <Stack gap="lg" className="tantalar-libraries-page">
                <IssuePanel area="libraries" issue={issue} />
                <LibraryManager />
                <LibraryDefaultsSetting />
                <ImportVerificationSetting />
              </Stack>
            )
          : child === "metadata"
            ? <MetadataControl />
            : (
                <DiscoveryView
                  discoverRequest={discoverRequest}
                  onOpenManagedReleases={(target) => {
                    openReleaseTarget(target);
                  }}
                />
              );
      break;
    case "acquisition":
      content = child === "quality" ? <QualityPage /> : child === "versions" ? <VersionProfilesPage /> : child === "lists" ? <FilmListsView /> : (
        <AcquisitionControl
          adminId={adminId}
          issue={issue}
          downloadId={record?.kind === "download" ? record.id : undefined}
          onDownloadClose={onRecordClose}
          downloadTab={tab === "wanted" || tab === "settings" ? tab : "queue"}
          onDownloadTabChange={onTabChange}
          activeSection={isAcquisitionSection(child) ? child : "indexers"}
          onSearchManagedReleases={(target) => {
            openReleaseTarget(target);
          }}
          onSectionChange={(next) => onNavigate("acquisition", next)}
        />
      );
      break;
    case "integrations":
      content = (
        <Integrations
          child={child}
          onChildChange={(next) => onNavigate("integrations", next)}
          onOpenAudit={() => onNavigate("audit", "mcp")}
        />
      );
      break;
    case "jobs":
      content = <><IssuePanel area="jobs" issue={issue} /><JobsPage selectedTab={tab === "recycle" || tab === "runs" ? tab : "schedules"} onTabChange={onTabChange} record={record} onRecordClose={onRecordClose} /></>;
      break;
    case "flows":
      content = <FlowsPage />;
      break;
    case "extensions":
      content = <PluginsView />;
      break;
    case "people":
      content = <People />;
      break;
    case "playback":
      // The Media switch stays outside PlaybackControl, so it works while playback data is unavailable.
      content = (
        <Stack gap="xl">
          <MediaFrontendSettings enabled={mediaEnabled} onChange={onMediaEnabledChange} />
          <PlaybackControl onOpenTrace={() => onNavigate("audit", "trace")} />
        </Stack>
      );
      break;
    case "audit":
      content = <Audit child={child} onChildChange={(next) => onNavigate("audit", next)} />;
      break;
    case "system":
      content = child === "backups" ? <ConfigurationBackup /> : child === "jellyfin" || child === "emby"
        ? <ClientAppsView key={child} protocol={child} />
        : child === "notifications"
        ? <NotificationsPage isAdmin />
        : child === "updates"
        ? <UpdatesPage />
        : <System adminId={adminId} child={child} onChildChange={(next) => onNavigate("system", next)} onNavigate={onNavigate} />;
      break;
  }

  return (
    <Stack gap="lg" data-testid={`control-page-${area}`} className="tantalar-control-page" data-area={area} data-width={pageWidth(area, child)}>
      {area === "overview" || area === "flows" || area === "system" && child === "notifications" ? null : (
        <header className="tantalar-page-heading">
          <Title order={1}>{childrenFor(area).find((item) => item.value === (child ?? defaultControlChild(area)))?.label ?? metadata.label}</Title>
          <div ref={setActionsTarget} className="tantalar-page-heading__actions" />
        </header>
      )}
      <PageActionsTarget.Provider value={actionsTarget}>{content}</PageActionsTarget.Provider>
    </Stack>
  );
}

/** The Media switch lives in Playback; #/admin/system/frontend still opens it. */
function MediaFrontendSettings({ enabled, onChange }: { enabled: boolean; onChange?: (enabled: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice, severity, revision] = useActionFeedback();
  return <section className="tantalar-settings-panel tantalar-settings-panel--playback" aria-labelledby="media-frontend-heading" data-testid="media-frontend-setting">
    <div className="tantalar-settings-toggle">
      <div className="tantalar-settings-toggle__copy">
        <h2 id="media-frontend-heading">Tantalar Media</h2>
        <p className="tantalar-settings-help" id="media-frontend-help">Show Tantalar’s browsing and playback frontend. Control and backend integrations stay available when it is off.</p>
      </div>
      <Switch aria-label="Enable Tantalar Media" aria-describedby="media-frontend-help" checked={enabled} disabled={busy}
        onChange={event => {
          const next = event.currentTarget.checked;
          setBusy(true);
          void api.onboardPreferences({ mediaEnabled: next }).then(state => { onChange?.(state.mediaEnabled); setNotice(state.mediaEnabled ? "Tantalar Media enabled." : "Tantalar Media disabled."); })
            .catch((error: Error) => setNotice(error.message, "error")).finally(() => setBusy(false));
        }} />
    </div>
    <ActionNotice message={notice} title="Tantalar Media" severity={severity} revision={revision} />
  </section>;
}
