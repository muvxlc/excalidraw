import { execFileSync } from "node:child_process";

import { applyMigrations, createPool } from "../src/db.ts";

import type { Pool } from "pg";

export const dockerAvailable = (() => {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8" }).trim();

const waitForDatabase = (containerId: string) => {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      docker(
        "exec",
        containerId,
        "pg_isready",
        "-U",
        "postgres",
        "-d",
        "excalidraw",
      );
      return;
    } catch {
      execFileSync("sleep", ["0.3"]);
    }
  }
  throw new Error("postgres container never became ready");
};

export const startEmptyDatabase = async (migrate = true) => {
  const containerId = docker(
    "run",
    "--rm",
    "-d",
    "-P",
    "-e",
    "POSTGRES_PASSWORD=test",
    "-e",
    "POSTGRES_DB=excalidraw",
    "postgres:16-alpine",
  );
  waitForDatabase(containerId);
  const port = Number(docker("port", containerId, "5432/tcp").split(":").pop());
  const pool: Pool = createPool(
    `postgresql://postgres:test@127.0.0.1:${port}/excalidraw`,
  );
  const applied = migrate ? await applyMigrations(pool) : [];

  return {
    pool,
    applied,
    stop: async () => {
      await pool.end();
      docker("stop", containerId);
    },
    reset: async () => {
      await pool.query(
        "truncate admins, audit, documents, room_scenes, room_files restart identity cascade",
      );
    },
  };
};
