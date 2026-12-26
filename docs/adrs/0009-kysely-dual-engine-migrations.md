# ADR-0009 — Kysely with SQLite and PostgreSQL

Status: Accepted · 2026-08-22

## Context

SQLite default, Postgres option.

## Decision

Kysely is the database abstraction; better-sqlite3 (WAL) and pg drivers. Migrations are per-dialect SQL pairs in one numbered sequence and must pass on both engines.

## Consequences

Changing this decision requires a superseding ADR.
