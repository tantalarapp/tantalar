import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button, Group, Switch, Text, VisuallyHidden } from "@mantine/core";
import {
  previewWireguardProfile,
  WIREGUARD_PREVIEW_MAX_BYTES,
  type WireguardPreviewField,
  type WireguardPreviewIssue,
  type WireguardProfilePreview,
} from "@tantalar/contracts";
import { api } from "../api";
import "./vpn-profile-preview.css";

const FIELD_LABEL: Readonly<Record<WireguardPreviewField, string>> = {
  PrivateKey: "Private key",
  Address: "Address",
  DNS: "DNS",
  MTU: "MTU",
  PublicKey: "Peer public key",
  PresharedKey: "Preshared key",
  Endpoint: "Endpoint",
  AllowedIPs: "AllowedIPs",
  PersistentKeepalive: "PersistentKeepalive",
};

/** Fixed text for each issue code. No text from the file reaches the page. */
function issueText(issue: WireguardPreviewIssue): string {
  switch (issue.code) {
    case "too-large": return "The file is larger than 64 KiB.";
    case "not-text": return "The file is not a text WireGuard profile.";
    case "interface-count": return "The file needs one [Interface] section.";
    case "section-order": return "Move [Interface] before [Peer].";
    case "ipv6-dns": return "Use IPv4 DNS or add an IPv6 address and the ::/0 route.";
    case "peer-count": return "The file needs exactly one [Peer] section.";
    case "unsupported-setting": return "The file has settings that Tantalar does not accept, such as scripts or routing rules.";
    case "malformed-line": return "Some lines are not in the form Name = value.";
    case "split-tunnel": return "AllowedIPs must be 0.0.0.0/0, and optionally ::/0, for a full tunnel.";
    case "no-ipv4-address": return "Address needs an IPv4 address.";
    case "invalid-value": return `${FIELD_LABEL[issue.field]} has a value the preview cannot display.`;
    case "duplicate-setting": return `${FIELD_LABEL[issue.field]} appears more than once.`;
    case "missing-required": return `${FIELD_LABEL[issue.field]} is missing.`;
  }
}

function Concealable({ revealed, children }: { readonly revealed: boolean; readonly children: ReactNode }) {
  return (
    <span className="tantalar-vpn-preview__value" data-concealed={revealed ? undefined : "true"}>
      <span aria-hidden={revealed ? undefined : true}>{children}</span>
      {revealed ? null : <VisuallyHidden>Hidden</VisuallyHidden>}
    </span>
  );
}

/** One entry per line, so an address never breaks inside its digits. */
function Entries({ values }: { readonly values: readonly string[] }) {
  return <>{values.map((value, index) => <span key={index} className="tantalar-vpn-preview__entry">{value}</span>)}</>;
}

interface FactsProps {
  readonly title: string;
  readonly detail?: string;
  readonly preview: WireguardProfilePreview;
  readonly revealed: boolean;
  readonly onRevealedChange: (revealed: boolean) => void;
}

/** The allowlisted settings. Endpoint, addresses and DNS are blurred until the person shows them. */
function PreviewFacts({ title, detail, preview, revealed, onRevealedChange }: FactsProps) {
  const headingId = useId();
  const none = <Text span size="sm" c="dimmed">Not set</Text>;
  return (
    <section className="tantalar-vpn-preview" aria-labelledby={headingId}>
      <Group justify="space-between" align="center" wrap="wrap" gap="xs">
        <div>
          <Text size="sm" fw={600} id={headingId}>{title}</Text>
          {detail ? <Text size="xs" c="dimmed">{detail}</Text> : null}
        </div>
        <Switch
          size="sm"
          label="Show values"
          checked={revealed}
          onChange={event => onRevealedChange(event.currentTarget.checked)}
          className="tantalar-vpn-preview__toggle"
        />
      </Group>
      {preview.issues.length > 0 ? (
        <div className="tantalar-vpn-preview__issues" role="alert">
          <Text size="sm" fw={600} c="var(--tantalar-color-danger)">Check these settings before connecting</Text>
          <ul>
            {preview.issues.map(issue => {
              const text = issueText(issue);
              return <li key={text}>{text}</li>;
            })}
          </ul>
        </div>
      ) : null}
      <dl className="tantalar-vpn-preview__facts">
        <div>
          <dt>Endpoint</dt>
          <dd>{preview.endpoint ? <Concealable revealed={revealed}>{preview.endpoint.host.includes(":") ? `[${preview.endpoint.host}]` : preview.endpoint.host}:{preview.endpoint.port}</Concealable> : none}</dd>
        </div>
        <div>
          <dt>Address</dt>
          <dd>{preview.addresses.length ? <Concealable revealed={revealed}><Entries values={preview.addresses} /></Concealable> : none}</dd>
        </div>
        <div>
          <dt>DNS</dt>
          <dd>{preview.dns.length ? <Concealable revealed={revealed}><Entries values={preview.dns} /></Concealable> : none}</dd>
        </div>
        <div>
          <dt>AllowedIPs</dt>
          <dd>{preview.allowedIps.length ? <Concealable revealed={revealed}><Entries values={preview.allowedIps} /></Concealable> : none}</dd>
        </div>
        <div>
          <dt>MTU</dt>
          <dd>{preview.mtu ?? "1420 (default)"}</dd>
        </div>
        <div className="tantalar-vpn-preview__keys">
          <dt>Keys</dt>
          <dd>
            {preview.privateKey ? "Private key present" : "No private key"}
            {preview.presharedKey ? ", preshared key present" : ""}
            <Text span size="xs" c="dimmed" display="block">Keys are never shown</Text>
          </dd>
        </div>
      </dl>
      {preview.hiddenLines > 0 ? (
        <Text size="xs" c="dimmed" mt="sm">
          {preview.hiddenLines === 1 ? "1 other line is not shown" : `${preview.hiddenLines} other lines are not shown`} (comments or settings outside this preview)
        </Text>
      ) : null}
    </section>
  );
}

type FileState =
  | { readonly file: File; readonly preview: WireguardProfilePreview }
  | { readonly file: File; readonly error: string };

/**
 * Preview of a newly chosen file, parsed in the browser only. The file text
 * is not kept in state; only the allowlisted summary is. A new file resets
 * the values to blurred, and a slow read of an older file is ignored.
 */
export function VpnFilePreview({ file }: { readonly file: File | null }) {
  const [state, setState] = useState<FileState | null>(null);
  const [revealed, setRevealed] = useState(false);
  useEffect(() => {
    setRevealed(false);
    setState(null);
    if (!file) return;
    if (file.size > WIREGUARD_PREVIEW_MAX_BYTES) { setState({ file, error: "Choose a WireGuard file smaller than 64 KiB." }); return; }
    let current = true;
    file.text().then(
      text => { if (current) setState({ file, preview: previewWireguardProfile(text) }); },
      () => { if (current) setState({ file, error: "Could not read this file. Choose it again." }); },
    );
    return () => { current = false; };
  }, [file]);

  if (!file) return null;
  if (!state || state.file !== file) return <Text size="sm" c="dimmed" role="status">Reading file…</Text>;
  if ("error" in state) return <Text size="sm" c="var(--tantalar-color-danger)" role="alert">{state.error}</Text>;
  return (
    <PreviewFacts
      title="File preview"
      detail="Check the values before you connect. Nothing is sent until you connect."
      preview={state.preview}
      revealed={revealed}
      onRevealedChange={setRevealed}
    />
  );
}

type SavedState =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly source: "active" | "latest"; readonly preview: WireguardProfilePreview };

/**
 * On-demand preview of the saved shared profile. The server chooses the
 * profile; `profileKey` only tells this view when the saved profile changed,
 * so it can close, blur and drop a reply that is still on its way.
 */
export function VpnSavedProfilePreview({ profileKey }: { readonly profileKey: string }) {
  const [state, setState] = useState<SavedState | null>(null);
  const [revealed, setRevealed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const regionId = useId();

  useEffect(() => {
    request.current?.abort();
    request.current = null;
    setState(null);
    setRevealed(false);
  }, [profileKey]);
  useEffect(() => () => request.current?.abort(), []);

  const show = async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setRevealed(false);
    setState({ kind: "loading" });
    try {
      const result = await api.vpnProfilePreview(controller.signal);
      if (request.current === controller) setState({ kind: "ready", source: result.source, preview: result.preview });
    } catch (error) {
      if (request.current === controller) setState({ kind: "error", message: (error as Error).message || "Could not preview the saved WireGuard profile." });
    }
  };
  const hide = () => {
    request.current?.abort();
    request.current = null;
    setState(null);
    setRevealed(false);
  };

  const open = state !== null;
  return (
    <div className="tantalar-vpn-preview__saved">
      <Button
        variant="default"
        size="compact-sm"
        aria-expanded={open}
        aria-controls={open ? regionId : undefined}
        onClick={() => (open ? hide() : void show())}
      >
        {open ? "Hide saved profile" : "Preview saved profile"}
      </Button>
      {open ? (
        <div id={regionId} className="tantalar-vpn-preview__saved-body">
          {state.kind === "loading" ? <Text size="sm" c="dimmed" role="status">Loading saved profile…</Text> : null}
          {state.kind === "error" ? <Text size="sm" c="var(--tantalar-color-danger)" role="alert">{state.message}</Text> : null}
          {state.kind === "ready" ? (
            <PreviewFacts
              title="Saved profile"
              detail={state.source === "active" ? "Protected downloads use this profile." : "The saved profile for the next connection. No download client uses it now."}
              preview={state.preview}
              revealed={revealed}
              onRevealedChange={setRevealed}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
