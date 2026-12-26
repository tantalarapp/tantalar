import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Button, Group, Paper, Switch, Text, Title } from "@mantine/core";
import { api } from "../api";
import { ActionNotice, useActionFeedback } from "./ActionNotice";

const KEY = ["settings", "import-verification"] as const;

/** Administrator opt-in for a full read-back check after each import copy. */
export function ImportVerificationSetting() {
  const qc = useQueryClient();
  const setting = useQuery({ queryKey: KEY, queryFn: api.importVerification, retry: false });
  const [saving, setSaving] = useState(false);
  const [note, setNote, severity, revision] = useActionFeedback();

  const save = async (strict: boolean) => {
    setSaving(true);
    try {
      const saved = await api.saveImportVerification(strict);
      // A refetch that started before the save must not replace the saved value.
      await qc.cancelQueries({ queryKey: KEY });
      qc.setQueryData(KEY, saved);
      setNote(strict ? "Imports now read each copy back before they finish." : "Imports no longer read each copy back.");
    } catch (err) {
      setNote(`Not saved: ${(err as Error).message}`, "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Paper withBorder p="md" className="tantalar-task-width" data-testid="import-verification">
      <Title order={5}>Copy verification</Title>
      {setting.isError ? (
        <Alert role="alert" color="red" mt="sm" title="Copy verification is unavailable">
          <Group gap="sm">
            <Text size="sm">{(setting.error as Error).message}</Text>
            <Button variant="light" size="xs" onClick={() => void setting.refetch()}>Retry</Button>
          </Group>
        </Alert>
      ) : (
        <Switch
          mt="sm"
          label="Read each copy back before the import finishes"
          description="Tantalar reads the whole new file again and compares its checksum with the source. A 50 GB film needs another 50 GB of reads, which can add many minutes on network storage. Leave this off unless you suspect that your storage damages files."
          checked={setting.data?.strict ?? false}
          disabled={setting.isPending || saving}
          onChange={(event) => void save(event.currentTarget.checked)}
          styles={{ description: { maxWidth: "65ch" } }}
        />
      )}
      <ActionNotice message={note} title="Copy verification" severity={severity} revision={revision} />
    </Paper>
  );
}
