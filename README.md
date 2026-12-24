<div align="center">

<img src="./.github/assets/vayu-logo.png" alt="Vayu logo" width="96" height="96" />

# Vayu Performance Tracker

*See which video editors make your winning Meta ads.*

[![License](https://img.shields.io/badge/License-AGPL--3.0--or--later-e2603a?style=flat-square)](LICENSE)
[![Next.js](https://img.shields.io/badge/Next.js-16-black?style=flat-square&logo=nextdotjs)](https://nextjs.org)
[![Supabase](https://img.shields.io/badge/Supabase-Postgres-3ecf8e?style=flat-square&logo=supabase&logoColor=white)](https://supabase.com)
[![Bun](https://img.shields.io/badge/Bun-1.5-f9f1e1?style=flat-square&logo=bun&logoColor=black)](https://bun.sh)

[Features](#features) • [How it works](#how-it-works) • [Get started](#get-started) • [Self-hosting](#self-hosting) • [Development](#development)

<img src="./.github/assets/manager-overview.png" alt="Manager overview with ad spend, revenue, ROAS, purchases and the top editors" width="900" />

</div>

Meta tells you how an ad performed. It doesn't tell you who edited it, or whether they delivered on time.

Vayu links each Meta video ad to the editors behind it, then combines ad results with delivery data. Managers see who makes the ads that sell. Editors see how their hooks and cuts performed, without seeing the money.

## Features

- **Meta sync or CSV import**: connect an ad account through the Marketing API, or upload an Ads Manager export.
- **Editor credit**: link ads to editors by hand with thumbnail previews, or turn on optional AI matching, which reads ad set names, links clear matches and suggests the rest.
- **Scores with visible targets**: rate creative results, delivery and output from 0 to 100, against targets and weights you set.
- **Submissions**: assign videos, let editors submit finished videos, and track revisions and approvals.
- **Leaderboard**: rank editors for any period without exposing financial data.
- **Creative Library**: organise every ad with your own columns and tags, such as style or hook type.
- **Several brands, one login**: keep each brand in its own workspace, with separate Owner, Admin and Editor roles.

### One editor, two views

These screenshots show the same editor over the same dates. Spend, revenue and ROAS appear only for the manager.

| What a manager sees | What the editor sees |
| --- | --- |
| <img src="./.github/assets/manager-editor-detail.png" alt="Manager view of an editor, including ROAS, spend and revenue" /> | <img src="./.github/assets/editor-my-performance.png" alt="The editor's own view, with craft and delivery metrics but no financial figures" /> |

> [!IMPORTANT]
> Editors never receive spend, revenue, ROAS, CPA or private admin notes. The database enforces this, so the figures aren't just hidden on the page.

_The names and numbers in these screenshots are sample data._

## How it works

```mermaid
flowchart LR
    A[Meta Ads API] --> C[Daily results per ad]
    B[Ads Manager CSV] --> C
    C --> D[Ads linked to editors]
    E[Assignments and submissions] --> F[Scores]
    D --> F
    F --> G[Manager: full results]
    F --> H[Editor: no financial data]
```

Each editor gets an overall score made of three parts. These are the starting weights:

| Score | Weight | Based on |
| --- | --- | --- |
| Creative | 60% | ROAS, win rate, hook rate, hold rate and outbound click-through rate |
| Operations | 25% | Creation time, revisions, revision time and response time |
| Volume | 15% | Approved videos compared with the weekly target |

If a part has no data yet, Vayu leaves it out and rescales the others, so a new editor isn't scored zero for it. Combined rates are calculated from totals, never by averaging the rates of separate ads.

## Get started

To run Vayu on your computer, you need [Bun](https://bun.sh) 1.5 and [Docker](https://www.docker.com/), which runs the local Supabase database.

1. Get the code and install its packages:

   ```bash
   git clone https://github.com/Vayu-Repo-s/Vayu01.git vayu
   cd vayu
   bun install
   ```

2. Start Supabase. This also creates the database tables:

   ```bash
   bunx supabase start
   ```

3. Create your settings file:

   ```bash
   cp .env.example .env.local
   ```

   Run `bunx supabase status` to find the first three values, then fill in:

   | Setting | Value |
   | --- | --- |
   | `NEXT_PUBLIC_SUPABASE_URL` | The local API URL |
   | `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | The publishable key |
   | `SUPABASE_SECRET_KEY` | The secret key |

   The other settings are optional and explained in [`.env.example`](.env.example).

4. Start the app:

   ```bash
   bun run dev
   ```

5. Open <http://localhost:3000> and sign up. Local emails arrive in Mailpit at <http://127.0.0.1:54324>, so open the confirmation link there.

6. Name your workspace and you're in. You can add as many more as you like from **Settings**.

> [!TIP]
> You don't need a Meta access token to try Vayu. Add an ad account as CSV-only and import an Ads Manager export.

## Self-hosting

You can run Vayu on your own server with Docker and a Supabase project. It's free, with unlimited workspaces and no license key. The [self-hosting guide](SELF_HOSTING.md) covers sign-in, HTTPS, backups and updates.

There is also a managed version at [app.vayuagents.com](https://app.vayuagents.com). We run everything for you there: a 3-day free trial without a credit card, then $29 a month for unlimited everything.

## Development

| Command | What it does |
| --- | --- |
| `bun run dev` | Starts the development server |
| `bun run test` | Runs the unit and route tests |
| `bunx supabase test db` | Runs the database and permission tests |
| `bun run lint` | Checks the code style |
| `bunx tsc --noEmit` | Checks the types |
| `bun run build` | Builds the app for production |

| Folder | Contents |
| --- | --- |
| `src/app` | Pages and API routes |
| `src/lib` | Meta sync, validation and security code |
| `src/components` | Shared interface components |
| `supabase` | Database migrations (including the scoring functions), email templates and database tests |

Vayu is built with Next.js, React, TypeScript, Tailwind CSS and Supabase.

Before you open a pull request, read the [contribution guide](CONTRIBUTING.md). Report security problems privately, as described in the [security policy](SECURITY.md).
