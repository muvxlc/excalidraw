import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { Pool } from "pg";

import type { PoolClient } from "pg";

const migrationsDir = path.resolve(import.meta.dirname, "../db/migrations");

export const createPool = (connectionString = process.env.DATABASE_URL ?? "") =>
  new Pool({ connectionString });

export const withTransaction = async <T>(
  pool: Pool,
  run: (client: PoolClient) => Promise<T>,
): Promise<T> => {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("begin");
    const result = await run(client);
    await client.query("commit");
    return result;
  } catch (error) {
    try {
      await client.query("rollback");
    } catch (rollbackError) {
      discard = true;
      throw new AggregateError([error, rollbackError], "transaction failed");
    }
    throw error;
  } finally {
    client.release(discard);
  }
};

export const applyMigrations = async (pool: Pool): Promise<string[]> =>
  withTransaction(pool, async (client) => {
    await client.query("select pg_advisory_xact_lock(6364731553430784435)");
    await client.query(
      `create table if not exists schema_migrations (
       name text primary key,
       applied_at timestamptz not null default now()
     )`,
    );
    const applied = new Set(
      (
        await client.query<{ name: string }>(
          "select name from schema_migrations",
        )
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
      await client.query(sql);
      await client.query("insert into schema_migrations (name) values ($1)", [
        file,
      ]);
      newlyApplied.push(file);
    }

    return newlyApplied;
  });
