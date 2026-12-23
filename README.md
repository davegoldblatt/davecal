# davecal

A fast, keyboard-driven calendar for people juggling multiple Google accounts. Runs locally as a Mac menu-bar app, or self-hosted on the web.

<p>
  <a href="https://github.com/davegoldblatt/davecal/releases/latest/download/davecal-arm64.dmg">
    <img src="https://img.shields.io/badge/Download_davecal.dmg-macOS_Apple_Silicon-0d1017?style=for-the-badge&logo=apple&logoColor=white" alt="Download davecal.dmg for macOS (Apple Silicon)" />
  </a>
  &nbsp;
  <a href="https://vercel.com/new/clone?repository-url=https://github.com/davegoldblatt/davecal&env=DATABASE_URL,DAVECAL_OWNER_SECRET,DAVECAL_ENVELOPE_KEY,CRON_SECRET,GOOGLE_CLIENT_ID,GOOGLE_CLIENT_SECRET,DAVECAL_APP_ORIGIN&envDescription=PostgreSQL%2C%20auth%2C%20and%20Google%20OAuth%20variables&envLink=https://github.com/davegoldblatt/davecal%23self-hosting-on-the-web">
    <img src="https://vercel.com/button" alt="Deploy with Vercel" />
  </a>
</p>

If you have a personal Gmail and one or two work Google Workspace accounts, seeing your real week usually means keeping three browser tabs open, forwarding invites to yourself, or paying monthly for a SaaS calendar that stores your schedule on someone else's servers.

**davecal** puts all of your Google accounts onto one grid, merges duplicate cross-account invites into a single card, gives you Vim/Vimcal-style single-key navigation, and puts a countdown + `Cmd+Shift+J` call joiner in the macOS menu bar. On macOS, everything runs on your machine in an embedded Postgres database (`PGlite`) with tokens stored in Keychain.

---

## Install on macOS (Apple Silicon)

1. Download [`davecal-arm64.dmg`](https://github.com/davegoldblatt/davecal/releases/latest/download/davecal-arm64.dmg) (checksums in [Releases](https://github.com/davegoldblatt/davecal/releases/latest)) and drag **`davecal.app`** into **Applications**.
2. Open **`davecal.app`**. Because the build isn't notarized with an Apple Developer ID certificate yet, macOS will block the very first launch — open **System Settings → Privacy & Security → Open Anyway** (or run `xattr -dr com.apple.quarantine /Applications/davecal.app` once).
3. Click **Connect Google Calendar** and sign into as many Google accounts as you want.

---

## What It Does

- **All your Google accounts on one grid:** Each account gets its own color and badge. Toggle accounts with `Cmd+1..9`, solo one with `Opt+1..9` (`Cmd+0` to show all), and stop seeing triplicate blocks when you're invited on two addresses — matching `iCalUID` invites collapse into one card showing every account badge.
- **Instant local UI:** Week flips, account toggles, and search across thousands of events read straight from local IndexedDB cache while background delta sync pulls changes quietly.
- **Menu-bar countdown & one-key call join:** Shows time left until your next meeting in the macOS menu bar, pops a small pre-meeting heads-up card before calls start, and lets you hit `Cmd+Shift+J` from anywhere to jump straight into Google Meet, Zoom, Teams, or Webex.
- **Drag-to-copy availability (`a`) & extra timezones (`z`):** Press `a`, drag across open pockets on the grid, and copy clean plain-text availability in up to five timezones. Press `z` to add secondary timezone columns alongside your local gutter.

### Keyboard Shortcuts

| Key | Action |
| :--- | :--- |
| `h` / `l` (or `←` / `→`) | Previous / next day, multi-day span, week, or month |
| `j` / `k` | Cycle through visible events |
| `t` | Jump to today |
| `d` / `w` / `m` / `2`–`7` | Switch between Day, Week, Month, and 2–7 day views |
| `c` | Quick-create with natural language (`"Coffee with alex@example.com Thu 2pm 45m"`), plus Google Meet / Zoom / Teams / custom video call options (`Opt+M` or `Cmd+Shift+M`) |
| `e` / `Backspace` | Edit or delete selected event |
| `y` / `n` / `m` (on event) | RSVP Yes / No / Maybe |
| `s` or `/` | Instant local search |
| `a` | Drag on the grid to copy plain-text availability slots |
| `z` | Add or manage secondary timezone columns |
| `Cmd+K` | Command Center (views, accounts, natural-language date jumps like `"next tuesday"`) |
| `F` | Shortcut cheat sheet |
| `Cmd+Shift+J` (macOS app) | Global shortcut to join your current or next video call |

---

## Running from Source

Requires **Node.js 22+**. No external Postgres setup needed — local dev uses embedded `@electric-sql/pglite` in `.data/pglite`.

```bash
git clone https://github.com/davegoldblatt/davecal.git
cd davecal
npm install

# Generate local auth & encryption keys in .env.local
npm run vault -- init --env-only

# Start the web app on http://localhost:3141
npm run dev
```

Sign in at [http://localhost:3141](http://localhost:3141) with the `DAVECAL_OWNER_SECRET` written to `.env.local`.

To connect Google Calendar in a local source build (or a self-hosted web deploy), create a Google OAuth client in the [Google Cloud Console](https://console.cloud.google.com/):

1. Enable the **Google Calendar API**.
2. Under **Google Auth Platform → Audience**, add the Google email addresses you want to connect under **Test users** (or publish the app if you don't want 7-day testing token expiry).
3. Create a **Web application** OAuth client with redirect URI `http://localhost:3141/api/accounts/oauth/callback` (or `https://<your-domain>/api/accounts/oauth/callback` in the cloud).
4. Add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` to `.env.local` (or run `npm run oauth:wire -- --app-url http://localhost:3141 --env-only`), restart `npm run dev`, and click **`+ Connect Google Account`**.

### Desktop App in Dev / Building Your Own `.dmg`

```bash
# Run the Electron shell + menu bar against localhost:3141
npm run electron:dev

# Package a standalone release/davecal-arm64.dmg + .zip
npm run electron:build -- --dmg
```

*(Optional: if you use macOS Keychain + 1Password CLI (`op`) together, `npm run vault -- init` without `--env-only` mirrors your keys and encrypted refresh-token backups across both.)*

---

## Self-Hosting on the Web

If you also want your calendar reachable from a browser on any machine (or want the Mac app synced against a cloud database instead of local PGlite):

1. Create a PostgreSQL database (Neon, Supabase, RDS, etc.).
2. Set `DATABASE_URL`, `DAVECAL_OWNER_SECRET` (20+ chars — grab one from `npm run vault -- init --env-only`), `DAVECAL_ENVELOPE_KEY`, `CRON_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `DAVECAL_APP_ORIGIN=https://<your-domain>`.
3. **Match your Vercel region to your database:** `vercel.json` defaults to `"regions": ["pdx1"]` (`us-west-2`). Change `"regions"` in `vercel.json` to match where your Postgres instance lives (`"iad1"` for `us-east-1`, `"fra1"` for `eu-central-1`, etc.) so delta polls stay fast.
4. Schedule `GET /api/sync/cron` with `Authorization: Bearer <CRON_SECRET>` for background Google sync (see `.github/workflows/cloud-sync.yml` and `vercel.json`).
5. If you run behind your own reverse proxy outside Vercel and want per-IP login rate limiting instead of a single process counter, set `DAVECAL_TRUST_PROXY=1` only when your proxy overwrites `X-Forwarded-For` / `X-Real-IP`.

---

## Checks & Tests

```bash
npm run typecheck   # TypeScript check
npm test            # Integration (real PGlite) + unit tests
npm run build       # Production Next.js build
npm run check:oss   # Repo secret / PII hygiene check
```

## License

[MIT](./LICENSE) — built for personal use and shared as-is. Not affiliated with Google or Vimcal.
