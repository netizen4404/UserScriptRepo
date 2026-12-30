import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export function openDb(dataDir) {
  mkdirSync(join(dataDir, 'media'), { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'studio.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, created INTEGER NOT NULL, tool TEXT NOT NULL,
      source TEXT NOT NULL, model TEXT NOT NULL, model_name TEXT NOT NULL,
      status TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
      settings TEXT NOT NULL, requests TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS assets (
      id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      created INTEGER NOT NULL, file TEXT NOT NULL, mime TEXT NOT NULL,
      seed INTEGER, favorite INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS assets_job ON assets(job_id);
    -- Separate from jobs so that deleting history never lowers the month's total.
    CREATE TABLE IF NOT EXISTS spend (job_id TEXT PRIMARY KEY, month TEXT NOT NULL, usd REAL NOT NULL);
    -- Photos you add. Removed along with the last run that used them.
    CREATE TABLE IF NOT EXISTS uploads (id TEXT PRIMARY KEY, created INTEGER NOT NULL, file TEXT NOT NULL, mime TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS prompts (id INTEGER PRIMARY KEY, text TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS styles (id INTEGER PRIMARY KEY, name TEXT NOT NULL, text TEXT NOT NULL);
  `);
  const columns = db.prepare('PRAGMA table_info(jobs)').all().map(c => c.name);
  for (const c of ['output', 'upload_id']) if (!columns.includes(c)) db.exec(`ALTER TABLE jobs ADD COLUMN ${c} TEXT`);
  const get = db.prepare('SELECT value FROM settings WHERE key = ?');
  const set = db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  db.setting = (key, fallback) => { const r = get.get(key); return r ? Number(r.value) : fallback; };
  db.saveSetting = (key, value) => set.run(key, String(value));
  return db;
}
