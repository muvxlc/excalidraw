# Document API

Run with Node 22+ (`npm ci`, then `npm start` in `api/`). The API applies its PostgreSQL migrations at startup. Document routes require a bearer JWT; the server derives ownership from the verified `sub`.

- `PUT /documents/:id` takes `{title, baseRevision, scene, assetRefs}`. `scene` contains an `elements` array; each asset ref contains `{ownerUid, documentId, assetId}` and must match the authenticated document scope. An unused ID with base revision `0` starts at revision `1` (`201`). Updates return `200` and increment the revision atomically. Both return `{revision, updatedAt}`. A stale owner save returns `409` with `currentRevision`; foreign reads/writes return the same `404` as a missing document. A base-zero write to an unused ID is a create, not a lookup.
- `GET /documents/:id` returns `{id, ownerUid, title, revision, updatedAt, scene, assetRefs}`. Document and asset IDs accept 1–128 ASCII letters, digits, underscores, or hyphens.
- `POST /documents/:id/assets` returns `201` with `{assetId, url}` for a direct binary PUT; the server assigns the ID. `GET /documents/:id/assets/:assetId` returns `200` with `{assetId, url}` for a direct GET. URLs expire after 300 seconds. Signing a URL does not confirm object existence or upload completion.

Set `MINIO_ENDPOINT` to the HTTP(S) origin reachable by clients, plus `MINIO_BUCKET`, `MINIO_ACCESS_KEY`, and `MINIO_SECRET_KEY`. Optional `MINIO_REGION` defaults to `us-east-1`. Provision the bucket with anonymous access disabled; grant the API credentials only the required object PUT/GET permissions. Configure bucket CORS for the app origin if cross-origin browser access is needed. Without MinIO settings, owned asset routes return `503`. Documents and files are not end-to-end encrypted.
