import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Popover } from "@mantine/core";
import { IconCaptionsBubble, IconCheckmark, IconChevronLeft, IconGearshape, IconInfoCircle, IconXmark } from "symbols-react";

export interface PlayerSetting {
  id: string;
  label: string;
  value: string;
  /** Also the accessible name of the row, so it stays text. `valueContent` can show it with tags. */
  valueLabel: string;
  valueContent?: ReactNode;
  /** Optional short explanation shown above the submenu options. */
  note?: string;
  /** `detail` is a second line, for example the format of a file. */
  options: readonly { value: string; label: ReactNode; detail?: ReactNode }[];
  disabled?: boolean;
  onSelect: (value: string) => void;
}

export function PlayerSettingsMenu({ settings, autoplay, opened, onChange }: {
  settings: readonly PlayerSetting[];
  autoplay?: { checked: boolean; onChange: (value: boolean) => void };
  opened: boolean;
  onChange: (value: boolean) => void;
}) {
  const target = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [level, setLevel] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const parentRow = useRef(0);
  const current = settings.find(setting => setting.id === level);
  useLayoutEffect(() => {
    if (opened) menu.current?.querySelectorAll<HTMLElement>("[data-menu-item]")[cursor]?.focus();
    else { setLevel(null); setCursor(0); parentRow.current = 0; }
  }, [opened, level, cursor]);
  const close = () => {
    onChange(false); setLevel(null); setCursor(0); target.current?.focus();
  };
  const back = () => { setLevel(null); setCursor(parentRow.current); };
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      event.preventDefault(); event.stopPropagation(); close(); return;
    }
    if (event.key === "ArrowLeft" && level) {
      event.preventDefault(); event.stopPropagation(); back(); return;
    }
    if (event.key === "ArrowRight" && !level && cursor < settings.length) {
      event.preventDefault(); event.stopPropagation();
      menu.current?.querySelectorAll<HTMLElement>("[data-menu-item]")[cursor]?.click();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation();
      if (level) back(); else close();
      return;
    }
    const items = Array.from(menu.current?.querySelectorAll<HTMLElement>("[data-menu-item]") ?? []);
    let next = cursor;
    if (event.key === "ArrowDown") next = (cursor + 1) % items.length;
    else if (event.key === "ArrowUp") next = (cursor - 1 + items.length) % items.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else return;
    event.preventDefault(); event.stopPropagation(); items[next]?.focus();
  };
  return <Popover opened={opened} onChange={value => { if (value) onChange(true); else close(); }}
    withinPortal={false} position="top-end" offset={0} width="auto" trapFocus returnFocus={false}
    closeOnEscape={false} transitionProps={{ duration: 0 }} withRoles={false}>
    <Popover.Target><button type="button" ref={target} className="tantalar-player__button" aria-label="Settings"
      aria-haspopup="menu" aria-expanded={opened} onClick={() => opened ? close() : onChange(true)}
      onKeyDown={event => { if (event.key === "ArrowDown") { event.preventDefault(); onChange(true); } }}>
      <IconGearshape aria-hidden="true" />
    </button></Popover.Target>
    <Popover.Dropdown className="tantalar-player__panel" role="menu" aria-label={current ? `${current.label} options` : "Playback settings"}
      ref={menu} onKeyDown={keys}>
      {current ? <>
        <button type="button" role="menuitem" data-menu-item tabIndex={cursor === 0 ? 0 : -1}
          className="tantalar-player__menu-row" onFocus={() => setCursor(0)} onClick={back} aria-label="Back to settings">
          <IconChevronLeft aria-hidden="true" /><span>Back</span>
        </button>
        <h2 role="presentation" aria-hidden="true" className="tantalar-player__panel-title">{current.label}</h2>
        {current.note ? <p className="tantalar-player__menu-note">{current.note}</p> : null}
        {current.options.map((option, index) => <button key={option.value} type="button" role="menuitemradio"
          value={option.value} data-menu-item tabIndex={cursor === index + 1 ? 0 : -1}
          aria-checked={current.value === option.value} aria-disabled={current.disabled || undefined}
          className="tantalar-player__menu-row" onFocus={() => setCursor(index + 1)}
          onClick={() => { if (!current.disabled) { current.onSelect(option.value); close(); } }}>
          <span>{option.label}{option.detail ? <> <span className="tantalar-player__menu-detail">{option.detail}</span></> : null}</span><span className="tantalar-player__menu-check">
            {current.value === option.value ? <IconCheckmark aria-hidden="true" /> : null}
          </span>
        </button>)}
      </> : <>
        <h2 role="presentation" aria-hidden="true" className="tantalar-player__panel-title">Settings</h2>
        {settings.map((setting, index) => <button key={setting.id} type="button" role="menuitem" data-menu-item
          tabIndex={cursor === index ? 0 : -1} aria-label={`${setting.label}: ${setting.valueLabel}`}
          aria-disabled={setting.disabled || undefined} className="tantalar-player__menu-row" title={setting.valueLabel}
          onFocus={() => setCursor(index)} onClick={() => {
            if (!setting.disabled) { parentRow.current = index; setLevel(setting.id); setCursor(0); }
          }}>
          <span>{setting.label}</span><span className="tantalar-player__menu-value">{setting.valueContent ?? setting.valueLabel}</span>
        </button>)}
        {autoplay ? <button type="button" role="menuitemcheckbox" data-menu-item aria-checked={autoplay.checked}
          aria-label="Autoplay next" className="tantalar-player__menu-row"
          tabIndex={cursor === settings.length ? 0 : -1} onFocus={() => setCursor(settings.length)}
          onClick={() => autoplay.onChange(!autoplay.checked)}>
          <span>Autoplay next</span><span className="tantalar-player__switch" data-checked={autoplay.checked} aria-hidden="true"><span /></span>
        </button> : null}
      </>}
    </Popover.Dropdown>
  </Popover>;
}

export interface SubtitleOption {
  value: string;
  label: string;
  /** Quiet second column, for example the format or "Not supported". */
  detail?: string;
  disabled?: boolean;
}

export interface SubtitleMenuProps {
  value: string;
  options: readonly SubtitleOption[];
  disabled: boolean;
  onSelect: (value: string) => void;
  /** A subtitle file from this device. Absent when the browser cannot read files. */
  onOpenFile?: (file: File) => void;
}

/** The captions button opens its own menu: Off, each track, and a file from this device. */
export function SubtitleMenu({ value, options, disabled, onSelect, onOpenFile, opened, onChange }: SubtitleMenuProps & {
  opened: boolean;
  onChange: (value: boolean) => void;
}) {
  const target = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [cursor, setCursor] = useState(0);
  useLayoutEffect(() => {
    if (!opened) return;
    const items = Array.from(menu.current?.querySelectorAll<HTMLElement>("[data-menu-item]") ?? []);
    const checked = items.findIndex(item => item.getAttribute("aria-checked") === "true");
    setCursor(Math.max(0, checked));
    items[Math.max(0, checked)]?.focus();
  }, [opened]);
  const close = () => { onChange(false); target.current?.focus(); };
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab" || event.key === "Escape") {
      event.preventDefault(); event.stopPropagation(); close(); return;
    }
    const items = Array.from(menu.current?.querySelectorAll<HTMLElement>("[data-menu-item]") ?? []);
    let next = cursor;
    if (event.key === "ArrowDown") next = (cursor + 1) % items.length;
    else if (event.key === "ArrowUp") next = (cursor - 1 + items.length) % items.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else return;
    event.preventDefault(); event.stopPropagation(); items[next]?.focus();
  };
  const active = options.find(option => option.value === value && value !== "");
  return <Popover opened={opened} onChange={next => { if (next) onChange(true); else close(); }}
    withinPortal={false} position="top-end" offset={0} width="auto" trapFocus returnFocus={false}
    closeOnEscape={false} transitionProps={{ duration: 0 }} withRoles={false}>
    <Popover.Target><button type="button" ref={target} className="tantalar-player__button" aria-label="Subtitles"
      aria-haspopup="menu" aria-expanded={opened} data-active={Boolean(active)} disabled={disabled}
      title={active ? `Subtitles: ${active.label}` : "Subtitles: Off"}
      onClick={() => opened ? close() : onChange(true)}
      onKeyDown={event => { if (event.key === "ArrowDown") { event.preventDefault(); onChange(true); } }}>
      <IconCaptionsBubble aria-hidden="true" />
    </button></Popover.Target>
    <Popover.Dropdown className="tantalar-player__panel" role="menu" aria-label="Subtitles options" ref={menu} onKeyDown={keys}>
      <h2 role="presentation" aria-hidden="true" className="tantalar-player__panel-title">Subtitles</h2>
      {options.map((option, index) => <button key={option.value} type="button" role="menuitemradio" value={option.value}
        data-menu-item tabIndex={cursor === index ? 0 : -1} aria-checked={option.value === value}
        aria-disabled={option.disabled || undefined} className="tantalar-player__menu-row"
        onFocus={() => setCursor(index)}
        onClick={() => { onSelect(option.value); if (!option.disabled) close(); }}>
        <span className="tantalar-player__menu-label">{option.label}</span>
        <span className="tantalar-player__menu-trail">
          {option.detail ? <span className="tantalar-player__menu-value">{option.detail}</span> : null}
          <span className="tantalar-player__menu-check">{option.value === value ? <IconCheckmark aria-hidden="true" /> : null}</span>
        </span>
      </button>)}
      {onOpenFile ? <>
        <div className="tantalar-player__menu-divider" role="separator" />
        <button type="button" role="menuitem" data-menu-item tabIndex={cursor === options.length ? 0 : -1}
          className="tantalar-player__menu-row" onFocus={() => setCursor(options.length)} onClick={() => file.current?.click()}>
          <span>Open subtitle file…</span><span className="tantalar-player__menu-value">SRT or VTT</span>
        </button>
        <input ref={file} type="file" hidden tabIndex={-1} aria-label="Subtitle file" accept=".srt,.vtt,text/vtt,application/x-subrip"
          onChange={event => {
            const chosen = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (chosen) { onOpenFile(chosen); close(); }
          }} />
      </> : null}
    </Popover.Dropdown>
  </Popover>;
}

export interface InfoRow { label: string; value: ReactNode }

/** Live figures for the info panel. They refresh once a second while the panel is open. */
function LiveStats({ read }: { read: () => readonly InfoRow[] }) {
  const reader = useRef(read);
  useLayoutEffect(() => { reader.current = read; });
  const [rows, setRows] = useState(read);
  useEffect(() => {
    const timer = window.setInterval(() => setRows(reader.current()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <>{rows.map(row => <div key={row.label}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}</>;
}

const shortcuts = [
  ["Play / pause", ["Space", "K"]], ["Back 10 seconds", ["J", "←"]],
  ["Forward 10 seconds", ["L", "→"]], ["Previous", ["Shift+P"]], ["Next", ["Shift+N"]],
  ["Skip intro / credits", ["S"]], ["Mute / unmute", ["M"]], ["Subtitles on / off", ["C"]],
  ["Fullscreen", ["F"]], ["Keyboard shortcuts", ["?"]], ["Close panel", ["Esc"]],
] as const;

export function PlayerInfo({ panel, onChange, rows, reason, stats }: {
  panel: "info" | "help" | null;
  onChange: (value: "info" | "help" | null) => void;
  rows: readonly InfoRow[];
  reason: string;
  stats?: () => readonly InfoRow[];
}) {
  const target = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const previousPanel = useRef(panel);
  useLayoutEffect(() => {
    if (panel === "help") closeButton.current?.focus();
    else if (panel === null && previousPanel.current !== null) target.current?.focus();
    previousPanel.current = panel;
  }, [panel]);
  const close = () => onChange(null);
  return <Popover opened={panel !== null} onChange={value => value ? onChange("info") : close()}
    withinPortal={false} position="top-end" offset={0} width="auto" trapFocus returnFocus={false}
    transitionProps={{ duration: 0 }} withRoles={false}>
    <Popover.Target><button type="button" ref={target} className="tantalar-player__button" aria-label="Info"
      aria-haspopup="dialog" aria-expanded={panel !== null} onClick={() => panel ? close() : onChange("info")}>
      <IconInfoCircle aria-hidden="true" />
    </button></Popover.Target>
    <Popover.Dropdown className={`tantalar-player__panel${panel === "help" ? "" : " tantalar-player__panel--stats"}`} role="dialog"
      aria-label={panel === "help" ? "Keyboard shortcuts" : "Stats for nerds"}>
      <div className="tantalar-player__panel-header">
        <h2 className="tantalar-player__panel-title">{panel === "help" ? "Keyboard shortcuts" : "Stats for nerds"}</h2>
        <button type="button" className="tantalar-player__button" ref={closeButton} aria-label="Close panel" data-autofocus onClick={close}><IconXmark aria-hidden="true" /></button>
      </div>
      {panel === "help" ? <dl className="tantalar-player__shortcuts">
        {shortcuts.map(([label, keys]) => <div key={label}><dt>{label}</dt><dd>{keys.map(key => <kbd key={key}>{key}</kbd>)}</dd></div>)}
      </dl> : <>
        <dl className="tantalar-player__info">
          {rows.map(row => <div key={row.label}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}
          {stats ? <LiveStats read={stats} /> : null}
        </dl>
        <p className="tantalar-player__reason">{reason}</p>
        <button type="button" className="tantalar-player__menu-row" onClick={() => onChange("help")}>Keyboard shortcuts</button>
      </>}
    </Popover.Dropdown>
  </Popover>;
}
