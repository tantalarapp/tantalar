# ADR-0012 — Web UI: React, Mantine, TanStack stack

Status: Accepted · 2026-08-22

## Context

Dense management grids and theming from day one.

## Decision

React + Mantine + TanStack Router + TanStack Query + TanStack Table. Shared design tokens are CSS variables (--tantalar-*); components never hardcode visual values.

## Consequences

Changing this decision requires a superseding ADR.
