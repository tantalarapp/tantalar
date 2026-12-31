import { VersionProfiles } from "./version-profiles.js";
import { Type } from "@sinclair/typebox";
import { PluginDocumentStore, type Db } from "@tantalar/db";
import type { Kysely } from "kysely";
import type { QualityProfile, VideoCodecName } from "@tantalar/contracts";

import { QualityProfileBody, qualityLabels, validateQualityProfile } from "./quality-profile.js";
export { QualityProfileBody, qualityLabels, validateQualityProfile } from "./quality-profile.js";
const size = Type.Number({ minimum: 0, maximum: 10000 });
const nullableSize = Type.Unsafe<number | null>({ type: ["number", "null"], minimum: 0, maximum: 10000 });
const sizeRules = (labels: readonly string[]) => Type.Object(Object.fromEntries(["movie", "series"].map(kind => [
  kind, Type.Object(Object.fromEntries(labels.map(q => [
    q, Type.Object({ min: size, preferred: nullableSize, max: nullableSize }, { additionalProperties: false }),
  ])), { additionalProperties: false }),
])), { additionalProperties: false });
export const QualitySettingsBody = Type.Object({
  profiles: Type.Array(QualityProfileBody, { minItems: 3, maxItems: 3 }),
  sizes: sizeRules(qualityLabels),
  remuxSizes: Type.Optional(sizeRules(["1080p", "2160p"])),
  preferredVideoCodec: Type.Optional(Type.Union([Type.Literal("hevc"), Type.Literal("h264")])),
  recycleBinDays: Type.Integer({ minimum: 0, maximum: 3650 }),
}, { additionalProperties: false });

export interface QualityConfiguration {
  profiles: Array<QualityProfile & { upgradeAllowed: boolean; cutoff: string; preferProperRepack: boolean }>;
  sizes: Record<"movie" | "series", Record<string, { min: number; preferred: number | null; max: number | null }>>;
  remuxSizes?: Record<"movie" | "series", Record<"1080p" | "2160p", QualityConfiguration["sizes"]["movie"][string]>>;
  preferredVideoCodec?: VideoCodecName;
  recycleBinDays: number;
}
export function defaultQualityConfiguration(): QualityConfiguration {
  return {
    profiles: [
      { name: "any", preferredQualities: [...qualityLabels], upgradeAllowed: true, cutoff: "2160p", preferProperRepack: true },
      { name: "hd", preferredQualities: ["1080p", "720p"], upgradeAllowed: true, cutoff: "1080p", preferProperRepack: true },
      { name: "uhd", preferredQualities: ["2160p", "1080p"], upgradeAllowed: true, cutoff: "2160p", preferProperRepack: true },
    ],
    // Existing profiles keep the same limits until separate remux rules are enabled.
    sizes: {
      movie: { "480p": { min: 0, preferred: 95, max: 100 }, "720p": { min: 0, preferred: 95, max: 100 }, "1080p": { min: 0, preferred: 95, max: 100 }, "2160p": { min: 0, preferred: null, max: null } },
      series: { "480p": { min: 2, preferred: 95, max: 100 }, "720p": { min: 3, preferred: 95, max: 130 }, "1080p": { min: 4, preferred: 95, max: 130 }, "2160p": { min: 35, preferred: 95, max: null } },
    },
    recycleBinDays: 7,
  };
}
export class QualitySettings {
  private readonly store: PluginDocumentStore;
  constructor(private readonly db: Kysely<Db>) { this.store = new PluginDocumentStore(db); }
  get versions(): VersionProfiles { return new VersionProfiles(this.db); }
  async installed(itemKey: string, versionId = "default") {
    return this.db.selectFrom("media_catalog").selectAll().where("itemKey", "=", itemKey).where("versionId", "=", versionId).orderBy("updatedAt", "desc").executeTakeFirst();
  }
  private async stored() {
    return (await this.store.get("dev.tantalar.core.quality", "settings"))?.doc as
      (QualityConfiguration & { legacyVersionCodec?: VideoCodecName }) | undefined;
  }
  async read(): Promise<QualityConfiguration> {
    const { legacyVersionCodec: _legacy, ...settings } = await this.stored() ?? { ...defaultQualityConfiguration(), legacyVersionCodec: undefined };
    // Older clients saved one preference. Materialize it for editing before the first profile save.
    const codec = settings.preferredVideoCodec;
    return codec ? { ...settings, profiles: settings.profiles.map(profile => ({ preferredVideoCodec: codec, ...profile })) } : settings;
  }
  async save(value: QualityConfiguration): Promise<void> {
    if (new Set(value.profiles.map(p => p.name)).size !== 3) {
      throw Object.assign(new Error("Each profile needs a unique name and an allowed cutoff quality."), { statusCode: 400 });
    }
    value.profiles.forEach(validateQualityProfile);
    for (const definitions of [...Object.values(value.sizes), ...Object.values(value.remuxSizes ?? {})]) for (const rule of Object.values(definitions)) {
      if ((rule.max !== null && rule.max < rule.min) || (rule.preferred !== null && (rule.preferred < rule.min || rule.max !== null && rule.preferred > rule.max))) {
        throw Object.assign(new Error("Size values must satisfy minimum ≤ preferred ≤ maximum."), { statusCode: 400 });
      }
    }
    const old = await this.stored();
    // Named versions are independent copies. Keep the old value for copies that predate profile preferences.
    const legacyVersionCodec = value.preferredVideoCodec ?? old?.preferredVideoCodec ?? old?.legacyVersionCodec;
    await this.store.put("dev.tantalar.core.quality", "settings", { ...value, ...(legacyVersionCodec ? { legacyVersionCodec } : {}) });
  }
  async effective(profile: QualityProfile, kind: "movie" | "series", runtimeMinutes?: number, inheritGlobalProfile = true): Promise<QualityProfile> {
    const settings = await this.read();
    const configured = inheritGlobalProfile && settings.profiles.find(p => p.name === profile.name);
    const { preferredVideoCodec, videoCodecOverride, ...effective } = { ...profile, ...configured };
    const codec = videoCodecOverride ?? preferredVideoCodec;
    return {
      ...effective, sizeDefinitions: settings.sizes[kind],
      ...(settings.remuxSizes ? { remuxSizeDefinitions: settings.remuxSizes[kind] } : {}),
      ...(codec && codec !== "none" ? { preferredVideoCodec: codec } : {}),
      ...(runtimeMinutes && runtimeMinutes > 0 ? { runtimeMinutes } : {}),
    };
  }
}

/** Describe only an explicit cutoff from the effective version or title profile. */
export function releaseQualityTarget(profile: QualityProfile) {
  const { preferredQualities, cutoff, installedQuality: installed } = profile;
  if (!cutoff || !preferredQualities.includes(cutoff)) return undefined;
  const rank = installed ? preferredQualities.indexOf(installed) : -1;
  return {
    profile: profile.name, cutoff, installed,
    ...(rank >= 0 && installed !== "unknown" ? { met: rank <= preferredQualities.indexOf(cutoff) } : {}),
  };
}

/** Size chooses between eligible releases; it never makes an installed file an upgrade candidate. */
export function qualityUpgradeReason(profile: QualityProfile, installed: string, candidate: string): string | null {
  if (!profile.upgradeAllowed) return "Quality upgrades are disabled.";
  const order = profile.preferredQualities.length ? profile.preferredQualities : qualityLabels;
  const current = order.indexOf(installed), next = order.indexOf(candidate), cutoff = order.indexOf(profile.cutoff ?? order[0]!);
  if (next < 0) return "Release quality is not allowed.";
  if (installed === "unknown") return "Installed quality is unknown. Identify the file before replacing it.";
  if (current >= 0 && cutoff >= 0 && current <= cutoff) return "Quality cutoff is already met.";
  if (current >= 0 && next >= current) return "Release is not a quality upgrade.";
  // The importer also refuses resolution downgrades, including unusual user ranking orders.
  if (Number.parseInt(candidate) <= Number.parseInt(installed)) return "Release is not a resolution upgrade.";
  return null;
}
