import { useEffect, useState } from "react";
import { Text } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { UPDATES_HREF, useUpdates } from "./updates-model";

interface VersionResponse {
  readonly label?: string;
  readonly version?: string;
}

/** "0.4.2 alpha.20300102.1234" as "0.4.2 · 1234": the version and the build number, for a narrow header. */
export const shortVersion = (label: string) => label.replace(/^(\S+) .*\.(\d+)$/, "$1 · $2");

/** The installed version. In Control a link follows it when a newer version is ready. */
export function ProductVersion({ checkUpdates = false }: { checkUpdates?: boolean }) {
  const [version, setVersion] = useState<VersionResponse | null>(null);
  const narrow = useMediaQuery("(max-width: 61.99em)", false, { getInitialValueInEffect: false });
  const available = useUpdates(checkUpdates).data?.available;

  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/v1/version", { signal: controller.signal })
      .then((response) => response.ok ? response.json() as Promise<VersionResponse> : null)
      .then((value) => setVersion(value))
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  const label = version?.label;
  if (!label && !(checkUpdates && available)) return null;
  return (
    <div className="tantalar-versions">
      {label ? (
        <Text className="tantalar-version" size="xs" title={version.version ?? label} data-version={version.version ?? label}>
          {narrow ? shortVersion(label) : label}
        </Text>
      ) : null}
      {checkUpdates && available ? (
        <a
          className="tantalar-version tantalar-version--update"
          href={UPDATES_HREF}
          title={available.version !== available.label ? `Tantalar ${available.label} (${available.version})` : `Tantalar ${available.label}`}
        >Update available</a>
      ) : null}
    </div>
  );
}
