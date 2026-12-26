# Contributing to Tantalar

## Ground rules

- Tantalar is MIT licensed. By opening a pull request you agree that your
  contribution is licensed under the same license.
- Core artifacts must stay free of GPL/AGPL code (ADR-0016). CI enforces this
  with a dependency-license report.
- Every new operation must append an event to the event log. This is a
  standing architecture rule (see docs/architecture.md).
- Database migrations must stay green on both SQLite and PostgreSQL (ADR-0009).

## Development setup

The [README](README.md#development) lists the tools and the commands that
install, build, test and start Tantalar. Container work also needs Docker.

- Web app tests: `pnpm --filter @tantalar/web test`
- End-to-end: `pnpm exec playwright test`

## Pull requests

1. Keep changes focused. One concern per pull request.
2. Add or update tests for any behaviour change.
3. Run typecheck, tests, and build locally before pushing.
4. Update the relevant documentation in `docs/` when behaviour changes.

## Reporting issues

Use the issue tracker. For security vulnerabilities, follow
[SECURITY.md](SECURITY.md) — do not open a public issue.
