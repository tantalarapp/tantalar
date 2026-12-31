import { useQuery } from "@tanstack/react-query";
import { Button, MultiSelect, Stack, Text, type MultiSelectProps } from "@mantine/core";
import { api } from "../api";

export function MovieVersionSelect({ value, change, disabled = false, inputWrapperOrder }: {
  value: readonly string[]; change: (value: string[]) => void; disabled?: boolean; inputWrapperOrder?: MultiSelectProps["inputWrapperOrder"];
}) {
  const profiles = useQuery({ queryKey: ["version-profiles", "all"], queryFn: ({ signal }) => api.versionProfiles(signal), retry: false });
  return <Stack gap="xs">
    <MultiSelect label="Wanted versions" description="Removed versions keep their files and jobs. Future searches stop for those versions."
      inputWrapperOrder={inputWrapperOrder} value={[...value]} onChange={change} disabled={disabled || !profiles.data} searchable
      data={(profiles.data?.profiles ?? [{ id: "default", name: "Default" }]).map(profile => ({ value: profile.id, label: profile.name }))}
      error={value.length === 0 ? "Select at least one version." : undefined} />
    {profiles.isPending ? <Text size="sm" role="status">Loading version profiles…</Text> : null}
    {profiles.isError ? <Text role="alert" c="var(--tantalar-color-danger)">Version profiles are unavailable. <Button type="button" variant="subtle" onClick={() => void profiles.refetch()}>Retry profiles</Button></Text> : null}
  </Stack>;
}
