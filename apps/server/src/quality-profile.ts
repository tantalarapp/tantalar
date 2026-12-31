import { Type } from "@sinclair/typebox";
import type { QualityProfile } from "@tantalar/contracts";

export const qualityLabels = ["2160p", "1080p", "720p", "480p"] as const;
const quality = Type.Union(qualityLabels.map(q => Type.Literal(q)));
export const QualityProfileBody = Type.Object({
  name: Type.Union([Type.Literal("any"), Type.Literal("hd"), Type.Literal("uhd")]),
  preferredQualities: Type.Array(quality, { minItems: 1, maxItems: 4, uniqueItems: true }),
  preferredVideoCodec: Type.Optional(Type.Union([Type.Literal("hevc"), Type.Literal("h264")])),
  remuxOnly: Type.Optional(Type.Boolean()),
  upgradeAllowed: Type.Boolean(), cutoff: quality, preferProperRepack: Type.Boolean(),
}, { additionalProperties: false });
export function validateQualityProfile(profile: QualityProfile): void {
  if (!profile.cutoff || !profile.preferredQualities.includes(profile.cutoff)) {
    throw Object.assign(new Error("Each profile needs an allowed cutoff quality."), { statusCode: 400 });
  }
}
