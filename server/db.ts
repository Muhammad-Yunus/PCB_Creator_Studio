import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BuildRunRecord, ConsoleLogRecord } from '../shared/types.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DB_PATH = path.join(DATA_DIR, 'pcb_studio.db');

let dbInstance: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (dbInstance) return dbInstance;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      target_mcu TEXT NOT NULL DEFAULT 'STM32F103C8T6 (48-Pin LQFP)',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_build_at TEXT,
      last_drc_errors INTEGER NOT NULL DEFAULT 0,
      last_drc_warnings INTEGER NOT NULL DEFAULT 0,
      net_count INTEGER NOT NULL DEFAULT 0,
      module_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS build_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_slug TEXT NOT NULL,
      status TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      net_count INTEGER NOT NULL,
      routed_count INTEGER NOT NULL,
      drc_errors INTEGER NOT NULL,
      drc_warnings INTEGER NOT NULL,
      erc_errors INTEGER NOT NULL,
      erc_warnings INTEGER NOT NULL,
      summary TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (project_slug) REFERENCES projects(slug) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS project_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_slug TEXT NOT NULL,
      channel TEXT NOT NULL,
      level TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (project_slug) REFERENCES projects(slug) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS pin_locks (
      project_slug TEXT NOT NULL,
      pin_number INTEGER NOT NULL,
      locked INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (project_slug, pin_number),
      FOREIGN KEY (project_slug) REFERENCES projects(slug) ON DELETE CASCADE
    );
  `);

  dbInstance = db;
  return db;
}

export interface ProjectRow {
  slug: string;
  name: string;
  description: string;
  target_mcu: string;
  created_at: string;
  updated_at: string;
  last_build_at: string | null;
  last_drc_errors: number;
  last_drc_warnings: number;
  net_count: number;
  module_count: number;
}

export function dbListProjects(): ProjectRow[] {
  const db = getDb();
  const stmt = db.prepare('SELECT * FROM projects ORDER BY updated_at DESC');
  return stmt.all() as unknown as ProjectRow[];
}

export function dbGetProject(slug: string): ProjectRow | undefined {
  const db = getDb();
  const stmt = db.prepare('SELECT * FROM projects WHERE slug = ?');
  return stmt.get(slug) as unknown as ProjectRow | undefined;
}

export function dbUpsertProject(row: {
  slug: string;
  name: string;
  description: string;
  targetMcu: string;
  netCount: number;
  moduleCount: number;
  drcErrors: number;
  drcWarnings: number;
  lastBuildAt?: string | null;
}): void {
  const db = getDb();
  const now = new Date().toISOString();
  const existing = dbGetProject(row.slug);
  if (existing) {
    db.prepare(`
      UPDATE projects
      SET name = ?, description = ?, target_mcu = ?, updated_at = ?,
          last_build_at = COALESCE(?, last_build_at),
          last_drc_errors = ?, last_drc_warnings = ?,
          net_count = ?, module_count = ?
      WHERE slug = ?
    `).run(
      row.name,
      row.description,
      row.targetMcu,
      now,
      row.lastBuildAt ?? null,
      row.drcErrors,
      row.drcWarnings,
      row.netCount,
      row.moduleCount,
      row.slug
    );
  } else {
    db.prepare(`
      INSERT INTO projects (
        slug, name, description, target_mcu, created_at, updated_at,
        last_build_at, last_drc_errors, last_drc_warnings, net_count, module_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.slug,
      row.name,
      row.description,
      row.targetMcu,
      now,
      now,
      row.lastBuildAt ?? null,
      row.drcErrors,
      row.drcWarnings,
      row.netCount,
      row.moduleCount
    );
  }
}

export function dbDeleteProject(slug: string): void {
  const db = getDb();
  db.prepare('DELETE FROM projects WHERE slug = ?').run(slug);
}

export function dbInsertLog(
  slug: string,
  channel: 'output' | 'terminal',
  level: 'info' | 'success' | 'warn' | 'error' | 'cmd',
  message: string
): ConsoleLogRecord {
  const db = getDb();
  const now = new Date().toISOString();
  const res = db
    .prepare(
      'INSERT INTO project_logs (project_slug, channel, level, message, created_at) VALUES (?, ?, ?, ?, ?)'
    )
    .run(slug, channel, level, message, now);
  // Keep latest 300 logs per project to bound DB growth
  db.prepare(`
    DELETE FROM project_logs
    WHERE project_slug = ? AND id NOT IN (
      SELECT id FROM project_logs WHERE project_slug = ? ORDER BY id DESC LIMIT 300
    )
  `).run(slug, slug);
  return {
    id: Number(res.lastInsertRowid),
    projectSlug: slug,
    channel,
    level,
    message,
    createdAt: now,
  };
}

export function dbGetLogs(slug: string, limit = 80): ConsoleLogRecord[] {
  const db = getDb();
  const rows = db
    .prepare(
      'SELECT id, project_slug, channel, level, message, created_at FROM project_logs WHERE project_slug = ? ORDER BY id DESC LIMIT ?'
    )
    .all(slug, limit) as unknown as Array<{
    id: number;
    project_slug: string;
    channel: 'output' | 'terminal';
    level: 'info' | 'success' | 'warn' | 'error' | 'cmd';
    message: string;
    created_at: string;
  }>;
  return rows.reverse().map((r) => ({
    id: r.id,
    projectSlug: r.project_slug,
    channel: r.channel,
    level: r.level,
    message: r.message,
    createdAt: r.created_at,
  }));
}

export function dbInsertBuildRun(run: {
  projectSlug: string;
  status: 'passed' | 'warnings' | 'failed';
  durationMs: number;
  netCount: number;
  routedCount: number;
  drcErrors: number;
  drcWarnings: number;
  ercErrors: number;
  ercWarnings: number;
  summary: string;
}): BuildRunRecord {
  const db = getDb();
  const now = new Date().toISOString();
  const res = db
    .prepare(`
      INSERT INTO build_runs (
        project_slug, status, duration_ms, net_count, routed_count,
        drc_errors, drc_warnings, erc_errors, erc_warnings, summary, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      run.projectSlug,
      run.status,
      run.durationMs,
      run.netCount,
      run.routedCount,
      run.drcErrors,
      run.drcWarnings,
      run.ercErrors,
      run.ercWarnings,
      run.summary,
      now
    );
  return { id: Number(res.lastInsertRowid), ...run, createdAt: now };
}

export function dbGetBuildRuns(slug: string, limit = 20): BuildRunRecord[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM build_runs WHERE project_slug = ? ORDER BY id DESC LIMIT ?')
    .all(slug, limit) as unknown as Array<{
    id: number;
    project_slug: string;
    status: 'passed' | 'warnings' | 'failed';
    duration_ms: number;
    net_count: number;
    routed_count: number;
    drc_errors: number;
    drc_warnings: number;
    erc_errors: number;
    erc_warnings: number;
    summary: string;
    created_at: string;
  }>;
  return rows.map((r) => ({
    id: r.id,
    projectSlug: r.project_slug,
    status: r.status,
    durationMs: r.duration_ms,
    netCount: r.net_count,
    routedCount: r.routed_count,
    drcErrors: r.drc_errors,
    drcWarnings: r.drc_warnings,
    ercErrors: r.erc_errors,
    ercWarnings: r.erc_warnings,
    summary: r.summary,
    createdAt: r.created_at,
  }));
}

export function dbGetPinLocks(slug: string): Record<number, boolean> {
  const db = getDb();
  const rows = db
    .prepare('SELECT pin_number, locked FROM pin_locks WHERE project_slug = ?')
    .all(slug) as unknown as Array<{ pin_number: number; locked: number }>;
  const out: Record<number, boolean> = {};
  for (const r of rows) {
    out[r.pin_number] = r.locked === 1;
  }
  return out;
}

export function dbSetPinLock(slug: string, pinNumber: number, locked: boolean): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO pin_locks (project_slug, pin_number, locked)
    VALUES (?, ?, ?)
    ON CONFLICT(project_slug, pin_number) DO UPDATE SET locked = excluded.locked
  `).run(slug, pinNumber, locked ? 1 : 0);
}
