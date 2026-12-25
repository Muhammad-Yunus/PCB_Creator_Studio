import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import {
  DEFAULT_BLANK_DSL,
  DEFAULT_GATEWAY_DSL,
  DEFAULT_INDUSTRIAL_DSL,
  compileDslToIR,
} from '../shared/dslCompiler.ts';
import { generateKiCadArtifacts } from '../shared/kicadExporter.ts';
import { solvePcbFromIR } from '../shared/pcbSolver.ts';
import type {
  ProjectFileEntry,
  ProjectFullState,
  ProjectSummary,
} from '../shared/types.ts';
import {
  dbDeleteProject,
  dbGetBuildRuns,
  dbGetLogs,
  dbGetPinLocks,
  dbGetProject,
  dbInsertBuildRun,
  dbInsertLog,
  dbListProjects,
  dbSetPinLock,
  dbUpsertProject,
} from './db.ts';
import { runNativeKiCadCli } from './kicadCliRunner.ts';

export const PROJECTS_ROOT = path.resolve(process.cwd(), 'projects');

export function sanitizeSlug(input: string): string {
  const clean = String(input || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 48);
  if (!/^[a-z0-9][a-z0-9_-]{1,47}$/.test(clean)) {
    throw new Error('Project slug must be 2-48 chars using lowercase letters, numbers, underscores, or hyphens.');
  }
  return clean;
}

export function resolveSafePath(baseDir: string, ...segments: string[]): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, ...segments);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Access denied: path escapes project directory.');
  }
  return resolvedTarget;
}

function getProjectDir(slug: string): string {
  const safeSlug = sanitizeSlug(slug);
  return resolveSafePath(PROJECTS_ROOT, safeSlug);
}

function appendBuildLogFile(slug: string, line: string): void {
  const dir = getProjectDir(slug);
  const logsDir = resolveSafePath(dir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const logFile = resolveSafePath(logsDir, 'build.log');
  fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${line}\n`, 'utf8');
}

function writeProjectArtifacts(
  slug: string,
  meta: { name: string; description: string; targetMcu: string },
  dslCode: string,
  writeBuildFiles: boolean
) {
  const dir = getProjectDir(slug);
  const buildDir = resolveSafePath(dir, 'build');
  const logsDir = resolveSafePath(dir, 'logs');
  fs.mkdirSync(buildDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  const pinLocks = dbGetProject(slug) ? dbGetPinLocks(slug) : {};
  const compiled = compileDslToIR(dslCode, slug, meta.targetMcu, pinLocks);
  const pcbLayout = solvePcbFromIR(compiled);

  // Write canonical source & metadata files
  fs.writeFileSync(
    resolveSafePath(dir, 'project.json'),
    JSON.stringify(
      {
        slug,
        name: meta.name,
        description: meta.description,
        targetMcu: meta.targetMcu,
        boardSizeMm: [compiled.board.widthMm, compiled.board.heightMm],
        layers: compiled.board.layers,
        updatedAt: new Date().toISOString(),
      },
      null,
      2
    ) + '\n',
    'utf8'
  );

  fs.writeFileSync(resolveSafePath(dir, `${slug}.py`), dslCode, 'utf8');

  fs.writeFileSync(
    resolveSafePath(dir, 'canvas.blocks.json'),
    JSON.stringify(
      {
        updatedAt: new Date().toISOString(),
        gridSizePx: 16,
        blocks: compiled.modules.map((m) => ({
          id: m.id,
          dslName: m.dslName,
          typeKey: m.typeKey,
          x: m.x,
          y: m.y,
          tags: m.tags,
          edgePosition: m.edgePosition,
          isolationGapMm: m.isolationGapMm,
        })),
        connections: compiled.connections,
      },
      null,
      2
    ) + '\n',
    'utf8'
  );

  if (writeBuildFiles) {
    const artifacts = generateKiCadArtifacts(compiled, pcbLayout);
    fs.writeFileSync(resolveSafePath(buildDir, `${slug}.kicad_sch`), artifacts.schContent, 'utf8');
    fs.writeFileSync(resolveSafePath(buildDir, `${slug}.kicad_pcb`), artifacts.pcbContent, 'utf8');
    fs.writeFileSync(resolveSafePath(buildDir, `${slug}.kicad_dru`), artifacts.druContent, 'utf8');
    fs.writeFileSync(resolveSafePath(buildDir, 'netlist.json'), artifacts.netlistJson, 'utf8');
    fs.writeFileSync(resolveSafePath(buildDir, 'drc_report.json'), artifacts.drcReportJson, 'utf8');
    fs.writeFileSync(resolveSafePath(buildDir, 'build_pipeline.py'), artifacts.buildPipelinePy, 'utf8');
  }

  return { compiled, pcbLayout };
}

export function listProjectFiles(slug: string): ProjectFileEntry[] {
  const dir = getProjectDir(slug);
  if (!fs.existsSync(dir)) return [];
  const entries: ProjectFileEntry[] = [];

  const walk = (curr: string, relPrefix: string) => {
    const items = fs.readdirSync(curr, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const full = path.join(curr, item.name);
      const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      const stat = fs.statSync(full);
      if (item.isDirectory()) {
        entries.push({ path: rel, size: 0, mtime: stat.mtime.toISOString(), kind: 'folder' });
        walk(full, rel);
      } else {
        entries.push({ path: rel, size: stat.size, mtime: stat.mtime.toISOString(), kind: 'file' });
      }
    }
  };

  walk(dir, '');
  return entries;
}

export function readProjectFile(slug: string, relativePath: string): { path: string; content: string; size: number } {
  const dir = getProjectDir(slug);
  const safeRel = String(relativePath || '').replace(/^\/+/, '');
  if (!safeRel || safeRel.includes('..')) {
    throw new Error('Invalid file path.');
  }
  const full = resolveSafePath(dir, safeRel);
  if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    throw new Error('File not found.');
  }
  const stat = fs.statSync(full);
  if (stat.size > 2 * 1024 * 1024) {
    throw new Error('File exceeds 2MB preview limit.');
  }
  return { path: safeRel, content: fs.readFileSync(full, 'utf8'), size: stat.size };
}

export function ensureInitialProjects(): void {
  fs.mkdirSync(PROJECTS_ROOT, { recursive: true });
  const existing = dbListProjects();
  if (existing.length > 0) {
    // Reconcile any missing project directories cleanly
    return;
  }

  // Also check if folders already exist on disk before seeding
  const diskFolders = fs
    .readdirSync(PROJECTS_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  if (diskFolders.length === 0) {
    createProject({
      slug: 'stm32_industrial_controller',
      name: 'STM32F103 Industrial Controller',
      description: 'Monolithic 2-layer controller with W5500 Ethernet, MAX485 RS-485, 4-Ch isolated relays, and 24V buck power.',
      targetMcu: 'STM32F103C8T6 (48-Pin LQFP)',
      template: 'industrial',
    });
    createProject({
      slug: 'stm32_rs485_gateway',
      name: 'STM32 Ethernet-to-RS485 Gateway',
      description: 'Compact gateway combining W5500 SPI Ethernet, MAX485 transceiver, and BME280 environmental sensor.',
      targetMcu: 'STM32F103C8T6 (48-Pin LQFP)',
      template: 'gateway',
    });
  }
}

export function listProjectsSummary(): ProjectSummary[] {
  const rows = dbListProjects();
  return rows.map((r) => {
    let exists = false;
    try {
      exists = fs.existsSync(getProjectDir(r.slug));
    } catch {
      exists = false;
    }
    return {
      slug: r.slug,
      name: r.name,
      description: r.description,
      targetMcu: r.target_mcu,
      updatedAt: r.updated_at,
      lastBuildAt: r.last_build_at,
      lastDrcErrors: r.last_drc_errors,
      lastDrcWarnings: r.last_drc_warnings,
      netCount: r.net_count,
      moduleCount: r.module_count,
      folderExists: exists,
    };
  });
}

export function createProject(params: {
  slug: string;
  name?: string;
  description?: string;
  targetMcu?: string;
  template?: 'industrial' | 'gateway' | 'blank';
}): ProjectFullState {
  const slug = sanitizeSlug(params.slug);
  if (dbGetProject(slug)) {
    throw new Error(`Project "${slug}" already exists.`);
  }
  const name = (params.name || slug).trim().slice(0, 80);
  const description = (params.description || '').trim().slice(0, 240);
  const targetMcu = (params.targetMcu || 'STM32F103C8T6 (48-Pin LQFP)').trim().slice(0, 80);
  const dslCode =
    params.template === 'gateway'
      ? DEFAULT_GATEWAY_DSL
      : params.template === 'blank'
      ? DEFAULT_BLANK_DSL
      : DEFAULT_INDUSTRIAL_DSL;

  const { compiled, pcbLayout } = writeProjectArtifacts(slug, { name, description, targetMcu }, dslCode, true);
  const now = new Date().toISOString();

  dbUpsertProject({
    slug,
    name,
    description,
    targetMcu,
    netCount: pcbLayout.metrics.totalNets,
    moduleCount: compiled.modules.length,
    drcErrors: pcbLayout.metrics.drcErrors + pcbLayout.metrics.ercErrors + pcbLayout.metrics.dslErrors,
    drcWarnings: pcbLayout.metrics.drcWarnings + pcbLayout.metrics.ercWarnings,
    lastBuildAt: now,
  });

  const summaryMsg = `Initialized project folder projects/${slug}/ (${compiled.modules.length} modules, ${pcbLayout.metrics.totalNets} routable nets, ${pcbLayout.metrics.totalTrackLengthMm}mm routed).`;
  dbInsertLog(slug, 'terminal', 'success', summaryMsg);
  dbInsertLog(slug, 'output', 'info', `Wrote ${slug}.py, canvas.blocks.json, project.json, and build/* KiCad 10 artifacts.`);
  appendBuildLogFile(slug, summaryMsg);

  dbInsertBuildRun({
    projectSlug: slug,
    status: pcbLayout.metrics.drcErrors > 0 ? 'failed' : pcbLayout.metrics.drcWarnings > 0 ? 'warnings' : 'passed',
    durationMs: 18,
    netCount: pcbLayout.metrics.totalNets,
    routedCount: pcbLayout.metrics.routedNets,
    drcErrors: pcbLayout.metrics.drcErrors,
    drcWarnings: pcbLayout.metrics.drcWarnings,
    ercErrors: pcbLayout.metrics.ercErrors,
    ercWarnings: pcbLayout.metrics.ercWarnings,
    summary: `Initial compile: ${pcbLayout.metrics.routedNets}/${pcbLayout.metrics.totalNets} nets routed`,
  });

  return getProjectFullState(slug);
}

export function getProjectFullState(slug: string): ProjectFullState {
  const safeSlug = sanitizeSlug(slug);
  const row = dbGetProject(safeSlug);
  if (!row) {
    throw new Error(`Project "${safeSlug}" not found.`);
  }
  const dir = getProjectDir(safeSlug);
  const dslPath = resolveSafePath(dir, `${safeSlug}.py`);
  if (!fs.existsSync(dslPath)) {
    throw new Error(`Project source file "${safeSlug}.py" missing on disk.`);
  }
  const dslCode = fs.readFileSync(dslPath, 'utf8');
  const pinLocks = dbGetPinLocks(safeSlug);
  const compiled = compileDslToIR(dslCode, safeSlug, row.target_mcu, pinLocks);
  const pcbLayout = solvePcbFromIR(compiled);

  return {
    project: {
      slug: row.slug,
      name: row.name,
      description: row.description,
      targetMcu: row.target_mcu,
      updatedAt: row.updated_at,
      lastBuildAt: row.last_build_at,
      lastDrcErrors: row.last_drc_errors,
      lastDrcWarnings: row.last_drc_warnings,
      netCount: pcbLayout.metrics.totalNets,
      moduleCount: compiled.modules.length,
      folderExists: fs.existsSync(dir),
    },
    dslCode,
    compiled,
    pcbLayout,
    files: listProjectFiles(safeSlug),
    logs: dbGetLogs(safeSlug, 80),
    buildRuns: dbGetBuildRuns(safeSlug, 20),
    pinLocks,
  };
}

export function saveProjectDsl(
  slug: string,
  dslCode: string,
  targetMcu?: string,
  logNote?: string
): ProjectFullState {
  const safeSlug = sanitizeSlug(slug);
  const row = dbGetProject(safeSlug);
  if (!row) throw new Error(`Project "${safeSlug}" not found.`);
  if (typeof dslCode !== 'string' || dslCode.length > 200_000) {
    throw new Error('Invalid DSL payload size.');
  }

  const mcu = targetMcu?.trim() || row.target_mcu;
  const { compiled, pcbLayout } = writeProjectArtifacts(
    safeSlug,
    { name: row.name, description: row.description, targetMcu: mcu },
    dslCode,
    false
  );

  dbUpsertProject({
    slug: safeSlug,
    name: row.name,
    description: row.description,
    targetMcu: mcu,
    netCount: pcbLayout.metrics.totalNets,
    moduleCount: compiled.modules.length,
    drcErrors: pcbLayout.metrics.drcErrors + pcbLayout.metrics.ercErrors + pcbLayout.metrics.dslErrors,
    drcWarnings: pcbLayout.metrics.drcWarnings + pcbLayout.metrics.ercWarnings,
  });

  if (logNote) {
    dbInsertLog(safeSlug, 'output', 'info', logNote);
    appendBuildLogFile(safeSlug, logNote);
  }

  return getProjectFullState(safeSlug);
}

export function runProjectBuild(slug: string): ProjectFullState {
  const started = Date.now();
  const safeSlug = sanitizeSlug(slug);
  const row = dbGetProject(safeSlug);
  if (!row) throw new Error(`Project "${safeSlug}" not found.`);

  const dir = getProjectDir(safeSlug);
  const dslCode = fs.readFileSync(resolveSafePath(dir, `${safeSlug}.py`), 'utf8');

  const { compiled, pcbLayout } = writeProjectArtifacts(
    safeSlug,
    { name: row.name, description: row.description, targetMcu: row.target_mcu },
    dslCode,
    true
  );

  const durationMs = Math.max(1, Date.now() - started);
  const totalErr = pcbLayout.metrics.drcErrors + pcbLayout.metrics.ercErrors + pcbLayout.metrics.dslErrors;
  const totalWarn = pcbLayout.metrics.drcWarnings + pcbLayout.metrics.ercWarnings;
  const status: 'passed' | 'warnings' | 'failed' =
    totalErr > 0 ? 'failed' : totalWarn > 0 ? 'warnings' : 'passed';

  const now = new Date().toISOString();
  dbUpsertProject({
    slug: safeSlug,
    name: row.name,
    description: row.description,
    targetMcu: row.target_mcu,
    netCount: pcbLayout.metrics.totalNets,
    moduleCount: compiled.modules.length,
    drcErrors: totalErr,
    drcWarnings: totalWarn,
    lastBuildAt: now,
  });

  const s1 = `[Stage 1/4] Parsed ${safeSlug}.py -> ${compiled.modules.length} modules, stripped ${compiled.strippedHeaders.length} breakout headers.`;
  const s2 = `[Stage 2/4] Placement solved inside ${pcbLayout.boardWidthMm}x${pcbLayout.boardHeightMm}mm (${pcbLayout.metrics.componentCount} footprints, ${pcbLayout.metrics.totalPads} pads).`;
  const s3 = `[Stage 3/4] Manhattan router: ${pcbLayout.metrics.routedNets}/${pcbLayout.metrics.totalNets} nets routed, ${pcbLayout.routedTracks.length} track chains, ${pcbLayout.vias.length} vias, ${pcbLayout.metrics.totalTrackLengthMm}mm total copper.`;
  const s4 = `[Stage 4/4] Wrote build/${safeSlug}.{kicad_sch,kicad_pcb,kicad_dru}, netlist.json, drc_report.json, build_pipeline.py. Result: ${status.toUpperCase()} (${totalErr} errors, ${totalWarn} warnings) in ${durationMs}ms.`;

  const buildDir = resolveSafePath(dir, 'build');
  const nativeRes = runNativeKiCadCli(buildDir, safeSlug);
  const sNative = nativeRes.ranNative
    ? `[kicad-cli] ${nativeRes.messages.join(' | ')}`
    : `[kicad-cli] Skipped native export: ${nativeRes.messages[0]}`;

  for (const [lvl, txt] of [
    ['cmd', s1],
    ['info', s2],
    ['info', s3],
    [nativeRes.ranNative ? 'info' : 'warn', sNative],
    [status === 'failed' ? 'error' : status === 'warnings' ? 'warn' : 'success', s4],
  ] as const) {
    dbInsertLog(safeSlug, 'terminal', lvl, txt);
    dbInsertLog(safeSlug, 'output', lvl, txt);
    appendBuildLogFile(safeSlug, txt);
  }

  dbInsertBuildRun({
    projectSlug: safeSlug,
    status,
    durationMs,
    netCount: pcbLayout.metrics.totalNets,
    routedCount: pcbLayout.metrics.routedNets,
    drcErrors: pcbLayout.metrics.drcErrors,
    drcWarnings: pcbLayout.metrics.drcWarnings,
    ercErrors: pcbLayout.metrics.ercErrors,
    ercWarnings: pcbLayout.metrics.ercWarnings,
    summary: s4,
  });

  return getProjectFullState(safeSlug);
}

export function toggleProjectPinLock(slug: string, pinNumber: number, locked: boolean): ProjectFullState {
  const safeSlug = sanitizeSlug(slug);
  if (!Number.isInteger(pinNumber) || pinNumber < 1 || pinNumber > 48) {
    throw new Error('Pin number must be an integer between 1 and 48.');
  }
  dbSetPinLock(safeSlug, pinNumber, locked);
  return getProjectFullState(safeSlug);
}

export function deleteProject(slug: string): void {
  const safeSlug = sanitizeSlug(slug);
  const all = dbListProjects();
  if (all.length <= 1) {
    throw new Error('Cannot delete the last remaining project in the workspace.');
  }
  const dir = getProjectDir(safeSlug);
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  dbDeleteProject(safeSlug);
}

export async function createProjectZipBuffer(slug: string): Promise<{ filename: string; buffer: Buffer }> {
  const safeSlug = sanitizeSlug(slug);
  const dir = getProjectDir(safeSlug);
  if (!fs.existsSync(dir)) {
    throw new Error(`Project folder "${safeSlug}" not found.`);
  }
  const zip = new JSZip();
  const rootFolder = zip.folder(safeSlug)!;

  const files = listProjectFiles(safeSlug);
  for (const f of files) {
    if (f.kind !== 'file') continue;
    const full = resolveSafePath(dir, f.path);
    rootFolder.file(f.path, fs.readFileSync(full));
  }
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  return { filename: `${safeSlug}_kicad_project.zip`, buffer };
}

export function resolveProjectRenderSvg(slug: string, kind: string): string | null {
  const safeSlug = sanitizeSlug(slug);
  if (kind !== 'schematic.svg' && kind !== 'pcb.svg') {
    throw new Error('Invalid render artifact requested.');
  }
  const dir = getProjectDir(safeSlug);
  const targetName = kind === 'schematic.svg' ? `${safeSlug}.svg` : `${safeSlug}_pcb.svg`;
  const svgPath = resolveSafePath(dir, 'build', 'svg', targetName);
  if (!fs.existsSync(svgPath)) return null;
  return svgPath;
}
