# ADR-0013 — Testing: Vitest, fixtures, Playwright, no live indexers

Status: Accepted · 2026-08-22

## Context

CI must not depend on live trackers or indexers.

## Decision

Vitest for unit/contract/integration tests against fixtures; Playwright covers critical browser flows. Deep modules get behavior-level tests only.

## Consequences

Changing this decision requires a superseding ADR.
