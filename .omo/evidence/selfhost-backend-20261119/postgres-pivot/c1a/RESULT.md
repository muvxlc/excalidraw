# C1a — Local Account-Disable Enforcement Verification (PASS, 2026-12-02)

- **Branch / Worktree:** `ulw/selfhost-c1a-postgres-20261202` (`/Volumes/data/omo/excalidraw-wt/selfhost-c1a-postgres-20261202`)
- **Commit:** `b75e37055aa05c28ee4170182b82778c1b0d8057` (from C1 `b75e3705`)
- **Scope:** Local verification only (staging `https://draw-staging.bangkhan.com`, `master`, production, and live authentik untouched)
- **Owner Decision O4:** Maximum access window after account disablement = **60 seconds** (`60000 ms`)

## 1. Enforcement Design & O4 Timing Budget
- `api/src/verifyToken.ts` (`createAuthentikAccountStatusChecker` + `createJwksVerifier`) checks live account status (`GET /api/v3/core/users/?username=<sub_uid>`) after RS256 JWKS/claims verification on every authenticated request (`/me`, `/documents*`, `/admin/bootstrap`).
- **Default budget:** `ACCOUNT_STATUS_CACHE_TTL_MS=15000` + `ACCOUNT_STATUS_TIMEOUT_MS=5000` + `ACCOUNT_STATUS_CLOCK_ALLOWANCE_MS=5000` = **25000 ms <= 60000 ms** (`ACCOUNT_DISABLE_MAX_WINDOW_MS`). Startup fails fast if configured timing exceeds `ACCOUNT_DISABLE_MAX_WINDOW_MS`.
- **Fail-closed:** Missing `AUTHENTIK_API_TOKEN`, non-200 upstream HTTP, network/timeout errors, malformed/empty/ambiguous user results, or expired cache entries during upstream outage immediately reject authenticated access (`401 {"code":"unauthenticated"}`) without serving stale `active=true` cache entries.
- **Anonymous routes:** `/health`, `/rooms/*`, and `/shares/*` remain accessible without authentication.

## 2. Unit, Integration & Build Gates
- `vitest run --config vitest.rules.config.mts api/tests`: **4 files / 21 tests PASS** (real `postgres:16-alpine`)
- `npm --prefix api run typecheck` (`tsc --noEmit`): **PASS (exit 0)**
- Root `./node_modules/.bin/tsc`: **PASS (exit 0)**
- `eslint --max-warnings=0` on changed API/test files: **PASS (exit 0)**
- `docker compose -f deploy/selfhost-compose.yml config --quiet`: **PASS (exit 0)**
- `yarn build:app`: **PASS (exit 0)**

## 3. Local Real-Surface HTTP + PostgreSQL + Loopback OIDC Replay
(Run against real `node api/src/index.ts`, `postgres:16-alpine`, and loopback OIDC/Core-API server with `CACHE_TTL=3000ms`, `TIMEOUT=2000ms`, `CLOCK_ALLOWANCE=2000ms`; worst-case `7000ms <= 60000ms`)

| Check | Result | Timing / Evidence |
| --- | --- | --- |
| Over-budget startup (`58000+5000+5000 > 60000`) | **PASS (rejected)** | Exit code `1`, refused to start |
| Unconfigured `AUTHENTIK_API_TOKEN` | **PASS (fail-closed)** | `/health` `200`, `/me` `401 {"code":"unauthenticated"}` |
| Pre-disable `GET /me` (`ALICE_PRE`) | **PASS** | `200` `{"uid":"excalidraw-b1-alice","isAdmin":false}` |
| Pre-disable `PUT /documents/disablement-probe` | **PASS** | `201` `{"revision":1,"updatedAt":1796214648423}` |
| Post-disable `grant_type=refresh_token` | **PASS (denied)** | `400 {"error":"invalid_grant"}` in `2 ms` |
| Post-disable `GET /me` (`ALICE_PRE`) | **PASS (denied <= 60s)** | `401 {"code":"unauthenticated"}` at `T0 + 3156 ms` |
| Post-disable `PUT /documents/disablement-probe` | **PASS (denied <= 60s)** | `401 {"code":"unauthenticated"}` at `T0 + 3157 ms`; DB stays `1|Before disable` |
| Enabled control `bob` (`/me`, `PUT /documents`, refresh) | **PASS** | `/me` `200`, `PUT` `200 rev 2`, refresh `200`, rotated `/me` `200` |
| Anonymous `/health` & `/rooms/c1a-anon-room` | **PASS** | `/health` `200`, `PUT` `201`, `GET` `200` |
| Upstream status outage (`503`) after cache expiry | **PASS (fail-closed)** | `bob` `/me` `401`; `/health` `200`; `/rooms/c1a-anon-room` `200` |
| Log redaction audit | **PASS** | `0` JWTs, `0` service tokens, `0` Authorization/Bearer strings in API logs |

## 4. Cleanup Receipt
- API child PID stopped (`kill -0` false): `true`
- Loopback OIDC/status server stopped: `true`
- QA PostgreSQL container stopped (`c6048a7c11c4`) and `docker ps` leftover count: `""`
