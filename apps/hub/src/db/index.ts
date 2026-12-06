// SQLite (WAL) + Drizzle. Migrations run at start; before each pending migration a DB copy is written (spec 5).
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import * as schema from "./schema.ts";

export type Db = BetterSQLite3Database<typeof schema>;
export { schema };

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "migrations");

export async function openDatabase(
  file: string,
  log?: { info(o: object, m: string): void },
): Promise<{ db: Db; sqlite: Database.Database }> {
  mkdirSync(dirname(file), { recursive: true });
  const existed = existsSync(file);
  const sqlite = new Database(file);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  sqlite.pragma("synchronous = NORMAL");
  if (existed) {
    const journal = JSON.parse(readFileSync(join(MIGRATIONS, "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const hasTable = sqlite
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='__drizzle_migrations'")
      .get();
    const applied = hasTable
      ? (sqlite.prepare("SELECT count(*) AS n FROM __drizzle_migrations").get() as { n: number }).n
      : 0;
    const pending = journal.entries.slice(applied);
    if (pending.length && applied > 0) {
      const target = `${file}.pre-${pending[0]!.tag}`;
      await sqlite.backup(target);
      log?.info({ target }, "database backup before migration");
    }
  }
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: MIGRATIONS });
  return { db, sqlite };
}
