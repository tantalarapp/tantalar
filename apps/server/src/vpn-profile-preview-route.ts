import type { FastifyInstance } from "fastify";
import { VpnPreviewError, type SavedVpnProfilePreview } from "./download-vpn.js";

type Admin = { userId: string; username: string };
interface Deps {
  requireAdmin(request: any, reply: any): Promise<Admin | null>;
  audit(actor: Admin, action: string, targetType: string, targetId: string): Promise<void>;
  preview?: () => Promise<SavedVpnProfilePreview | null>;
}

/**
 * Admin-only, on-demand summary of the current shared WireGuard profile.
 * The route takes no profile selector: the server resolves the profile. The
 * response holds only allowlisted values, and no error repeats file text.
 */
export function registerVpnProfilePreviewRoute(app: FastifyInstance, deps: Deps): void {
  // The audit entry requires an intentional, CSRF-checked admin request.
  app.post("/api/v1/acquisition/vpn/profile-preview", async (request: any, reply: any) => {
    reply.header("cache-control", "no-store");
    const admin = await deps.requireAdmin(request, reply);
    if (!admin) return;
    if (!deps.preview) return reply.code(404).send({ error: "This server build cannot preview VPN profiles." });
    try {
      const result = await deps.preview();
      if (!result) return reply.code(404).send({ error: "No WireGuard profile is saved." });
      await deps.audit(admin, "acquisition.vpn.profile-previewed", "plugin", "dev.tantalar.plugin.vpn-manager");
      return result;
    } catch (error) {
      return reply.code(409).send({ error: error instanceof VpnPreviewError ? error.message : "Could not preview the saved WireGuard profile." });
    }
  });
}
