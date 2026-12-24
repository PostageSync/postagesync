# PostageSync

Carrier bill reconciliation for private mail centers — by Ship Utah Consulting.
The app is a single static page (`index.html`) backed by Supabase, hosted free on GitHub Pages at **https://app.postagesync.com**.

## Repo layout

| Path | What it is |
|---|---|
| `index.html` | The whole app (v2.6.1). Edit, commit, and Pages redeploys in about a minute. |
| `CNAME` | Tells GitHub Pages to serve at `app.postagesync.com`. Do not delete. |
| `.nojekyll` | Stops GitHub from processing the page. |
| `supabase/sql/` | Database setup. `postagesync-setup.sql` (original tables) and `postagesync-watchlist.sql` (v2.6 watchlist). |
| `supabase/functions/ps-chat/` | Secure AI support chat (key stays on the server). |

The Supabase URL and the `sb_publishable_…` key inside `index.html` are meant to be public. Row Level Security on every table is what protects customer data.

## One-time hosting setup (GitHub Pages)

1. Create a new GitHub repository (for example `postagesync`). Public is fine; private needs a paid GitHub plan for Pages.
2. Upload everything in this folder (keep the folder structure) and commit to `main`.
3. Repo **Settings → Pages**: Source = *Deploy from a branch*, Branch = `main`, folder = `/ (root)`. Save.
4. In the same screen set **Custom domain** to `app.postagesync.com`. Leave *Enforce HTTPS* for after step 6.
5. **Cloudflare DNS** for postagesync.com:
   - Delete or edit the existing `app` record that points at FG Funnels.
   - Add `CNAME  app  →  YOUR-GITHUB-USERNAME.github.io`, proxy status **DNS only** (grey cloud) until GitHub has issued the certificate.
6. Wait for GitHub's DNS check to turn green (minutes to an hour), then tick **Enforce HTTPS**.
7. In FG Funnels, remove `app.postagesync.com` from the Postage Sync site's domains so the two do not compete. Marketing pages (postagesync.com, checkout, pricing, welcome) stay on FG Funnels.
8. Test a login at https://app.postagesync.com.

Rollback: re-point the `app` CNAME at FG Funnels and re-add the domain there. The previous FG-embed build is `postagesync-embed-v2.5.0-backup.html`.

## Database changes for v2.6 (do before releasing)

Supabase → SQL editor → paste `supabase/sql/postagesync-watchlist.sql` → Run.
Until it runs, the app works normally and the Watchlist page shows a "not available yet" notice.

## Turning on the AI support chat (optional)

1. Create an API key at https://console.anthropic.com (this is separate from a Claude.ai subscription) and set a monthly spend limit.
2. From the project folder on your Mac:
   ```
   supabase secrets set ANTHROPIC_API_KEY=sk-ant-xxxxx
   supabase functions deploy ps-chat --no-verify-jwt
   ```
3. In `index.html`, change `const CHAT_ENABLED = false;` to `true`, commit, push.
The function only answers signed-in users with an active plan, limits message length and rate, and uses the `claude-haiku-5-5` model by default (override with a `CHAT_MODEL` secret).

## Releasing a change

Edit `index.html` → commit to `main` → live in about a minute. Bump the version in the three places (login screen, sidebar, `console.log('PostageSync initialized …')`).
