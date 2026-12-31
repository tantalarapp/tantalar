import { useEffect, useState } from "react";
import { Text } from "@mantine/core";
import { UPDATES_HREF, useUpdates } from "./updates-model";

interface VersionResponse {
  readonly label?: string;
  readonly version?: string;
}

/** The installed version. In Control it becomes a link when a newer version is ready. */
export function ProductVersion({ checkUpdates = false }: { checkUpdates?: boolean }) {
  const [version, setVersion] = useState<VersionResponse | null>(null);
  const available = useUpdates(checkUpdates).data?.available;

  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/v1/version", { signal: controller.signal })
      .then((response) => response.ok ? response.json() as Promise<VersionResponse> : null)
      .then((value) => setVersion(value))
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  if (checkUpdates && available) {
    const title = available.version !== available.label
      ? `Tantalar ${available.label} (${available.version})`
      : `Tantalar ${available.label}`;
    return <a className="tantalar-version tantalar-version--update" href={UPDATES_HREF} title={title}>Update available</a>;
  }
  if (!version?.label) return null;
  return (
    <Text className="tantalar-version" size="xs" title={version.version ?? version.label} data-version={version.version ?? version.label}>
      {version.label}
    </Text>
  );
}
