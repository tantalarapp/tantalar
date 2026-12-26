# ADR-0010 — Layered YAML configuration

Status: Accepted · 2026-08-22

Implementation: the server reads one host file, from `TANTALAR_CONFIG_FILE`, and takes no profile file and no CLI overrides. The environment also sets the host policy for flows (`TANTALAR_FLOWS_*`), which is not a secret.

## Context

Config must compose across defaults, machines, and CLI without leaking secrets.

## Decision

YAML layered: defaults -> profile -> host -> CLI flags. Env vars supply secrets only. --dump-config prints the effective tree with secrets redacted; dumped output is valid as an input layer. Unknown keys warn.

## Consequences

Changing this decision requires a superseding ADR.
