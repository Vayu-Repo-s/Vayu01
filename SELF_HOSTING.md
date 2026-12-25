# Self-hosting Vayu Performance Tracker

This guide runs your own copy with Docker. There are two parts:

- **The app**: one container, built from the `Dockerfile` in this repository. It stores nothing itself.
- **Supabase**: the database, sign-in, file storage and live updates. All your data is here.

## 1. What you need

- Docker with BuildKit (Docker 23 or newer).
- A Supabase project, either on [supabase.com](https://supabase.com) or [self-hosted](https://supabase.com/docs/guides/self-hosting/docker).
- [Bun](https://bun.sh) on your own computer. It installs the project's tools and runs the Supabase CLI (`bunx supabase`).
- A domain with HTTPS for the app, such as `https://vayu.example.com`.
- An SMTP account for sign-in emails, such as [Resend](https://resend.com).

Get the code and install its tools:

```bash
git clone https://github.com/Vayu-Repo-s/Vayu01.git vayu
cd vayu
bun install
```

### If you self-host Supabase

- The app needs the new API keys, which start with `sb_publishable_` and `sb_secret_`. The older `anon` and `service_role` keys don't work. See [Supabase's guide to the new keys](https://supabase.com/docs/guides/self-hosting/self-hosted-auth-keys).
- Keep Auth, Storage, Realtime and the Vault extension on. The migrations use all four.
- The Supabase address must be reachable from both your users' browsers and the app container, and must use HTTPS.

## 2. Set up the database

Apply **every** file in `supabase/migrations/`, in order, to an empty project. The Supabase CLI does this for you. Look at the dry run before the real one.

**Supabase.com** (the project ref is the 20 letters in your project's address):

```bash
bunx supabase login
bunx supabase db push --dry-run --remote=<project-ref>
bunx supabase db push --yes --remote=<project-ref>
bunx supabase migration list --remote=<project-ref>
```

**Self-hosted Supabase**: use your database address instead of the project ref. Percent-encode special characters in the password.

```bash
bunx supabase db push --dry-run --remote="postgresql://postgres:<password>@<host>:5432/postgres"
bunx supabase db push --yes --remote="postgresql://postgres:<password>@<host>:5432/postgres"
```

The migrations also create the private storage bucket for editor photos.

> **Don't run `supabase config push`.** `supabase/config.jsonc` holds settings for local development, including a `localhost` site address, and would overwrite your project's settings.

## 3. Set up sign-in

In the Supabase dashboard, open **Authentication** and set the values below. On self-hosted Supabase, set the matching `GOTRUE_…` variables of the Auth service.

| Setting | Value |
| --- | --- |
| Site URL | Your app's address, the same as `APP_URL` |
| Redirect URLs | `<APP_URL>/auth/confirm?next=*`<br>`<APP_URL>/auth/reset-password?next=*`<br>`<APP_URL>/auth/callback?next=*` (Google sign-in only) |
| Confirm email | **On**. Creating a workspace needs a confirmed address. |
| Minimum password length | 8 |
| Require current password to change it | On |
| Custom SMTP | Your email provider. For Resend: host `smtp.resend.com`, port `465`, user `resend`, password = your Resend API key |
| Email rate limit | High enough for your team's sign-ups |

Then replace three email templates. The app's own pages expect these links, so **the default templates won't work**.

| Template | File | Subject |
| --- | --- | --- |
| Confirm signup | `supabase/templates/confirmation.html` | Confirm your email for Vayu |
| Reset password | `supabase/templates/recovery.html` | Reset your Vayu password |
| Password changed (turn this notification on) | `supabase/templates/password_changed.html` | Your Vayu password was changed |

Email keys belong in Supabase only. The app has no email variable.

## 4. Choose your settings

There are two kinds, and they go in different places.

### Build settings

These are public values that become part of the pages. Pass them with `--build-arg`. **Changing one needs a new image.**

| Variable | Needed | What it is |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Yes | Your Supabase address |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Yes | The `sb_publishable_…` key |
| `NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN` | No | PostHog project token (`phc_…`), for browser error reports |
| `NEXT_PUBLIC_POSTHOG_HOST` | No | Exactly `https://us.i.posthog.com` or `https://eu.i.posthog.com` |
| `NEXT_PUBLIC_POSTHOG_ANALYTICS_ENABLED` | No | `true` turns on product analytics. Off by default. |

### Run settings

Create a file named `.env.production.local` in the repository folder. Git and the Docker build both ignore it. Write plain `NAME=value` lines, **without quotes**, because Docker would keep the quotes.

```dotenv
APP_URL=https://vayu.example.com
SUPABASE_SECRET_KEY=
```

| Variable | Needed | What it is |
| --- | --- | --- |
| `APP_URL` | Yes | The app's public address, with no path. Must be `https`, except on `localhost`. |
| `SUPABASE_SECRET_KEY` | Yes | The `sb_secret_…` key. **It bypasses all access rules**, so keep it on the server. |
| `META_GRAPH_VERSION` | No | Meta API version. Default `v27.0`. |
| `META_APP_SECRET` | No | Your Meta app's secret. Adds a proof to each Meta request (recommended if you sync from Meta). |
| `GOOGLE_SIGN_IN_ENABLED` | No | `true` shows "Continue with Google". First turn on Google in Supabase and enter its client ID and secret there. Read on each request, so changing it needs a new container but no new image. |
| `TYPESAFE_API_KEY` | No | Turns on AI matching of ad sets to editors. Ad set names and editor names are sent to TypeSafe AI. |
| `ZERNIO_API_KEY` | No | Shows "Connect Meta", a Facebook login instead of a pasted token. It goes through [Zernio](https://zernio.com), a paid service with a small free tier, which then reads your ad data. Without it, use a token or CSV files. |
| `BILLING_ENABLED`, `DODO_PAYMENTS_*` | No | Leave these out. They turn on paid plans for the hosted Vayu service. Without `BILLING_ENABLED=true` there is no trial, no paywall and no limit. |
| `POSTHOG_PROJECT_TOKEN`, `POSTHOG_HOST` | No | Server error reports. Usually the same values as the two build settings. |

`DATABASE_URL` in `.env.example` is for developer tools. The app doesn't read it.

Meta access tokens aren't settings. An Owner or Admin enters one in the app, and it is stored encrypted in Supabase Vault. You can also skip Meta and import Ads Manager CSV files.

### What is sent to PostHog

Nothing, unless you set a token and a host. With those set, only error reports are sent. Product analytics (which features are used) also needs `NEXT_PUBLIC_POSTHOG_ANALYTICS_ENABLED=true`.

## 5. Build and run

```bash
docker build -t vayu \
  --build-arg NEXT_PUBLIC_SUPABASE_URL=https://<project-ref>.supabase.co \
  --build-arg NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_... \
  .

docker run -d --name vayu \
  --restart unless-stopped \
  --stop-timeout 30 \
  --env-file .env.production.local \
  -p 127.0.0.1:3000:3000 \
  vayu
```

- Never pass a secret with `--build-arg`. It would stay in the image.
- Build your own image for each Supabase project, because the address is built in.
- `--stop-timeout 30` lets work in progress, such as a Meta sync, finish when you stop the container. A longer sync is cut off; start it again later.
- Run one container. Running several needs extra Next.js setup that this guide doesn't cover.

## 6. Put HTTPS in front

The container speaks plain HTTP on port 3000. Put a reverse proxy with a certificate in front of it. The proxy must:

- pass on the original `Host` header, or sign-in and other changes can be refused;
- allow uploads of at least 10 MB, for CSV imports;
- not buffer responses, so pages can load in stages;
- wait up to 5 minutes for a response, for long imports and matching.

**Caddy** gets a certificate by itself and meets all of these with its defaults:

```caddyfile
vayu.example.com {
	reverse_proxy 127.0.0.1:3000
}
```

**nginx**:

```nginx
server {
  listen 443 ssl;
  server_name vayu.example.com;
  ssl_certificate     /path/to/fullchain.pem;
  ssl_certificate_key /path/to/privkey.pem;

  client_max_body_size 10m;

  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;
    proxy_read_timeout 300s;
  }
}
```

The app tells browsers to use only HTTPS for your domain, so set up the certificate before you share the address.

## 7. Create your workspaces

1. Open `<APP_URL>/login`, sign up, and confirm your email.
2. Name your workspace. You are now its Owner.
3. Invite your team from inside the app.

To add another workspace, open **Settings** and choose **New workspace**. There is no limit, no key and nothing to pay. All workspaces share your one database, and access rules keep each one's data apart.

### Who can sign up

Anyone who can open your app's address can sign up and create their own empty workspace. They can't see yours unless you invite them or give them a join code.

To keep your copy private, let your team sign up first. Then, in the Supabase dashboard, open **Authentication > Sign In / Providers** and turn off **Allow new users to sign up**. Turn it on again when somebody new joins.

## 8. Check that it works

```bash
docker ps --filter name=vayu
curl -s -o /dev/null -w '%{http_code}\n' https://vayu.example.com/login
curl -s -o /dev/null -w '%{http_code}\n' https://vayu.example.com/api/workspaces
```

Expect `healthy`, `200` and `401`. The `401` is right: that address needs a signed-in user. The health check covers the web server only, not Supabase. So also check by hand that you can:

- sign up and get the confirmation email;
- reset a password from the emailed link;
- save a change, such as adding an editor;
- upload an editor photo.

If something fails, run `docker logs vayu`.

| Problem | Likely cause |
| --- | --- |
| The build stops with "pass it with --build-arg" | A required build setting is missing |
| Sign-in or changes are refused, sometimes with `cross_origin` | The proxy doesn't pass on the `Host` header |
| Email links open the wrong address | The Site URL in Supabase isn't your `APP_URL` |
| Email links open a page that says the link doesn't work | The email templates weren't replaced |

## 9. Back up and update

### Backups

Back up **before every update**, and on a schedule. The app container holds no data; Supabase holds all of it.

- **Database**: on supabase.com, check which [backups](https://supabase.com/docs/guides/platform/backups) your plan includes. To make your own copy, run this from the repository folder. It writes to a folder **outside** the repository. For self-hosted Supabase, put your database address after `--remote=`, as in step 2.

  ```bash
  mkdir -p ../vayu-backups && chmod 700 ../vayu-backups
  bunx supabase db dump --remote=<project-ref> --role-only -f ../vayu-backups/roles.sql
  bunx supabase db dump --remote=<project-ref> -f ../vayu-backups/schema.sql
  bunx supabase db dump --remote=<project-ref> --data-only --use-copy \
    -x storage.buckets_vectors -x storage.vector_indexes -x storage.buckets_analytics \
    -f ../vayu-backups/data.sql
  bunx supabase db dump --remote=<project-ref> --schema supabase_migrations \
    -f ../vayu-backups/migrations_schema.sql
  bunx supabase db dump --remote=<project-ref> --schema supabase_migrations --data-only --use-copy \
    -f ../vayu-backups/migrations_data.sql
  ```

  The two `migrations_*` files record which migrations have been applied. Without them, the next `db push` would try to apply every migration again.

- **Editor photos**: the database backup lists the photos but doesn't include the files. Copy the `editor-avatars` storage bucket separately.
- **Settings**: keep `.env.production.local` in a password manager.
- **Meta tokens**: these are encrypted in Supabase Vault and aren't in the dump. After a restore you enter them again.

> **Treat `data.sql` like a password.** It contains password hashes, MFA secrets, refresh tokens, email addresses and all your financial data. Never commit it, and never store it unencrypted in a repository or shared folder. Encrypt the backup folder, and delete copies you no longer need.

### Restore

Restore into a **new, empty** Supabase project. Don't apply the migrations first: the backup already contains the tables. You need `psql`, the [PostgreSQL](https://www.postgresql.org/download/) command-line client. Practise this once before you need it.

1. In `../vayu-backups`, create `privileges.sql`:

   ```sql
   alter default privileges for role postgres in schema public
     revoke all on tables from anon, authenticated, service_role;
   alter default privileges for role postgres in schema public
     revoke all on sequences from anon, authenticated, service_role;
   alter default privileges for role postgres in schema public
     revoke all on functions from anon, authenticated, service_role;
   ```

   > **Don't skip this file.** A new project can give everyone, even signed-out visitors, access to each table and function as it is created. Without the reset, a restore can leave private functions open, including the one that reads Meta tokens.

2. In the same folder, create `after_restore.sql`. It puts back two things that the dump can't carry: the rule that lets members receive live updates, and a clean start for Meta tokens. Without the second, a token you enter again isn't saved.

   ```sql
   create policy workspace_members_receive_broadcasts on realtime.messages
     for select to authenticated
     using (
       realtime.messages.extension = 'broadcast'
       and (select realtime.topic()) in (
         select 'workspace:' || w from private.user_workspace_ids() as w
       )
     );

   update public.meta_connections
   set access_token_secret_id = null
   where access_token_secret_id is not null;
   ```

3. Copy the new project's connection string. On supabase.com, choose **Connect**, then the session pooler or direct connection. Paste it when the first command waits for input; it isn't shown:

   ```bash
   cd ../vayu-backups
   read -rs NEW_DB_URL
   ```

4. Restore. Each command either finishes completely or changes nothing:

   ```bash
   psql --single-transaction --variable ON_ERROR_STOP=1 \
     --file privileges.sql \
     --file roles.sql \
     --file schema.sql \
     --command 'SET session_replication_role = replica' \
     --file data.sql \
     --dbname "$NEW_DB_URL"

   psql --single-transaction --variable ON_ERROR_STOP=1 \
     --file migrations_schema.sql \
     --file migrations_data.sql \
     --dbname "$NEW_DB_URL"

   psql --single-transaction --variable ON_ERROR_STOP=1 \
     --file after_restore.sql \
     --dbname "$NEW_DB_URL"
   ```

5. Check that private functions are still private. This must print `f`:

   ```bash
   psql --dbname "$NEW_DB_URL" --tuples-only --command \
     "select has_function_privilege('anon', 'public.get_meta_token(bigint)', 'execute')
          or has_function_privilege('authenticated', 'public.get_meta_token(bigint)', 'execute')"
   unset NEW_DB_URL
   ```

6. Finish the new project:
   - Repeat step 3 of this guide (sign-in settings).
   - Copy the editor photos into the `editor-avatars` bucket under the same names, replacing any that exist.
   - Put the new project's address and keys in your settings, build a new image (step 5) and run it. The Supabase address is fixed when the image is built.
   - Enter the Meta tokens again in the app.
   - Go through the checks in step 8.

If a command fails, see Supabase's guides to restoring into [supabase.com](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore) or [self-hosted Supabase](https://supabase.com/docs/guides/self-hosting/restore-from-platform).

### Updates

1. Make a backup.
2. Get the new code with `git pull`.
3. Apply new migrations, as in step 2.
4. Build the new image, as in step 5.
5. Replace the container: `docker stop vayu && docker rm vayu`, then run it again.
6. Repeat the checks in step 8.

Never edit a migration file that you have already applied.
