import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";

import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";

import { docker } from "./harness.ts";

class MinioFixtureError extends Error {}

export const startPrivateMinio = async () => {
  const image = process.env.A3_MINIO_TEST_IMAGE;
  const hint =
    "Load an approved MinIO image into local Docker and set A3_MINIO_TEST_IMAGE to its local reference. No image will be pulled.";
  if (!image || image.startsWith("-")) {
    throw new MinioFixtureError(hint);
  }

  const resolved = (() => {
    try {
      return docker("image", "inspect", "--format", "{{.Id}}", image);
    } catch (error) {
      throw new MinioFixtureError(
        `Cannot inspect local MinIO image '${image}'. ${hint}`,
        {
          cause: error,
        },
      );
    }
  })();
  const accessKeyId = "fixture-admin";
  const secretAccessKey = randomUUID();
  const bucket = "qa-private";
  const region = "us-east-1";
  const container = docker(
    "run",
    "--rm",
    "--pull=never",
    "-d",
    "-p",
    "127.0.0.1::9000",
    "--tmpfs",
    "/data",
    "-e",
    `MINIO_ROOT_USER=${accessKeyId}`,
    "-e",
    `MINIO_ROOT_PASSWORD=${secretAccessKey}`,
    "--entrypoint",
    "minio",
    resolved,
    "server",
    "/data",
  );
  let endpoint: string | undefined;
  const stop = () => {
    docker("stop", container);
    process.stdout.write(
      `MinIO stopped ${JSON.stringify({ container, endpoint })}\n`,
    );
  };

  try {
    endpoint = `http://${docker("port", container, "9000/tcp")}`;
    process.stdout.write(
      `MinIO started ${JSON.stringify({
        container,
        endpoint,
        image: resolved,
      })}\n`,
    );
    const deadline = AbortSignal.timeout(30_000);
    while (!deadline.aborted) {
      const response = await fetch(`${endpoint}/minio/health/ready`, {
        method: "HEAD",
        signal: AbortSignal.any([deadline, AbortSignal.timeout(1_000)]),
      }).catch((error: unknown) => {
        if (
          error instanceof TypeError ||
          (error instanceof DOMException && error.name === "TimeoutError")
        ) {
          return undefined;
        }
        throw error;
      });
      if (response?.ok) {
        const client = new S3Client({
          endpoint,
          region,
          forcePathStyle: true,
          credentials: { accessKeyId, secretAccessKey },
          maxAttempts: 1,
        });
        try {
          // CreateBucket grants no anonymous access; do not install a bucket policy.
          await client.send(new CreateBucketCommand({ Bucket: bucket }), {
            abortSignal: AbortSignal.timeout(5_000),
          });
        } finally {
          client.destroy();
        }
        return { endpoint, accessKeyId, secretAccessKey, bucket, region, stop };
      }
      await setTimeout(200);
    }
    throw new MinioFixtureError(`MinIO readiness timed out at ${endpoint}`);
  } catch (error) {
    stop();
    throw error;
  }
};
