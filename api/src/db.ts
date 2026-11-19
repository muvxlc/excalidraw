import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { Pool } from "pg";

import type { PoolClient } from "pg";

const migrationsDir = path.resolve(import.meta.dirname, "../db/migrations");

export const createPool = (connectionString = process.env.DATABASE_URL ?? "") =>
  new Pool({ connectionString });

export const applyMigrations = async (
  pool: Pool | PoolClient,
): Promise<string[]> => {
  await pool.query(
    `create table if not exists schema_migrations (
       name text primary key,
       applied_at timestamptz not null default now()
     )`,
  );
  const applied = new Set(
    (
      await pool.query<{ name: string }>("select name from schema_migrations")
    ).rows.map((row) => row.name),
  );
  const files = (await readdir(migrationsDir))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  const newlyApplied: string[] = [];

  for (const file of files) {
    if (applied.has(file)) {
      continue;
    }
    const sql = await readFile(path.join(migrationsDir, file), "utf8");
    await pool.query("begin");
    try {
      await pool.query(sql);
      await pool.query("insert into schema_migrations (name) values ($1)", [
        file,
      ]);
      await pool.query("commit");
      newlyApplied.push(file);
    } catch (error) {
      await pool.query("rollback");
      throw error;
    }
  }

  return newlyApplied;
};
