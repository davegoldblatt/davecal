# davecal

A fast, keyboard-driven calendar for people juggling multiple Google accounts. Runs locally on **macOS** (menu-bar app with embedded Postgres), natively on **iPhone & iPad** (on-device SQLite + Keychain PKCE), or self-hosted on the web.

<p>
  <a href="https://github.com/davegoldblatt/davecal/releases/latest/download/davecal-arm64.dmg">
    <img src="https://img.shields.io/badge/Download_davecal.dmg-macOS_Apple_Silicon-0d1017?style=for-the-badge&logo=apple&logoColor=white" alt="Download davecal.dmg for macOS (Apple Silicon)" />
  </a>
  &nbsp;
  <a href="https://github.com/davegoldblatt/davecal/releases/latest">
    <img src="https://img.shields.io/badge/iOS_Simulator_%26_Unsigned_IPA-Releases-1d4ed8?style=for-the-badge&logo=apple&logoColor=white" alt="iOS Simulator and Unsigned IPA on GitHub Releases" />
  </a>
  &nbsp;
  <a href="https://vercel.com/new/clone?repository-url=https://github.com/davegoldblatt/davecal&env=DATABASE_URL,DAVECAL_OWNER_SECRET,DAVECAL_ENVELOPE_KEY,CRON_SECRET,GOOGLE_CLIENT_ID,GOOGLE_CLIENT_SECRET,DAVECAL_APP_ORIGIN&envDescription=PostgreSQL%2C%20auth%2C%20and%20Google%20OAuth%20variables&envLink=https://github.com/davegoldblatt/davecal%23self-hosting-on-the-web">
    <img src="https://vercel.com/button" alt="Deploy with Vercel" />
  </a>
</p>

If you have a personal Gmail and one or two work Google Workspace accounts, seeing your real week usually means keeping three browser tabs open, forwarding invites to yourself, or paying monthly for a SaaS calendar that stores your schedule on someone else's servers.

**davecal** puts all of your Google accounts onto one grid, collapses duplicate cross-account invites into a single card, gives you Vim/Vimcal-style single-key shortcuts on Mac and iPad, and keeps your tokens in your own macOS or iOS Keychain.

---

## Install on macOS (Apple Silicon)

1. Download [`davecal-arm64.dmg`](https://github.com/davegoldblatt/davecal/releases/latest/download/davecal-arm64.dmg) (checksums in [`SHA256SUMS.txt`](https://github.com/davegoldblatt/davecal/releases/latest/download/SHA256SUMS.txt)) and drag **`davecal.app`** into **Applications**.
2. Open **`davecal.app`**. Because the build is ad-hoc signed rather than notarized with a paid Developer ID certificate, macOS will block the very first launch — open **System Settings → Privacy & Security → Open Anyway** (or run `xattr -dr com.apple.quarantine /Applications/davecal.app` once).
3. Click **Connect Google Calendar** and sign into as many Google accounts as you want.

---

## Install on iPhone & iPad (iOS / iPadOS)

Every [GitHub Release](https://github.com/davegoldblatt/davecal/releases/latest) ships two separate arm64 iOS artifacts alongside the macOS DMG:

- **[`davecal-ios-simulator-arm64.tar.gz`](https://github.com/davegoldblatt/davecal/releases/latest/download/davecal-ios-simulator-arm64.tar.gz)** — prebuilt `davecal.app` for the Xcode iOS Simulator on Apple Silicon Macs.
- **[`davecal-ios-unsigned.ipa`](https://github.com/davegoldblatt/davecal/releases/latest/download/davecal-ios-unsigned.ipa)** — unsigned `iphoneos` `Payload/davecal.app` archive ready to sign with your own Apple ID or Apple Developer certificate.

### Option A — Run in iOS Simulator (Apple Silicon Mac)

```bash
tar -xzf davecal-ios-simulator-arm64.tar.gz
open -a Simulator
xcrun simctl install booted davecal.app
xcrun simctl launch booted com.davegoldblatt.davecal.ios
```

### Option B — Sign & Install `davecal-ios-unsigned.ipa` on Your iPhone or iPad

iOS requires physical-device apps to be signed for your device. You can re-sign and install `davecal-ios-unsigned.ipa` without rebuilding from source:

- **AltStore / SideStore / Sideloadly (free Apple ID or paid Developer account):** Open `davecal-ios-unsigned.ipa` directly in AltStore, SideStore, or Sideloadly — these tools re-sign the `.ipa` with your Apple ID and install it onto your iPhone or iPad in one step.
- **Xcode / Apple Configurator (already-signed `.ipa`):** If you re-sign `davecal-ios-unsigned.ipa` with your own provisioning profile and certificate (for example via `codesign` or `fastlane sigh resign`), install the signed `.ipa` from **Xcode → Window → Devices and Simulators** or **Apple Configurator**.

### Option C — Build & Install Directly from Source with Xcode

```bash
git clone https://github.com/davegoldblatt/davecal.git
cd davecal
npm install
cd mobile
npx expo run:ios --device
```

Select your Personal Team (free Apple ID) or Apple Developer Team in Xcode signing settings when prompted.

### Connecting Google Calendar on iOS (One-Screen Client ID Setup)

In **On-Device Google OAuth (PKCE)** mode, your iPhone or iPad talks directly to Google Calendar with no middleman server and stores refresh tokens in iOS Keychain (`AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`). Bring your own free Google **iOS** OAuth Client ID once on the onboarding screen — no rebuild needed:

1. Open **`davecal`** on your iPhone, iPad, or Simulator and tap **Copy** next to the displayed **Bundle ID** on the onboarding screen. *(Note: tools like AltStore, SideStore, or Xcode Personal Team signing append a team suffix to the default `com.davegoldblatt.davecal.ios` bundle ID; the onboarding screen automatically detects and copies your live runtime Bundle ID so it matches.)*
2. In [Google Cloud Console](https://console.cloud.google.com/), enable the **Google Calendar API**, add your Google accounts under **Google Auth Platform → Audience → Test users** (or publish the app), and create an **OAuth client ID → Application type: iOS** using that exact copied **Bundle ID**.
3. Paste `<project-id>.apps.googleusercontent.com` into the onboarding screen and tap **Continue with Google PKCE**.

*(Prefer connecting to your own self-hosted `davecal` server instead? Switch the onboarding toggle to **Self-Hosted Cloud** and enter your `https://` server URL and `DAVECAL_OWNER_SECRET`.)*

---

## What It Does

- **All your Google accounts on one grid:** Each account gets its own color and badge. Toggle accounts with `Cmd+1..9`, solo one with `Opt+1..9` (`Cmd+0` to show all), and collapse duplicate cross-account invites sharing an `iCalUID` into one card showing every participating account badge.
- **Offline-first local speed:** Desktop runs on embedded Postgres (`PGlite`); iOS runs on per-connection on-device SQLite with optimistic create, drag-to-reschedule, edit, delete, and per-account RSVP.
- **Countdown, pre-meeting alerts & one-tap call join:** Shows a live countdown to your active or next invited meeting (in the macOS menu bar and at the top of the iOS workspace, with a conflict picker when calls overlap), fires local pre-meeting notifications for invited meetings and personal appointments without spamming shared team feeds, and joins Google Meet, Zoom, Teams, or Webex in one tap or shortcut.
- **Availability slots (`a`) & 1–5 timezones (`z`):** Tap or sweep open pockets on the grid — automatically trimmed around busy blocks — and copy or share clean plain-text availability across up to five IANA timezones.
- **12 Chromatic Editions with live preview & `A↔B` swap (`Shift+T`):** Preview all 12 light and dark themes live over your schedule, pin a secondary edition, and swap `A↔B` in one tap.

### Keyboard Shortcuts (macOS, Web & iPad Hardware Keyboard)

| Key | Action |
| :--- | :--- |
| `h` / `l` (or `←` / `→`) | Previous / next day, multi-day span, week, or month |
| `j` / `k` | Cycle through visible events |
| `t` | Jump to today |
| `d` / `w` / `m` / `2`–`7` | Switch between Day, Week, Month, and 2–7 day views |
| `c` | Quick-create with natural language (`"Coffee with alex@example.com Thu 2pm 45m +meet"`), video toggle (`Opt+M` / `Cmd+Shift+M`), and 15m time editor (`Opt+T`) |
| `Enter` / `e` / `Backspace` | Open details, edit, or delete selected event |
| `y` / `n` / `m` (on event) | RSVP Yes / No / Maybe on the active or pinned account copy |
| `v` | Join verified HTTPS video call for the selected, active, or upcoming meeting |
| `s` or `/` | Instant local search (with one-tap hidden-account search & auto-reveal) |
| `a` | Availability slots mode (`Cmd+C` to copy formatted availability) |
| `z` | Toggle secondary timezone gutter (1–5 IANA timezones) |
| `Shift+T` | 12-theme Chromatic Gallery (arrows to live-preview, `Enter` to apply, `Esc` to revert) |
| `Cmd+K` | Command Center (views, accounts, themes, natural-language date jumps like `"next tuesday"`) |
| `Cmd+R` | Sync calendars now |
| `F` or `?` | Shortcut cheat sheet |
| `Cmd+Shift+J` (macOS app) | Global system shortcut to join your current or next video call |

---

## Running Web & Desktop from Source

Requires **Node.js 22+**. Local web/desktop dev uses embedded `@electric-sql/pglite` in `.data/pglite` — no external Postgres setup needed.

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

To connect Google Calendar in a local web build (or self-hosted deploy), create a **Web application** OAuth client in [Google Cloud Console](https://console.cloud.google.com/) with redirect URI `http://localhost:3141/api/accounts/oauth/callback` (or `https://<your-domain>/api/accounts/oauth/callback`), add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` to `.env.local`, and restart `npm run dev`.

```bash
# Run the Electron shell + menu bar against localhost:3141
npm run electron:dev

# Package release/davecal-arm64.dmg + davecal-arm64.zip
npm run electron:build -- --dmg
```

---

## Self-Hosting on the Web (and Cloud Sync Mode)

If you want your calendar reachable from any browser — or want the macOS and iOS apps synced against a shared Postgres database instead of on-device storage:

1. Create a PostgreSQL database (Neon, Supabase, RDS, etc.).
2. Set `DATABASE_URL`, `DAVECAL_OWNER_SECRET` (20+ chars — grab one from `npm run vault -- init --env-only`), `DAVECAL_ENVELOPE_KEY`, `CRON_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `DAVECAL_APP_ORIGIN=https://<your-domain>`.
3. **Match your Vercel region to your database:** `vercel.json` defaults to `"regions": ["pdx1"]` (`us-west-2`). Update `"regions"` in `vercel.json` to match your Postgres region (`"iad1"`, `"fra1"`, etc.) so delta polls stay fast.
4. Schedule `GET /api/sync/cron` with `Authorization: Bearer <CRON_SECRET>` for background Google sync (see `.github/workflows/cloud-sync.yml` and `vercel.json`).
5. Outside Vercel, set `DAVECAL_TRUST_PROXY=1` only when running behind a reverse proxy you control that overwrites `X-Forwarded-For` / `X-Real-IP`.

---

## Checks & Tests

```bash
npm run check:oss         # Repo secret & PII hygiene check
npm run typecheck         # Web + server + Electron TypeScript check
npm run typecheck:mobile  # iOS no-DOM strict TypeScript check
npm test                  # Web + server + release pipeline tests
npm run test:mobile       # iOS parity, sync, writeback & storage tests
npm run export:ios        # Production Hermes iOS bundle check
```

## License

[MIT](./LICENSE) — built for personal use and shared as-is. Not affiliated with Google or Vimcal.
