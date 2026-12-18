# Testing Conventions (`davecal`)

1. **Real PostgreSQL Verification (Zero Fake-DB Harnesses):**
   - Never build synthetic fake-DB or in-memory map mocks for SQL queries or sync flows.
   - Database and API integration tests run against **real PostgreSQL** (`@electric-sql/pglite` ephemeral Postgres instances in `tests/` or a real `DATABASE_URL` Postgres instance) executing the production SQL migrations in `src/server/db/migrations.ts`.
2. **Unit Tests Only for Pure Shared Helpers & Boundaries:**
   - Unit-test pure shared logic and boundaries: AES-256-GCM envelope encryption, `iCalUID` cross-account duplicate merging, overlap column layout packing, natural-language event parsing, conference URL extraction, `Slots` plain-text formatting, and timezone conversion math.
   - Prove API routes and sync mutations via real-Postgres integration tests (`node --test`).
3. **Non-Brittle Behavioral Assertions:**
   - Assert observable runtime behavior, HTTP responses, and persisted database state rather than source text, ASTs, exact SQL strings, mock-call order, or documentation files.
   - Enforce repository and open-source hygiene rules via `npm run check:oss` (`scripts/check-oss-hygiene.ts`).
4. **Local Verification Gate:**
   - Run `npm run check:oss`, `npm run typecheck`, `npm test`, and `npm run build` cleanly before opening or merging changes.
