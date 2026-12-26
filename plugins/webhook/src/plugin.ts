/**
 * Outbound webhook plugin: first-party event consumer.
 * Translates subscribed reverse-DNS events to signed HTTP POSTs.
 *  - HMAC-SHA256 signature header (X-Tantalar-Signature: t=<ts>,v1=<hex>)
 *  - optional scoped API key auth header (X-Tantalar-Key) — env only
 *  - bounded retries with exponential backoff
 *  - secret material comes from env vars only; never from config or events
 */
import { runPlugin, definePlugin, type PluginDefinition } from "@tantalar/plugin-sdk";
import { PROTOCOL_VERSION, validateManifest, EventTypes } from "@tantalar/contracts";
import { deliverWebhook } from "./delivery.js";

interface WebhookTarget {
  url: string;
  eventTypes: string[];
  secretEnvVar: string;
  maxRetries: number;
}

function loadTargets(config: Record<string, unknown>): WebhookTarget[] {
  const raw = config.targets;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((t) => {
      const rec = t as Record<string, unknown>;
      return {
        url: String(rec.url ?? ""),
        eventTypes: Array.isArray(rec.eventTypes) ? rec.eventTypes.map(String) : [],
        secretEnvVar: String(rec.secretEnvVar ?? ""),
        maxRetries: Number(rec.maxRetries ?? 3),
      };
    })
    .filter((t) => t.url.startsWith("http://") || t.url.startsWith("https://"));
}

const manifest = validateManifest({
  id: "dev.tantalar.plugin.webhook",
  version: "0.1.0",
  protocolVersion: PROTOCOL_VERSION,
  provides: ["dev.tantalar.capability.webhook.status"],
  requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"],
  subscriptions: ["dev.tantalar.event."],
  entry: { command: "node dist/plugin.js" },
});

const plugin: PluginDefinition = definePlugin({
  manifest,
  mount() {},
  unmount() {},
  handlers: {
    "dev.tantalar.capability.webhook.status": async () => ({
      targets: loadTargets(JSON.parse(process.env["TANTALAR_PLUGIN_CONFIG"] ?? "{}") as Record<string, unknown>).length,
    }),
  },
  onEventDelivery: async (envelope) => {
    const config = JSON.parse(process.env["TANTALAR_PLUGIN_CONFIG"] ?? "{}") as Record<string, unknown>;
    const targets = loadTargets(config);
    const body = JSON.stringify(envelope);
    for (const t of targets) {
      if (!t.eventTypes.some((p) => String(envelope["type"] ?? "").startsWith(p))) continue;
      const secret = process.env[t.secretEnvVar] ?? "";
      if (!secret) continue; // no secret configured: skip; never log it
      const apiKey = process.env["TANTALAR_WEBHOOK_API_KEY"];
      await deliverWebhook({
        url: t.url, body, secret, maxRetries: t.maxRetries, timeoutMs: 10_000,
        ...(apiKey ? { headers: { "x-tantalar-key": apiKey } } : {}),
      });
    }
  },
});

runPlugin(plugin);
void EventTypes;
