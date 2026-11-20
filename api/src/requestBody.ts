import { MAX_FILE_BYTES } from "./attachmentStorage.ts";

import type { IncomingMessage } from "node:http";

// Bound JSON wire bytes separately: encrypted scenes include base64 overhead.
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const binaryRoute =
  /^(?:\/documents\/[^/]+\/assets|\/(?:rooms|shares)\/[^/]+\/files)\/[^/]+$/;

export class BodyTooLarge extends Error {
  readonly name = "BodyTooLarge";
  readonly binary: boolean;
  constructor(binary: boolean) {
    super("request body too large");
    this.binary = binary;
  }
}

export const readRequestBody = async (
  request: IncomingMessage,
  path: string,
): Promise<unknown> => {
  const binary = request.method === "PUT" && binaryRoute.test(path);
  const limit = binary ? MAX_FILE_BYTES : MAX_JSON_BYTES;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (Buffer.isBuffer(chunk)) {
      size += chunk.length;
      if (size > limit) {
        request.resume();
        throw new BodyTooLarge(binary);
      }
      chunks.push(chunk);
    }
  }
  if (binary) {
    return Buffer.concat(chunks, size);
  }
  return size
    ? JSON.parse(Buffer.concat(chunks, size).toString("utf8"))
    : undefined;
};
