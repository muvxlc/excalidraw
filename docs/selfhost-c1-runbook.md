# Self-Hosted Excalidraw (C1) — Compose & PostgreSQL Backup/Restore Runbook

## 1. Architecture & Isolation
- **Web (`web`)**: Nginx serving built `excalidraw-app` static assets + same-origin reverse proxy:
  - `/api/ai/` -> `__AI_UPSTREAM__/` (longer prefix, never shadowed by `/api/`)
  - `/api/` -> `__API_UPSTREAM__/` (strips `/api/`, `client_max_body_size 9m`, `60s` read/send timeouts)
  - `/` -> SPA fallback (`/index.html`)
- **API (`api`)**: Node 22 (`api/src/index.ts`), non-root `node` user, connects only to internal `backend` network.
- **Database (`db`)**: Dedicated `postgres:16-alpine` instance, **separate from authentik DB**, with **no public host port**. WAL archiving enabled (`wal_level=replica`, `archive_mode=on`).
- **Relay (`relay`)**: Unchanged `excalidraw-room` WebSocket relay on its own port (`127.0.0.1:3002` locally, or dedicated reverse-proxy host in staging), never shadowed by `/api/`.
- **Secrets**: Passed only via environment / secret references (`POSTGRES_PASSWORD`, `AUTHENTIK_ISSUER`, `AUTHENTIK_CLIENT_ID`, `AUTHENTIK_API_TOKEN`, `EXCALIDRAW_BOOTSTRAP_TOKEN`, `AI_PROXY_KEY`). Never committed to git.
- **Account-Disable Enforcement (O4 <= 60s)**: `api` enforces `is_active` lookup via Authentik Core API (`AUTHENTIK_API_TOKEN`, `AUTHENTIK_API_URL` defaulting to `AUTHENTIK_ISSUER` origin) with `ACCOUNT_STATUS_CACHE_TTL_MS` (default `15000`) + `ACCOUNT_STATUS_TIMEOUT_MS` (`5000`) + `ACCOUNT_STATUS_CLOCK_ALLOWANCE_MS` (`5000`) <= `ACCOUNT_DISABLE_MAX_WINDOW_MS` (`60000`). Missing or unreachable account status fails closed (`401`) on authenticated routes while anonymous `/health`, `/rooms/*`, and `/shares/*` remain accessible.
- **Cutover/Rollback Write Freeze**: Set `EXCALIDRAW_FREEZE_WRITES=true` on `api` before draining and taking post-cutover backups; mutation routes return `503` (`Retry-After: 5`, `{"code":"writes-frozen"}`) while `GET` reads, `/health`, and `/me` remain available.

## 2. Backup Schedule, Retention & Recovery Targets
- **Base backup**: Daily `pg_dump -Fc` (and `pg_basebackup` for PITR base) encrypted outside the primary DB volume (e.g., `gpg`/`age` to offsite object storage or separate backup volume).
- **Continuous WAL**: Archived via `archive_command` to `/var/lib/postgresql/wal_archive` and synced offsite.
- **Retention proposal**: **14 days** of daily base backups + WAL segments.
- **Targets (staging-size fixture; no production capacity claim)**:
  - **RPO**: <= 5 minutes (bounded by WAL segment switch/archive interval).
  - **RTO**: <= 30 minutes (container/volume restore + `pg_restore` or PITR replay + `/api/health` + smoke verification).

## 3. Compose Validation & Health Check
```bash
POSTGRES_PASSWORD=redacted AUTHENTIK_ISSUER=http://127.0.0.1:9000 AUTHENTIK_CLIENT_ID=excalidraw \
  docker compose -f deploy/selfhost-compose.yml config --quiet
curl -i http://127.0.0.1:3080/api/health
```

## 4. Logical Backup & Restore (`pg_dump` / `pg_restore`)
```bash
# Dump
docker exec -e PGPASSWORD="$POSTGRES_PASSWORD" <db-container> \
  pg_dump -U excalidraw -d excalidraw -Fc -f /tmp/excalidraw.dump

# Restore into fresh isolated DB
docker exec -e PGPASSWORD="$POSTGRES_PASSWORD" <restore-db-container> \
  pg_restore --exit-on-error --no-owner -U excalidraw -d excalidraw_restore /tmp/excalidraw.dump
```

## 5. Physical Base Backup & WAL/PITR Recovery
1. Take base backup:
   `pg_basebackup -U excalidraw -D /backups/base -Fp -Xs -P`
2. Record target recovery timestamp or LSN (`SELECT now(), pg_current_wal_lsn();`) before any unwanted write/drop.
3. Force WAL segment switch (`SELECT pg_switch_wal();`).
4. Provision fresh Postgres data dir from `/backups/base`, create `recovery.signal`, and set in `postgresql.auto.conf`:
   ```
   restore_command = 'cp /var/lib/postgresql/wal_archive/%f %p'
   recovery_target_time = '<TARGET_TIMESTAMP>'
   recovery_target_action = 'promote'
   ```
5. Start Postgres, verify target rows exist and post-target unwanted writes are absent, then verify via API + browser reopen (owner document revision, room/share scene, and attachment SHA-256).
