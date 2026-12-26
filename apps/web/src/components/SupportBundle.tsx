import { useState } from "react";
import { Button, Group, Text, Title } from "@mantine/core";
import { api } from "../api";
import { ActionNotice, useActionFeedback } from "./ActionNotice";

const TITLE = "Support bundle";

/** Downloads one file for a problem report. The server removes the private values. */
export function SupportBundle() {
  const [busy, setBusy] = useState(false);
  const [note, setNote, severity, revision] = useActionFeedback();

  const download = async (includeMediaNames: boolean) => {
    setNote(null);
    setBusy(true);
    try {
      const { bundle } = await api.supportBundle(includeMediaNames);
      const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "tantalar-support-bundle.json";
      link.click();
      URL.revokeObjectURL(url);
      setNote("The support bundle was downloaded.");
    } catch (error) {
      setNote((error as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="health-support" aria-labelledby="support-bundle-heading">
      <Title order={3} id="support-bundle-heading">{TITLE}</Title>
      <Text size="xs" c="var(--tantalar-color-text-dimmed)">
        One file for a problem report, with versions, plugin states and recent events. Passwords and keys are always removed.
        Titles and folder names are removed too, unless you include them.
      </Text>
      <Group gap="xs">
        <Button variant="default" size="xs" disabled={busy} onClick={() => void download(false)}>Download support bundle</Button>
        <Button variant="subtle" size="xs" disabled={busy} onClick={() => void download(true)}>Download with titles and folders</Button>
      </Group>
      <ActionNotice message={note} title={TITLE} severity={severity} revision={revision} />
    </section>
  );
}
