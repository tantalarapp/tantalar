# ADR-0015 — Built-ins use the public plugin contract

Status: Accepted · 2026-08-22

Implementation: core contains logic for specific services today, for example for qBittorrent, SABnzbd, TMDB, Trakt and Simkl.

## Context

No privileged kernel; community and first-party code identical.

## Decision

Core contains no tracker-specific, downloader-specific, media-provider-specific, or UI-module business logic. First-party functionality mounts through the public contract used by third-party plugins.

## Consequences

Changing this decision requires a superseding ADR.
