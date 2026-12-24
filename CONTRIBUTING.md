# Contributing to Vayu Performance Tracker

Thank you for contributing to Vayu Performance Tracker!

## Prerequisites

- [Bun](https://bun.sh) (`1.5.0` or compatible)
- [Docker](https://www.docker.com/) (for local Supabase)
- [Supabase CLI](https://supabase.com/docs/guides/cli)

## Local Setup

1. Fork and clone the repository.
2. Install dependencies:

   ```bash
   bun install
   ```

3. Start the local Supabase stack and configure `.env.local`:

   ```bash
   bunx supabase start
   cp .env.example .env.local
   ```

4. Populate `.env.local` with the credentials from `bunx supabase status`.

## Running Checks

Before opening a pull request, verify that all checks pass:

```bash
bunx next typegen
bunx tsc --noEmit
bun run lint
bun run test
bunx supabase test db
bun run build
```

## Core Architectural & Security Rules

All contributions must uphold Vayu's core security and privacy guarantees:

1. **Strict Editor Hard Privacy**: Users with the `Editor` role must never have access to spend, revenue, ROAS, CPA, or private admin notes—not in UI responses, API payloads, RSC props, or database views/RPCs.
2. **Workspace Tenant Isolation via RLS**: Every workspace-scoped table must enforce tenant isolation through Supabase PostgreSQL Row-Level Security (RLS). Never bypass RLS with service-role clients unless strictly required and explicitly scoped after verifying membership/role.
3. **Same-Origin CSRF Guards on Mutating Routes**: All mutating API routes (`POST`, `PUT`, `PATCH`, `DELETE`) must validate origin/CSRF headers and verify authenticated workspace membership and role.
4. **No Secrets in Git**: Never commit `.env*` files, API keys, tokens, or credentials. Keep `.env.example` free of real secrets.

## Pull Request Guidelines

- Keep PRs focused and scoped to a single feature, fix, or improvement.
- Add or update unit tests (`vitest`) and/or database RLS/pgTAP tests (`bunx supabase test db`) for behavior or schema changes.
- Ensure `bunx next typegen`, `bunx tsc --noEmit`, `bun run lint`, `bun run test`, `bunx supabase test db`, and `bun run build` pass before requesting review.

## License

By contributing to this repository, you agree that your contributions will be licensed under the **GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later)** ([LICENSE](LICENSE)).
