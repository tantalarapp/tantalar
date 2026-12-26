# ADR-0006 — Manifest-declared capabilities, reverse-DNS names

Status: Accepted · 2026-08-22

## Context

Dependency wiring must be explicit and fail loudly.

## Decision

Service container resolves manifest-declared capabilities named with reverse-DNS identifiers (e.g. dev.tantalar.capability.download-client). Resolution fails hard on missing or ambiguous providers.

## Consequences

Changing this decision requires a superseding ADR.
