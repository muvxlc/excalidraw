// @vitest-environment node
import { dockerAvailable, startEmptyDatabase } from "./harness.ts";

import type { Pool } from "pg";

const describeWithDocker = dockerAvailable ? describe : describe.skip;

describeWithDocker("postgres migrations", () => {
  let pool: Pool;
  let stop: () => Promise<void>;

  beforeAll(async () => {
    const database = await startEmptyDatabase(false);
    pool = database.pool;
    stop = database.stop;
  }, 120_000);

  afterAll(async () => {
    await stop?.();
  }, 60_000);

  it("applies every migration once and is idempotent on a second run", async () => {
    const { applyMigrations } = await import("../src/db.ts");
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

  it("stores default asset refs and rejects duplicate IDs for the same owner", async () => {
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
        `insert into documents (id, owner_uid, title, revision, updated_at, scene)
         values ('doc-1', 'userA', 'dup', 0, 1, '{}'::jsonb)`,
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });
});
