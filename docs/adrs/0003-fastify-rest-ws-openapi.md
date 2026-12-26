# ADR-0003 — Fastify REST/WebSocket, generated OpenAPI

Status: Accepted · 2026-08-22

Implementation: `/openapi.json` is written by hand today and covers a small part of the API. It is not generated from the request schemas yet.

## Context

The server needs REST and WS APIs plus API docs that cannot drift.

## Decision

Fastify serves REST and WebSocket endpoints. OpenAPI is generated at runtime from the same schemas (TypeBox) that validate requests. No hand-written OpenAPI.

## Consequences

Changing this decision requires a superseding ADR.
