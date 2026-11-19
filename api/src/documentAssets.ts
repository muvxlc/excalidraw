import { randomUUID } from "node:crypto";

import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import type { ApiResponse } from "./app.ts";

export type DocumentAssets = (scope: {
  readonly ownerUid: string;
  readonly documentId: string;
  readonly assetId?: string;
}) => Promise<ApiResponse>;

const URL_TTL_SECONDS = 300;

export const createDocumentAssets = (): DocumentAssets | undefined => {
  const { MINIO_ENDPOINT, MINIO_ACCESS_KEY, MINIO_SECRET_KEY, MINIO_BUCKET } =
    process.env;
  if (
    !MINIO_ENDPOINT &&
    !MINIO_ACCESS_KEY &&
    !MINIO_SECRET_KEY &&
    !MINIO_BUCKET
  ) {
    return undefined;
  }
  if (
    !MINIO_ENDPOINT ||
    !MINIO_ACCESS_KEY ||
    !MINIO_SECRET_KEY ||
    !MINIO_BUCKET
  ) {
    throw new TypeError(
      "Document assets require endpoint, access key, secret key and bucket",
    );
  }

  const endpoint = new URL(MINIO_ENDPOINT);
  if (
    !["http:", "https:"].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.pathname !== "/" ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new TypeError("MINIO_ENDPOINT must be an HTTP(S) origin");
  }
  const client = new S3Client({
    endpoint: endpoint.origin,
    forcePathStyle: true,
    credentials: {
      accessKeyId: MINIO_ACCESS_KEY,
      secretAccessKey: MINIO_SECRET_KEY,
    },
    region: process.env.MINIO_REGION ?? "us-east-1",
    requestChecksumCalculation: "WHEN_REQUIRED",
  });

  return async ({ ownerUid, documentId, assetId }) => {
    const id = assetId ?? randomUUID();
    // Encode the JWT subject as one reversible segment; route IDs are parsed separately.
    const owner = Buffer.from(ownerUid, "utf16le").toString("base64url");
    const object = {
      Bucket: MINIO_BUCKET,
      Key: `documents/${owner}/${documentId}/${id}`,
    };
    const command =
      assetId === undefined
        ? new PutObjectCommand(object)
        : new GetObjectCommand(object);
    const url = await getSignedUrl(client, command, {
      expiresIn: URL_TTL_SECONDS,
    });
    return {
      status: assetId === undefined ? 201 : 200,
      body: { assetId: id, url },
    };
  };
};
