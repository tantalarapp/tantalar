import { Group, Text, Title } from "@mantine/core";
import type { PlaybackAdminSnapshot, PlaybackGpu } from "../api";
import { StatusIndicator, type StatusTone } from "../components/StatusIndicator";

const encoderNames: Record<string, string> = {
  h264_nvenc: "NVENC", h264_qsv: "Quick Sync", h264_vaapi: "VAAPI", h264_videotoolbox: "VideoToolbox",
};

function gpuStatus({ gpu, policy, probe, sessions }: PlaybackAdminSnapshot): { text: string; tone: StatusTone } {
  const running = new Set(sessions.flatMap(session =>
    session.workerAlive && session.videoEncoder && encoderNames[session.videoEncoder] ? [encoderNames[session.videoEncoder]] : []));
  if (running.size) return { text: `${[...running].join(", ")} active`, tone: "success" };
  if (policy.hardwareAcceleration === "software") return { text: "Software only", tone: "neutral" };
  if (!probe.available) return { text: "FFmpeg unavailable", tone: "danger" };
  if (gpu?.hardwareEncoder) return { text: `${encoderNames[gpu.hardwareEncoder] ?? gpu.hardwareEncoder} ready`, tone: "success" };
  return { text: "No verified GPU encoder", tone: "neutral" };
}

const percent = (value: number | null) => value === null ? "Unavailable" : `${value}%`;

function LoadChart({ device }: { device: PlaybackGpu }) {
  const { history, utilization } = device;
  const last = history.at(-1)?.at ?? 0;
  let previous: number | undefined;
  const path = history.map(({ at, value }) => {
    if (value === null) {
      previous = undefined;
      return "";
    }
    const join = previous !== undefined && at - previous <= 5_000;
    previous = at;
    const point = `${600 - (last - at) / 100} ${100 - value}`;
    // The zero-length line makes a reading between two gaps visible as a dot.
    return join ? `L${point}` : `M${point}h0`;
  }).join(" ");
  const peak = Math.max(utilization ?? 0, ...history.map(point => point.value ?? 0));
  return <div className="gpu-load">
    <div className="gpu-reading"><span>GPU utilisation</span><strong>{percent(utilization)}</strong></div>
    <div className="gpu-plot" role="img" aria-label={`GPU ${device.index}, ${device.name}. GPU utilisation over the last minute. Current ${percent(utilization)}. Peak ${peak}%.`}>
      <span>100%</span><span>50%</span><span>0%</span>
      <svg viewBox="0 0 600 100" preserveAspectRatio="none" aria-hidden="true">
        <path d="M0 0H600 M0 50H600 M0 100H600" className="gpu-grid" vectorEffect="non-scaling-stroke" />
        <path d={path} vectorEffect="non-scaling-stroke" />
      </svg>
      {utilization !== null && <i style={{ top: `${100 - utilization}%` }} />}
    </div>
    <div className="gpu-axis" aria-hidden="true"><span>60s ago</span><span>30s ago</span><span>Now</span></div>
  </div>;
}

export function GpuMonitor({ snapshot }: { snapshot: PlaybackAdminSnapshot }) {
  const status = gpuStatus(snapshot);
  const devices = snapshot.gpu?.devices ?? [];
  return <section className="playback-section gpu-monitor" aria-labelledby="gpu-heading">
    <Group gap="sm" align="center">
      <Title order={3} id="gpu-heading">GPU acceleration</Title>
      <StatusIndicator tone={status.tone}>{status.text}</StatusIndicator>
    </Group>
    {devices.length === 0 && <Text mt="xs" size="sm" c="dimmed">GPU readings unavailable. Device monitoring requires access to nvidia-smi.</Text>}
    {devices.map(device => {
      const { usedMiB, totalMiB } = device;
      const measured = usedMiB !== null && totalMiB !== null;
      return <div className="gpu-device" key={device.index}>
        <div className="gpu-device-name">{devices.length > 1 && `GPU ${device.index} · `}{device.name} <span>All processes</span></div>
        <div className="gpu-metrics">
          {device.utilization === null && !device.history.some(point => point.value !== null) ? <div className="gpu-reading">GPU utilisation unavailable</div> : <LoadChart device={device} />}
          <div className="gpu-details">
            <div className="gpu-reading"><span>VRAM</span><strong>{measured ? `${usedMiB.toLocaleString()} / ${totalMiB.toLocaleString()} MiB` : "Unavailable"}</strong></div>
            {measured && <div role="meter" aria-label={`VRAM used on GPU ${device.index}, ${device.name}`} aria-valuenow={usedMiB} aria-valuemin={0} aria-valuemax={totalMiB}
              aria-valuetext={`${usedMiB} of ${totalMiB} MiB`} className="gpu-meter">
              <div style={{ width: `${100 * usedMiB / totalMiB}%` }} />
            </div>}
            <div className="gpu-reading"><span>Video encoding</span><strong>{percent(device.encoder)}</strong></div>
            <div className="gpu-reading"><span>Video decoding</span><strong>{percent(device.decoder)}</strong></div>
          </div>
        </div>
      </div>;
    })}
  </section>;
}
