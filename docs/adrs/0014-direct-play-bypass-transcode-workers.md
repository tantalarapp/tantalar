# ADR-0014 — Direct play bypasses ffmpeg; bounded HLS workers

Status: Accepted · 2026-08-22

## Context

Direct-play first; transcoding must not exhaust the host.

## Decision

Direct play streams file bytes without ffmpeg. Transcoding uses per-session ffmpeg HLS workers with bounded caps (count/CPU/memory/disk), cleanup policies, hang watchdogs, and restart orphan reaping.

## Consequences

Changing this decision requires a superseding ADR.
