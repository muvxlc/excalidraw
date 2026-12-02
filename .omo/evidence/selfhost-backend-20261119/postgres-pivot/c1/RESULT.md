# C1 — Local Integration + PostgreSQL Backup/Restore Rehearsal (PASS, 2026-12-02)

- **Branch / Worktree:** `ulw/selfhost-c1-postgres-20261202` (`/Volumes/data/omo/excalidraw-wt/selfhost-c1-postgres-20261202`)
- **Integrated merge:** `daa7f03e` (B3 `95109c8b` + B2 `ef51ae8b`, merge base A3 `2be7aab9`; `master` untouched at `ff3a00b8`)
- **Staging status:** **NOT RUN** (local rehearsal only; no staging/Komodo/production/live authentik/Firebase changes)

## 1. Joint Integration Gates
- API integration tests (`vitest --config vitest.rules.config.mts api/tests`): **17/17 PASS**
- App tests (`encryptedPersistence.test.ts` 5/5 + `ownerDocuments.test.ts` 24/24): **29/29 PASS**
- Typecheck (`api` + root): **PASS (exit 0)**
- Changed-file ESLint (`--max-warnings=0` on `App.tsx`, `vite.config.mts`): **PASS (exit 0)**
- App build (`vite build`): **PASS (exit 0)**
- Compose validation (`docker compose -f deploy/selfhost-compose.yml config --quiet`): **PASS (exit 0)**

## 2. Same-Origin Routing & DB Isolation
- `GET /api/health` -> `200 {"ok":true}`
- `GET /api/ai/test` -> `200 {"upstream":"ai-stub","path":"/ai/test"}` (not shadowed by `/api/`)
- `GET /api/me` (unauthenticated) -> `401 {"code":"unauthenticated"}`
- `GET /socket.io/` -> `200 text/html` (not shadowed by `/api/`)
- Dedicated `postgres:16-alpine` container has **no public host port** (`5432/tcp` internal network only).

## 3. Backup, Restore & PITR Rehearsal (Measured Local Timings)
- **Targets (staging-size fixture; no production capacity claim):** Daily base + continuous WAL/PITR, 14-day encrypted offsite retention, RPO <= 5 min, RTO <= 30 min.
- **API/DB Restart:** `4202 ms`, `/api/health` `200`, manifest counts & SHA-256s identical.
- **`pg_dump -Fc` + encrypted offsite + `pg_restore --exit-on-error --no-owner`:** dump `227 ms`, encrypted archive `20320 B`, restore `225 ms`, manifest counts & SHA-256s identical.
- **WAL/PITR Recovery:** `pg_basebackup` `4098 ms`, PITR recovery & promote to `2026-12-02 11:59:49.874436+00` in `2167 ms` (well within 30 min RTO). Post-target unwanted row `doc_unwanted_after_target` absent; owner doc rev 2, room rev 1, share, and all 3 attachment SHA-256s preserved.

## 4. Real Chrome Verification (Against PITR-Recovered DB)
- **Share (`b2-2222...`):** `200` scene + `200` encrypted file (`c1-restored-share.png`)
- **Room (`b2-1111...`):** `200` scene + `200` encrypted file (`c1-restored-room.png`)
- **Owner Doc (`doc_c1_owner_1`):** OIDC sign-in -> `My documents` -> `Open C1 Rehearsal Owner Doc v2` -> `200` rev `2`, attachment SHA-256 `bc09c2590d2502c8ffaf1a3c09aa89df222e03d186a8daa0c7fce6321fb6e928` match (`c1-restored-owner-doc.png`).
