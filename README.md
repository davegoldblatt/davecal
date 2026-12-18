# davecal

**davecal** is an independent, single-owner, keyboard-first calendar unifying multiple Google Calendar accounts across a local-first web app and a native macOS menu-bar desktop `.app`, with navigation inspired by Vim and Vimcal.

> **Project Scope:** Built for personal daily use and shared under the MIT License for self-hosters who want a fast, hackable multi-account Google Calendar workspace. Because Google's `calendar.events` OAuth scope requires your own Google Cloud OAuth 2.0 client (or CASA verification for public multi-tenant apps), `davecal` is strictly **self-hosted + bring-your-own Google OAuth client**, with no hosted SaaS offering or support SLA. Not affiliated with Google or Vimcal.

---

## Highlights

- **Unified Multi-Account Grid & Cross-Account Deduplication:** Connect multiple Google accounts (personal Gmail + Google Workspace). Each account gets a high-contrast signature color and badge, instant `Cmd+1..9` toggle / `Opt+1..9` solo (`Cmd+0` show all), and automatic `iCalUID` duplicate merging into a single card displaying every participating account badge.
- **Sub-Millisecond Local Cache & Grid (`IndexedDB`):** Browser and Electron clients hydrate synchronously from IndexedDB, run `<1ms` horizon-scoped Day/Week/Month layouts and 5,000-event local search, and pull `O(1)` zero-allocation `change_seq` deltas (`GET /api/deltas?since=...`) in the background.
- **Zero-Setup Embedded PostgreSQL Locally (`@electric-sql/pglite`), Real Postgres in Cloud (`pg`):** Runs full SQL migrations and incremental Google `syncToken` delta sync (expanding recurring series across a rolling `-90d..+400d` horizon) against embedded PGlite in `.data/pglite` out of the box when `DATABASE_URL` is unset, or against any managed PostgreSQL database (`DATABASE_URL`) in production.
- **Keyboard-First Speed:**
  - `h` / `l` (or `←` / `→`) step horizons; `j` / `k` cycle events; `t` jumps to Today; `d` / `w` / `m` and `2`–`7` switch Day / N-Day / Week / Month views.
  - `c` opens natural-language quick-create (`"Sync with alex@example.com Thu 2pm 45m"`) with an explicit target-account pill and 1-click Google Meet creation.
  - `y` / `n` / `m` RSVP write-back, `e` inline event & guest editing, `s` / `/` instant local search, `a` drag-to-copy plain-text availability `Slots`, `z` secondary timezone gutter, `Cmd+K` Command Center, and `F` shortcut cheat-sheet HUD.
- **Hardened Single-Owner Security:** Constant-time WebCrypto HMAC secret checks, domain-separated signed `HttpOnly` session and OAuth state cookies, PKCE + session-bound OAuth callbacks, strict `Origin` CSRF validation, and `AES-256-GCM` refresh-token envelope encryption bound to each account's `google_sub` as AAD.
- **macOS Menu-Bar Desktop `.app` (`Electron`):** Live menu-bar countdown to your next invited or personal appointment, conflict-aware call picker, pre-meeting HUD, and global `Cmd+Shift+J` 1-keystroke video call joiner (Google Meet, Zoom, Teams, Webex).

---

## 60-Second Local Quickstart (No Postgres or 1Password Required)

**Prerequisites:** Node.js 22+ and npm.

```bash
git clone https://github.com/davegoldblatt/davecal.git
cd davecal
npm install

# Optional: copy documented template first (or let vault init create .env.local directly)
cp .env.example .env.local

# Generate 256-bit DAVECAL_OWNER_SECRET, DAVECAL_ENVELOPE_KEY, and CRON_SECRET in .env.local (mode 0600)
npm run vault -- init --env-only

# Start local dev server on http://localhost:3141 (uses embedded PGlite in .data/pglite)
npm run dev
```

Open [http://localhost:3141](http://localhost:3141) and sign in using the `DAVECAL_OWNER_SECRET` value written to `.env.local`.

---

## Connecting Your Google Calendar Accounts (BYO Google OAuth 2.0)

1. Open the [Google Cloud Console](https://console.cloud.google.com/) and create (or select) a project.
2. Enable the **Google Calendar API** under **APIs & Services → Library**.
3. Configure **APIs & Services → OAuth consent screen**:
   - Choose **External** (or **Internal** for a single Google Workspace org).
   - Add scopes: `openid`, `email`, `profile`, `https://www.googleapis.com/auth/calendar.readonly`, and `https://www.googleapis.com/auth/calendar.events`.
   - Under **Audience / Test users** (while Publishing status is **Testing**), add **every Google email address** you plan to connect to `davecal`. *(Note: Google expires refresh tokens after 7 days for External apps left in Testing mode unless promoted or Internal; re-clicking `+ Connect Google Account` refreshes credentials cleanly.)*
4. Under **APIs & Services → Credentials**, click **Create Credentials → OAuth client ID**:
   - Application type: **Web application**
   - **Authorized redirect URIs** (must match character-for-character):
     - Local development: `http://localhost:3141/api/accounts/oauth/callback`
     - Cloud deployment (if deploying): `https://<your-domain>/api/accounts/oauth/callback`
5. Save your Client ID and Client Secret into `.env.local`:
   ```bash
   GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com \
   GOOGLE_CLIENT_SECRET=your-client-secret \
   npm run oauth:wire -- --app-url http://localhost:3141 --env-only
   ```
   *(Or paste `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` directly into `.env.local`.)*
6. Restart `npm run dev`, open `http://localhost:3141`, and click **`+ Connect Google Account`** in the top account bar.

---

## macOS Desktop App (`Electron`)

### Local Desktop Development

With `npm run dev` running on `http://localhost:3141` and `.env.local` initialized, launch the desktop wrapper + live macOS menu-bar countdown:

```bash
npm run electron:dev
```

In unpackaged development mode, Electron automatically reads `DAVECAL_OWNER_SECRET` (and optional `DAVECAL_APP_URL` / `DAVECAL_APP_ORIGIN`) from `.env.local` whenever those environment variables are not explicitly set in your shell.

### Building `davecal.app` (Apple Silicon `arm64`)

```bash
# Build release/mac-arm64/davecal.app (+ zip)
npm run electron:build

# Or build and stage-install directly into /Applications/davecal.app
npm run electron:build -- --dir --install
```

> **Note:** `scripts/build-mac-app.ts` currently packages for **macOS Apple Silicon (`arm64`)** with ad-hoc signing (`identity: "-"`), and packaged `davecal.app` never bundles `.env.local` — it reads owner credentials from macOS Keychain (with optional 1Password CLI fallback).

---

## Optional: Dual Vaulting (`macOS Keychain` + `1Password CLI`)

If you run `davecal.app` on macOS and use 1Password CLI (`op`), omit `--env-only` to keep core secrets and encrypted refresh-token backups mirrored across **both** macOS Keychain (`security`) and 1Password (if you previously ran `init --env-only`, remove `DAVECAL_DISABLE_LOCAL_VAULT=1` from `.env.local` so OAuth callbacks resume backing up refresh tokens to Keychain and 1Password):

```bash
# Configure optional 1Password overrides if different from defaults (account: my.1password.com, vault: Personal, item: davecal)
# export DAVECAL_OP_ACCOUNT=my.1password.com DAVECAL_OP_VAULT=Personal DAVECAL_OP_ITEM=davecal

npm run vault -- init
npm run vault -- verify
npm run vault -- backup-tokens
```

---

## Cloud Deployment & Security Notes

1. **Managed PostgreSQL & Environment Variables:**
   - Provision a PostgreSQL database (Neon, Supabase, RDS, etc.) and set `DATABASE_URL`, `DAVECAL_OWNER_SECRET` (at least 20 characters; use the 32-byte random token from `vault init`), `DAVECAL_ENVELOPE_KEY`, `CRON_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `DAVECAL_APP_ORIGIN=https://<your-domain>`.
   - **Co-locate Serverless Functions with Postgres (`vercel.json`):** `vercel.json` pins `"regions": ["pdx1"]` (AWS `us-west-2`) so `/api/deltas` runs next to the database. Update `"regions"` in `vercel.json` to match your own `DATABASE_URL` region (e.g. `["iad1"]` for `us-east-1` or `["fra1"]` for `eu-central-1`).
   - To push Google OAuth variables to Vercel and optionally deploy production explicitly:
     ```bash
     npm run oauth:wire -- --app-url https://<your-domain> --vercel --deploy
     ```
2. **Background Delta Sync (`/api/sync/cron`):**
   - Trigger `GET /api/sync/cron` with header `Authorization: Bearer <CRON_SECRET>` on your preferred schedule (see `.github/workflows/cloud-sync.yml` and `vercel.json`). The workflow logs only redacted account counts, never email addresses or calendar IDs.
3. **Authentication & Rate-Limiting Hygiene:**
   - Server authentication rejects missing, placeholder (`<...>`), or `< 20`-character `DAVECAL_OWNER_SECRET` values with `503`. Always use a high-entropy generated token (256-bit `vault init` default).
   - `POST /api/auth/login` enforces a bounded per-process limiter (10 failed attempts per 5-minute window). On serverless platforms (e.g. Vercel), in-memory limits apply per warm instance, and `Authorization: Bearer` API requests validate directly in middleware — configure WAF / reverse-proxy rate limiting on `/api/auth/login` and `/api/*` for internet-facing deployments.
   - Outside Vercel, `POST /api/auth/login` uses a single shared `"local"` failure counter (10 bad attempts temporarily lock `/api/auth/login` for 5 minutes) unless `DAVECAL_TRUST_PROXY=1` is set. Enable `DAVECAL_TRUST_PROXY=1` **only** behind a reverse proxy that overwrites incoming `X-Forwarded-For` / `X-Real-IP` headers and blocks direct client access to the app server.

---

## Development & Verification

```bash
npm run check:oss   # Scan tracked files for accidental PII, unapproved domains, or credentials
npm run typecheck   # TypeScript strict check
npm test            # Real-PGlite DB/API integration + unit test suite
npm run build       # Production Next.js build
```

## License

[MIT](./LICENSE)
