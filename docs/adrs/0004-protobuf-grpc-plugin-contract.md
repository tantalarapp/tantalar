# ADR-0004 — Protobuf canonical contract over gRPC Unix sockets

Status: Accepted · 2026-08-22

Implementation: not built yet. The server and the SDK exchange JSON lines over the standard input and output of the plugin process. `packages/contracts/proto` holds the Protobuf file.

## Context

Plugins may be any language; the contract must be versioned and streaming-capable.

## Decision

Protobuf IDL is canonical. gRPC over Unix domain sockets by default; loopback TCP with a per-boot shared secret where sockets are unavailable. Packages and services use explicit semver.

## Consequences

Changing this decision requires a superseding ADR.
