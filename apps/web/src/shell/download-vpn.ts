import type { VpnStatus } from "../api";

/** Older VPN managers publish bindings without the per-client health list. */
export function downloadVpnState(status: VpnStatus | undefined, clientId: string) {
  if (!status) return "unknown";
  const client = status.clients?.find(item => item.clientId === clientId);
  if (client) return !client.profileId ? "direct" : client.allowDispatch ? "connected" : "blocked";
  const binding = status.bindings.find(item => item.clientId === clientId);
  if (!binding?.profileId) return "direct";
  return binding.blocked ? "blocked" : "connected";
}
