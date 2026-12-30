#!/usr/bin/env bash
# Push a file from `docker save` to a registry, with its layers compressed by zstd.
# skopeo can do this itself, but its strongest level makes a larger download.
# Docker reads such layers from version 23.
#
#   scripts/push-image.sh image.tar.zst ghcr.io/tantalarapp/tantalar:<version>
set -euo pipefail
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT

skopeo copy --quiet --format oci --dest-decompress "docker-archive:$1" "dir:$dir"
layers="$(jq -r '.layers[].digest | ltrimstr("sha256:")' "$dir/manifest.json" | sort -u)"
xargs -P "$(nproc)" -I {} zstd -q -19 "$dir/{}" -o "$dir/{}.zst" <<< "$layers"
for old in $layers; do
  new="$(sha256sum < "$dir/$old.zst" | cut -d ' ' -f 1)"
  jq --arg old "sha256:$old" --arg new "sha256:$new" --argjson size "$(stat -c %s "$dir/$old.zst")" \
    '(.layers[] | select(.digest == $old)) = { mediaType: "application/vnd.oci.image.layer.v1.tar+zstd", digest: $new, size: $size }' \
    "$dir/manifest.json" > "$dir/manifest"
  mv "$dir/manifest" "$dir/manifest.json"
  mv "$dir/$old.zst" "$dir/$new"
done
skopeo copy --quiet --retry-times 3 --preserve-digests "dir:$dir" "docker://$2"
