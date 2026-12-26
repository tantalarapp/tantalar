/**
 * Signed webhook delivery. The webhook plugin, the core deliveries and the
 * Test delivery button all send with this code, so a receiver sees one signature.
 */
import { createHmac } from "node:crypto";

export interface WebhookRequest {
  url: string;
  body: string;
  secret: string;
  /** Extra attempts after the first one. */
  maxRetries: number;
  timeoutMs: number;
  headers?: Record<string, string>;
  /** Stops the current attempt and every later one. */
  signal?: AbortSignal;
}

export interface WebhookResult {
  ok: boolean;
  /** HTTP status of the last attempt; 0 when no answer came. */
  status: number;
  /** Why no answer came. */
  detail?: string;
}

/** X-Tantalar-Signature: t=<unix seconds>,v1=<HMAC-SHA256 of "<t>.<body>">. */
function sign(secret: string, body: string, timestamp: number): string {
  const mac = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

export async function deliverWebhook(request: WebhookRequest): Promise<WebhookResult> {
  const headers = {
    "content-type": "application/json",
    "x-tantalar-signature": sign(request.secret, request.body, Math.floor(Date.now() / 1000)),
    ...request.headers,
  };
  for (let attempt = 0; ; attempt++) {
    let result: WebhookResult;
    try {
      const timeout = AbortSignal.timeout(request.timeoutMs);
      const res = await fetch(request.url, {
        method: "POST",
        headers,
        body: request.body,
        signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout,
      });
      // Only the status counts. Free the connection.
      await res.body?.cancel().catch(() => undefined);
      result = { ok: res.ok, status: res.status };
    } catch (error) {
      result = { ok: false, status: 0, detail: (error as Error).message };
    }
    if (result.ok || attempt >= request.maxRetries || request.signal?.aborted) return result;
    await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
  }
}
