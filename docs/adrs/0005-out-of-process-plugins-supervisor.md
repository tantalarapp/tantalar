# ADR-0005 — Out-of-process plugins supervised by core

Status: Accepted · 2026-08-22

## Context

A crashing plugin must not take down the server.

## Decision

Plugins run out-of-process. The supervisor owns start, health checks, restart policy, shutdown, and registration rollback. No plugin writes core tables directly; persistence flows through module code using packages/db.

## Consequences

Changing this decision requires a superseding ADR.
