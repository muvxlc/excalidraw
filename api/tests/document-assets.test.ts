import { z } from "zod";

import { handleRequest } from "../src/app.ts";
import { createDocumentAssets } from "../src/documentAssets.ts";

import { startEmptyDatabase } from "./harness.ts";
import { startPrivateMinio } from "./minioFixture.ts";

import type { ApiDeps, ApiRequest } from "../src/app.ts";

const signedAsset = z.object({ assetId: z.string().uuid(), url: z.url() });

afterEach(() => vi.unstubAllEnvs());

it("round-trips owner bytes through signed MinIO URLs and denies unsigned reads", async () => {
  const minio = await startPrivateMinio();
  try {
    const database = await startEmptyDatabase();
    try {
      vi.stubEnv("MINIO_ENDPOINT", minio.endpoint);
      vi.stubEnv("MINIO_ACCESS_KEY", minio.accessKeyId);
      vi.stubEnv("MINIO_SECRET_KEY", minio.secretAccessKey);
      vi.stubEnv("MINIO_BUCKET", minio.bucket);
      vi.stubEnv("MINIO_REGION", minio.region);
      const deps: ApiDeps = {
        pool: database.pool,
        verifyToken: async (uid) => ({ uid }),
        bootstrapToken: "",
        documentAssets: createDocumentAssets(),
      };
      const request = (uid: string, input: ApiRequest) =>
        handleRequest({ ...input, authorization: `Bearer ${uid}` }, deps);
      const path = "/documents/asset-doc";
      const create = {
        method: "PUT",
        path,
        body: {
          title: "Assets",
          scene: { elements: [] },
          baseRevision: 0,
          assetRefs: [],
        },
      };
      expect((await request("alice", create)).status).toBe(201);
      const signedUpload = await request("alice", {
        method: "POST",
        path: `${path}/assets`,
      });
      expect(signedUpload.status).toBe(201);
      const upload = signedAsset.parse(signedUpload.body);
      const assetPath = `${path}/assets/${upload.assetId}`;
      const signedDownload = await request("alice", {
        method: "GET",
        path: assetPath,
      });
      expect(signedDownload.status).toBe(200);
      const download = signedAsset.parse(signedDownload.body);
      expect(download.assetId).toBe(upload.assetId);

      const bytes = Uint8Array.of(0, 255, 128, 10, 13, 65);
      const put = await fetch(upload.url, {
        method: "PUT",
        body: bytes,
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      });
      expect(put.status).toBe(200);
      const get = await fetch(download.url, {
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      });
      expect(get.status).toBe(200);
      expect(new Uint8Array(await get.arrayBuffer())).toEqual(bytes);

      const unsigned = new URL(download.url);
      unsigned.search = "";
      const anonymous = await fetch(unsigned, {
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      });
      expect(anonymous.status).toBe(403);
      expect(await anonymous.text()).toContain("<Code>AccessDenied</Code>");

      const missing = { status: 404, body: { code: "document-not-found" } };
      for (const path of [
        assetPath,
        `/documents/missing/assets/${upload.assetId}`,
      ]) {
        expect(await request("bob", { method: "GET", path })).toEqual(missing);
      }
      expect((await request("bob", create)).status).toBe(201);
      const bobDownload = await request("bob", {
        method: "GET",
        path: assetPath,
      });
      expect(bobDownload.status).toBe(200);
      const bobGet = await fetch(signedAsset.parse(bobDownload.body).url, {
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      });
      expect(bobGet.status).toBe(404);
      expect(await bobGet.text()).toContain("<Code>NoSuchKey</Code>");
    } finally {
      await database.stop();
    }
  } finally {
    minio.stop();
  }
}, 150_000);
