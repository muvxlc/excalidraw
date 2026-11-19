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

export const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8", timeout: 15_000 }).trim();

const waitForDatabase = (containerId: string) => {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      docker(
        "exec",
        containerId,
        "pg_isready",
        "-h",
        "127.0.0.1",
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
    "--pull=never",
    "-d",
    "-p",
    "127.0.0.1::5432",
    "-e",
    "POSTGRES_PASSWORD=test",
    "-e",
    "POSTGRES_DB=excalidraw",
    "postgres:16-alpine",
  );
  let pool: Pool | undefined;
  try {
    waitForDatabase(containerId);
    const port = Number(
      docker("port", containerId, "5432/tcp").split(":").pop(),
    );
    const database = createPool(
      `postgresql://postgres:test@127.0.0.1:${port}/excalidraw`,
    );
    pool = database;
    const applied = migrate ? await applyMigrations(database) : [];

    return {
      pool: database,
      applied,
      stop: async () => {
        try {
          await database.end();
        } finally {
          docker("stop", containerId);
        }
      },
      reset: async () => {
        await database.query(
          "truncate admins, audit, documents, room_scenes, room_files restart identity cascade",
        );
      },
    };
  } catch (error) {
    try {
      await pool?.end();
    } finally {
      docker("stop", containerId);
    }
    throw error;
  }
};
