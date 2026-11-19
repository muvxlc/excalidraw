// @vitest-environment node
import { execFileSync } from "node:child_process";

import { applyMigrations, createPool } from "../src/db.ts";

import type { Pool } from "pg";

const dockerAvailable = (() => {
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

const describeWithDocker = dockerAvailable ? describe : describe.skip;

describeWithDocker("postgres migrations", () => {
  let containerId = "";
  let pool: Pool;

  beforeAll(async () => {
    containerId = docker(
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
    const port = Number(
      docker("port", containerId, "5432/tcp").split(":").pop(),
    );
    pool = createPool(
      `postgresql://postgres:test@127.0.0.1:${port}/excalidraw`,
    );
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (containerId) {
      docker("stop", containerId);
    }
  }, 60_000);

  it("applies every migration once and is idempotent on a second run", async () => {
    const first = await applyMigrations(pool);
    expect(first).toContain("001_init.sql");

    const second = await applyMigrations(pool);
    expect(second).toEqual([]);

    const tables = await pool.query<{ table_name: string }>(
      `select table_name from information_schema.tables
       where table_schema = 'public' order by table_name`,
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual(
      expect.arrayContaining([
        "admins",
        "audit",
        "documents",
        "room_files",
        "room_scenes",
        "schema_migrations",
      ]),
    );
  });

  it("enforces document ownership and revision storage shape", async () => {
    await pool.query(
      `insert into documents (id, owner_uid, title, revision, updated_at, scene)
       values ('doc-1', 'userA', 'owned', 0, 1700000000000, '{}'::jsonb)`,
    );
    const stored = await pool.query<{ revision: number; asset_refs: unknown }>(
      "select revision, asset_refs from documents where id = 'doc-1'",
    );
    expect(stored.rows[0]).toEqual({ revision: 0, asset_refs: [] });
    await expect(
      pool.query(
        "insert into documents (id, owner_uid, title, revision, updated_at, scene) values ('doc-1', 'userB', 'dup', 0, 1, '{}'::jsonb)",
      ),
    ).rejects.toThrow();
  });
});
