import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import {
  emitAtopileProject,
  isAllowedAtoRelativePath,
  validateAtoSyntaxBasic,
} from '../shared/atopileEmitter.ts';
import {
  DEFAULT_BLANK_DSL,
  DEFAULT_GATEWAY_DSL,
  DEFAULT_INDUSTRIAL_DSL,
  compileDslToIR,
} from '../shared/dslCompiler.ts';
import { generateStrictKiCadArtifacts } from '../shared/kicadExporter.ts';
import { solvePcbFromIR } from '../shared/pcbSolver.ts';
import type {
  AtopileBuildIssue,
  AtopileBuildStatus,
  AtopileFileEntry,
  CompiledIR,
  KiCadBuildStatus,
  KiCadValidationIssue,
  ProjectFileEntry,
  ProjectFullState,
  ProjectSummary,
} from '../shared/types.ts';
import { readAtopileStatus, runAtopileAdd, runAtopileBuild } from './atopileRunner.ts';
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
import { detectKiCadCli, runNativeKiCadCli } from './kicadCliRunner.ts';
import { discoverKiCadLibraryDirs, resolveKiCadAssets } from './kicadLibraryResolver.ts';
import { solveAndRouteRealPcb } from './realPcbEngine.ts';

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

/**
 * Deletes stale KiCad outputs and SVGs so the workspace NEVER displays outdated
 * or misleading artifacts after a failed strict validation/build.
 */
function clearStaleKiCadOutputs(buildDir: string, slug: string): void {
  const staleFiles = [
    path.join(buildDir, `${slug}.kicad_sch`),
    path.join(buildDir, `${slug}.kicad_pcb`),
    path.join(buildDir, `${slug}.kicad_dru`),
    path.join(buildDir, 'kicad_erc.json'),
    path.join(buildDir, 'kicad_drc.json'),
    path.join(buildDir, 'svg', `${slug}.svg`),
    path.join(buildDir, 'svg', `${slug}_pcb.svg`),
  ];
  for (const f of staleFiles) {
    try {
      if (fs.existsSync(f)) fs.rmSync(f, { force: true });
    } catch {
      // ignore unlink error
    }
  }
}

function writeValidationReport(
  buildDir: string,
  slug: string,
  errors: KiCadValidationIssue[],
  symbolDir: string | null,
  footprintDir: string | null
): void {
  const errFile = resolveSafePath(buildDir, 'validation_errors.json');
  fs.writeFileSync(
    errFile,
    JSON.stringify(
      {
        project: slug,
        timestamp: new Date().toISOString(),
        validated: errors.length === 0,
        symbolDir,
        footprintDir,
        errorCount: errors.length,
        errors,
      },
      null,
      2
    ) + '\n',
    'utf8'
  );
}

function readKiCadStatus(slug: string): KiCadBuildStatus {
  const dir = getProjectDir(slug);
  const buildDir = resolveSafePath(dir, 'build');
  const kicadCli = detectKiCadCli();
  const dirs = discoverKiCadLibraryDirs(kicadCli.executable);

  const errFile = path.join(buildDir, 'validation_errors.json');
  let errors: KiCadValidationIssue[] = [];
  let validated = false;
  if (fs.existsSync(errFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(errFile, 'utf8'));
      errors = Array.isArray(parsed.errors) ? parsed.errors : [];
      validated = Boolean(parsed.validated) && errors.length === 0;
    } catch {
      errors = [
        {
          code: 'KICAD_REPORT_CORRUPT',
          severity: 'error',
          message: 'build/validation_errors.json could not be parsed.',
        },
      ];
    }
  }

  const schPath = path.join(buildDir, `${slug}.kicad_sch`);
  const pcbPath = path.join(buildDir, `${slug}.kicad_pcb`);
  const schSvg = path.join(buildDir, 'svg', `${slug}.svg`);
  const pcbSvg = path.join(buildDir, 'svg', `${slug}_pcb.svg`);

  const hasSch = fs.existsSync(schPath);
  const hasPcb = fs.existsSync(pcbPath);

  return {
    validated: validated && hasSch && hasPcb,
    errors,
    symbolDir: dirs.symbolDir,
    footprintDir: dirs.footprintDir,
    schSvgAvailable: errors.length === 0 && fs.existsSync(schSvg),
    pcbSvgAvailable: errors.length === 0 && fs.existsSync(pcbSvg),
    schSource: hasSch && errors.length === 0 ? fs.readFileSync(schPath, 'utf8') : null,
    pcbSource: hasPcb && errors.length === 0 ? fs.readFileSync(pcbPath, 'utf8') : null,
  };
}

function writeProjectSources(
  slug: string,
  meta: { name: string; description: string; targetMcu: string },
  dslCode: string
) {
  const dir = getProjectDir(slug);
  const buildDir = resolveSafePath(dir, 'build');
  const logsDir = resolveSafePath(dir, 'logs');
  fs.mkdirSync(buildDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  const pinLocks = dbGetProject(slug) ? dbGetPinLocks(slug) : {};
  const compiled = compileDslToIR(dslCode, slug, meta.targetMcu, pinLocks);
  const pcbLayout = solvePcbFromIR(compiled);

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

  const { preservedOverrides } = writeAtopileFilesToDisk(dir, compiled, false);

  return { compiled, pcbLayout, buildDir, preservedOverrides };
}

const ATO_OVERRIDES_FILE = '.ato_overrides.json';

function readAtoOverrides(dir: string): Set<string> {
  const file = path.join(dir, ATO_OVERRIDES_FILE);
  if (!fs.existsSync(file)) return new Set();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((p): p is string => typeof p === 'string' && isAllowedAtoRelativePath(p)));
    }
  } catch {
    // ignore corrupt tracker file
  }
  return new Set();
}

function writeAtoOverrides(dir: string, overrides: Set<string>): void {
  const file = path.join(dir, ATO_OVERRIDES_FILE);
  if (overrides.size === 0) {
    try {
      if (fs.existsSync(file)) fs.rmSync(file, { force: true });
    } catch {
      // ignore unlink error
    }
    return;
  }
  fs.writeFileSync(file, JSON.stringify(Array.from(overrides).sort(), null, 2) + '\n', 'utf8');
}

function writeAtopileFilesToDisk(
  dir: string,
  compiled: CompiledIR,
  forceOverwrite = false
): { files: AtopileFileEntry[]; preservedOverrides: string[] } {
  const files = emitAtopileProject(compiled);
  const modulesDir = resolveSafePath(dir, 'modules');
  fs.mkdirSync(modulesDir, { recursive: true });
  const overrides = forceOverwrite ? new Set<string>() : readAtoOverrides(dir);
  const preservedOverrides: string[] = [];

  for (const f of files) {
    const target = resolveSafePath(dir, f.path);
    if (!forceOverwrite && overrides.has(f.path) && fs.existsSync(target)) {
      preservedOverrides.push(f.path);
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.content, 'utf8');
  }
  if (forceOverwrite) {
    writeAtoOverrides(dir, new Set());
  }
  return { files, preservedOverrides };
}

function readAtopileFiles(dir: string, compiled: CompiledIR): AtopileFileEntry[] {
  const atoYamlPath = resolveSafePath(dir, 'ato.yaml');
  const mainAtoPath = resolveSafePath(dir, 'main.ato');
  const interfacesPath = resolveSafePath(dir, 'modules', 'interfaces.ato');
  // Migration safeguard: auto-emit valid atopile ^0.16.0 files for pre-existing projects
  // or legacy files generated with reversed `from "..." import ...` syntax.
  const mainHasReversedImport =
    fs.existsSync(mainAtoPath) &&
    /^\s*from\s+["']modules\//m.test(fs.readFileSync(mainAtoPath, 'utf8'));
  if (!fs.existsSync(atoYamlPath) || !fs.existsSync(mainAtoPath) || !fs.existsSync(interfacesPath) || mainHasReversedImport) {
    writeAtopileFilesToDisk(dir, compiled);
  }

  const entries: AtopileFileEntry[] = [];
  if (fs.existsSync(atoYamlPath)) {
    entries.push({
      path: 'ato.yaml',
      kind: 'yaml',
      content: fs.readFileSync(atoYamlPath, 'utf8'),
    });
  }
  if (fs.existsSync(mainAtoPath)) {
    entries.push({
      path: 'main.ato',
      kind: 'main',
      content: fs.readFileSync(mainAtoPath, 'utf8'),
    });
  }

  const modulesDir = resolveSafePath(dir, 'modules');
  if (fs.existsSync(modulesDir)) {
    const modFiles = fs
      .readdirSync(modulesDir, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith('.ato'))
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));
    for (const mf of modFiles) {
      const rel = `modules/${mf}`;
      if (!isAllowedAtoRelativePath(rel)) continue;
      entries.push({
        path: rel,
        kind: 'module',
        content: fs.readFileSync(resolveSafePath(dir, rel), 'utf8'),
      });
    }
  }
  return entries;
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
  if (existing.length > 0) return;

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

  const { compiled, pcbLayout, buildDir } = writeProjectSources(slug, { name, description, targetMcu }, dslCode);
  clearStaleKiCadOutputs(buildDir, slug);

  dbUpsertProject({
    slug,
    name,
    description,
    targetMcu,
    netCount: pcbLayout.metrics.totalNets,
    moduleCount: compiled.modules.length,
    drcErrors: pcbLayout.metrics.drcErrors + pcbLayout.metrics.ercErrors + pcbLayout.metrics.dslErrors,
    drcWarnings: pcbLayout.metrics.drcWarnings + pcbLayout.metrics.ercWarnings,
    lastBuildAt: null,
  });

  const initMsg = `Initialized projects/${slug}/ (${compiled.modules.length} modules). Click Build to validate against real KiCad libraries.`;
  dbInsertLog(slug, 'terminal', 'info', initMsg);
  dbInsertLog(slug, 'output', 'info', `Wrote ${slug}.py, canvas.blocks.json, project.json.`);
  appendBuildLogFile(slug, initMsg);

  return getProjectFullState(slug);
}

export function getProjectFullState(slug: string): ProjectFullState {
  const safeSlug = sanitizeSlug(slug);
  const row = dbGetProject(safeSlug);
  if (!row) throw new Error(`Project "${safeSlug}" not found.`);
  const dir = getProjectDir(safeSlug);
  const dslPath = resolveSafePath(dir, `${safeSlug}.py`);
  if (!fs.existsSync(dslPath)) {
    throw new Error(`Project source file "${safeSlug}.py" missing on disk.`);
  }
  const dslCode = fs.readFileSync(dslPath, 'utf8');
  const pinLocks = dbGetPinLocks(safeSlug);
  const compiled = compileDslToIR(dslCode, safeSlug, row.target_mcu, pinLocks);
  const pcbLayout = solvePcbFromIR(compiled);

  const atopileFiles = readAtopileFiles(dir, compiled);
  const atopileStatus = readAtopileStatus(dir);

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
    kicadStatus: readKiCadStatus(safeSlug),
    atopileFiles,
    atopileStatus,
  };
}

export function saveProjectAtoFile(
  slug: string,
  relativePath: string,
  content: string,
  logNote?: string
): { state: ProjectFullState; issues: AtopileBuildIssue[] } {
  const safeSlug = sanitizeSlug(slug);
  const row = dbGetProject(safeSlug);
  if (!row) throw new Error(`Project "${safeSlug}" not found.`);

  const cleanPath = String(relativePath || '').trim().replace(/^\/+/, '');
  if (!isAllowedAtoRelativePath(cleanPath)) {
    throw new Error('Invalid atopile file path. Only ato.yaml, main.ato, or modules/<name>.ato are editable.');
  }
  if (typeof content !== 'string' || content.length > 200_000) {
    throw new Error('Invalid atopile file payload size.');
  }

  const issues = validateAtoSyntaxBasic(cleanPath, content);
  const fatal = issues.find((i) => i.code === 'ATO_NULL_BYTE' || i.code === 'ATO_EMPTY_FILE');
  if (fatal) {
    throw new Error(fatal.message);
  }

  const dir = getProjectDir(safeSlug);
  const target = resolveSafePath(dir, cleanPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');

  // Track user/AI/datasheet edits so canvas drags & DSL saves never silently clobber them
  const overrides = readAtoOverrides(dir);
  overrides.add(cleanPath);
  writeAtoOverrides(dir, overrides);

  const msg = logNote || `Saved atopile file ${cleanPath} (protected from canvas overwrite)${issues.length > 0 ? ` (${issues.length} syntax note(s))` : ''}.`;
  dbInsertLog(safeSlug, 'output', issues.some((i) => i.severity === 'error') ? 'warn' : 'info', msg);
  appendBuildLogFile(safeSlug, msg);

  return { state: getProjectFullState(safeSlug), issues };
}

export function resyncAtopileFromCanvas(slug: string): ProjectFullState {
  const safeSlug = sanitizeSlug(slug);
  const row = dbGetProject(safeSlug);
  if (!row) throw new Error(`Project "${safeSlug}" not found.`);
  const dir = getProjectDir(safeSlug);
  const dslCode = fs.readFileSync(resolveSafePath(dir, `${safeSlug}.py`), 'utf8');
  const pinLocks = dbGetPinLocks(safeSlug);
  const compiled = compileDslToIR(dslCode, safeSlug, row.target_mcu, pinLocks);

  writeAtopileFilesToDisk(dir, compiled, true);
  const msg = `[atopile] Force re-synced ato.yaml, main.ato, and modules/*.ato from ${safeSlug}.py (cleared .ato overrides).`;
  dbInsertLog(safeSlug, 'terminal', 'info', msg);
  dbInsertLog(safeSlug, 'output', 'info', msg);
  appendBuildLogFile(safeSlug, msg);

  return getProjectFullState(safeSlug);
}

export function runProjectAtoBuild(
  slug: string,
  target = 'default'
): { atopileStatus: AtopileBuildStatus; state: ProjectFullState } {
  const safeSlug = sanitizeSlug(slug);
  const row = dbGetProject(safeSlug);
  if (!row) throw new Error(`Project "${safeSlug}" not found.`);

  const dir = getProjectDir(safeSlug);
  const dslPath = resolveSafePath(dir, `${safeSlug}.py`);
  const dslCode = fs.readFileSync(dslPath, 'utf8');
  const pinLocks = dbGetPinLocks(safeSlug);
  const compiled = compileDslToIR(dslCode, safeSlug, row.target_mcu, pinLocks);

  // Guarantee ato.yaml + main.ato exist without overwriting user-edited .ato files
  readAtopileFiles(dir, compiled);

  const logBoth = (lvl: 'info' | 'success' | 'warn' | 'error' | 'cmd', txt: string) => {
    dbInsertLog(safeSlug, 'terminal', lvl, txt);
    dbInsertLog(safeSlug, 'output', lvl, txt);
    appendBuildLogFile(safeSlug, txt);
  };

  logBoth('cmd', `[atopile] Running host \`ato build${target !== 'default' ? ` -b ${target}` : ''}\` in projects/${safeSlug}/...`);
  const atopileStatus = runAtopileBuild(dir, safeSlug, target);

  if (atopileStatus.status === 'missing_cli') {
    logBoth('warn', `[atopile] Host \`ato\` CLI not installed. Generated ato.yaml/main.ato/modules/*.ato are ready for local execution (${atopileStatus.installHint}).`);
  } else if (atopileStatus.status === 'passed') {
    logBoth('success', `[atopile] \`ato build\` PASSED in ${atopileStatus.durationMs}ms (v${atopileStatus.version ?? 'unknown'}, ${atopileStatus.artifacts.length} artifact(s)).`);
  } else {
    logBoth('error', `[atopile] \`ato build\` FAILED (exit=${atopileStatus.exitCode}, ${atopileStatus.issues.length} issue(s)).`);
    for (const iss of atopileStatus.issues.slice(0, 10)) {
      logBoth(iss.severity === 'error' ? 'error' : 'warn', `[${iss.code}] ${iss.message}`);
    }
  }

  return { atopileStatus, state: getProjectFullState(safeSlug) };
}

export function addAtopilePackage(
  slug: string,
  packageSpec: string
): { result: import('../shared/types.ts').AtoAddResult; state: ProjectFullState } {
  const safeSlug = sanitizeSlug(slug);
  const row = dbGetProject(safeSlug);
  if (!row) throw new Error(`Project "${safeSlug}" not found.`);
  const dir = getProjectDir(safeSlug);

  const result = runAtopileAdd(dir, packageSpec);
  const level = result.ok ? 'success' : result.installed ? 'error' : 'warn';
  dbInsertLog(safeSlug, 'terminal', level, `[ato add] ${result.message}`);
  dbInsertLog(safeSlug, 'output', level, `[ato add] ${result.message}`);
  appendBuildLogFile(safeSlug, `[ato add] ${result.message}`);

  return { result, state: getProjectFullState(safeSlug) };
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
  const { compiled, pcbLayout } = writeProjectSources(
    safeSlug,
    { name: row.name, description: row.description, targetMcu: mcu },
    dslCode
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

/**
 * Strict, zero-fallback build pipeline:
 * 1. Compile DSL -> IR
 * 2. Resolve EVERY symbol (.kicad_sym), footprint (.kicad_mod), pin, and pad from real installed KiCad libraries
 * 3. If ANY check fails -> delete stale outputs, write build/validation_errors.json, log explicit errors, mark FAILED
 * 4. If ALL real library checks pass -> emit verbatim KiCad files & execute real kicad-cli strictly
 */
export function runProjectBuild(slug: string): ProjectFullState {
  const started = Date.now();
  const safeSlug = sanitizeSlug(slug);
  const row = dbGetProject(safeSlug);
  if (!row) throw new Error(`Project "${safeSlug}" not found.`);

  const dir = getProjectDir(safeSlug);
  const dslCode = fs.readFileSync(resolveSafePath(dir, `${safeSlug}.py`), 'utf8');
  const { compiled, pcbLayout, buildDir, preservedOverrides } = writeProjectSources(
    safeSlug,
    { name: row.name, description: row.description, targetMcu: row.target_mcu },
    dslCode
  );

  const kicadCli = detectKiCadCli();
  const resolved = resolveKiCadAssets(compiled, kicadCli.executable);

  const logBoth = (lvl: 'info' | 'success' | 'warn' | 'error' | 'cmd', txt: string) => {
    dbInsertLog(safeSlug, 'terminal', lvl, txt);
    dbInsertLog(safeSlug, 'output', lvl, txt);
    appendBuildLogFile(safeSlug, txt);
  };

  logBoth('cmd', `[Stage 1/3] Parsed ${safeSlug}.py -> ${compiled.modules.length} module(s), ${pcbLayout.metrics.totalNets} net(s).`);
  if (preservedOverrides.length > 0) {
    logBoth(
      'warn',
      `[Sync Notice] Preserved custom .ato override(s): ${preservedOverrides.join(', ')}. KiCad build in browser uses ${safeSlug}.py; run host \`ato build\` to compile custom .ato overrides directly.`
    );
  }
  const atoStatus = runAtopileBuild(dir, safeSlug, 'default');
  const atoVerLabel = atoStatus.version ? ` v${atoStatus.version}` : '';
  if (atoStatus.status === 'passed') {
    logBoth('success', `[atopile] Host \`ato${atoVerLabel} build\` PASSED in ${atoStatus.durationMs}ms (${atoStatus.artifacts.length} artifact(s)).`);
  } else if (atoStatus.status === 'failed') {
    logBoth('warn', `[atopile] Host \`ato${atoVerLabel} build\` exited with code ${atoStatus.exitCode} (${atoStatus.issues.length} issue(s)); continuing strict KiCad check.`);
    const detailLines = atoStatus.issues.slice(0, 4).map((iss) => {
      const loc = iss.file ? `${iss.file}${iss.line ? `:${iss.line}` : ''}: ` : '';
      return `${loc}${iss.message}`;
    });
    const rawTail = `${atoStatus.stderrTail || ''}\n${atoStatus.stdoutTail || ''}`
      .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !/^[│╭╰─┌┐└┘═║╔╗╚╝]+$/.test(l));
    if (
      detailLines.length === 0 ||
      detailLines.every((d) => d.includes('See stderr log for details'))
    ) {
      for (const line of rawTail.slice(-3)) {
        detailLines.push(line.slice(0, 260));
      }
    }
    for (const d of detailLines) {
      logBoth('warn', `[atopile]   ${d}`);
    }
  } else {
    logBoth('info', `[atopile] Host \`ato\` CLI not installed (files ready on disk). Continuing strict KiCad check.`);
  }
  logBoth(
    resolved.ok ? 'info' : 'error',
    `[Stage 2/3] Strict KiCad library check: symbols=${resolved.symbolDir ?? 'NOT FOUND'}, footprints=${resolved.footprintDir ?? 'NOT FOUND'} -> ${resolved.ok ? 'PASS' : `${resolved.errors.length} ERROR(S)`}.`
  );

  // HARD FAIL on missing/incompatible KiCad symbols, footprints, pins, or pads — ZERO silent fallbacks!
  if (!resolved.ok) {
    clearStaleKiCadOutputs(buildDir, safeSlug);
    writeValidationReport(buildDir, safeSlug, resolved.errors, resolved.symbolDir, resolved.footprintDir);

    for (const err of resolved.errors) {
      logBoth('error', `[${err.code}] ${err.module ? `${err.module}: ` : ''}${err.message}${err.hint ? ` (${err.hint})` : ''}`);
    }

    const durationMs = Math.max(1, Date.now() - started);
    const summary = `BUILD BLOCKED: ${resolved.errors.length} real KiCad library compatibility error(s). No fake schematic/PCB files were generated.`;
    logBoth('error', summary);

    dbUpsertProject({
      slug: safeSlug,
      name: row.name,
      description: row.description,
      targetMcu: row.target_mcu,
      netCount: pcbLayout.metrics.totalNets,
      moduleCount: compiled.modules.length,
      drcErrors: resolved.errors.length,
      drcWarnings: pcbLayout.metrics.drcWarnings + pcbLayout.metrics.ercWarnings,
      lastBuildAt: new Date().toISOString(),
    });

    dbInsertBuildRun({
      projectSlug: safeSlug,
      status: 'failed',
      durationMs,
      netCount: pcbLayout.metrics.totalNets,
      routedCount: pcbLayout.metrics.routedNets,
      drcErrors: resolved.errors.length,
      drcWarnings: pcbLayout.metrics.drcWarnings,
      ercErrors: pcbLayout.metrics.ercErrors,
      ercWarnings: pcbLayout.metrics.ercWarnings,
      summary,
    });

    return getProjectFullState(safeSlug);
  }

  // All real KiCad symbols, footprints, pins, and pads passed!
  // Run real geometry-driven placement & DRC-aware 2-layer grid A* router on parsed .kicad_mod geometry.
  const realPcbLayout = solveAndRouteRealPcb(compiled, resolved);
  logBoth(
    realPcbLayout.metrics.unconnectedCount === 0 && realPcbLayout.metrics.drcErrors === 0 ? 'info' : 'warn',
    `[Real PCB Engine] Placed ${realPcbLayout.metrics.componentCount} footprints (0 fake coords), routed ${realPcbLayout.metrics.routedNets}/${realPcbLayout.metrics.totalNets} nets (${realPcbLayout.metrics.totalTrackLengthMm}mm copper, ${realPcbLayout.vias.length} vias, ${realPcbLayout.metrics.unconnectedCount} unrouted, ${realPcbLayout.metrics.drcErrors} DRC error(s)).`
  );
  if (realPcbLayout.metrics.drcErrors > 0 || realPcbLayout.metrics.unconnectedCount > 0) {
    const drcErrIssues = realPcbLayout.issues.filter((i) => i.severity === 'error' && i.source === 'DRC');
    for (const iss of drcErrIssues.slice(0, 10)) {
      logBoth('error', `[DRC:${iss.code}] ${iss.message}`);
    }
    if (drcErrIssues.length > 10) {
      logBoth('error', `[DRC] ...and ${drcErrIssues.length - 10} more DRC error(s). See Problems tab for full list.`);
    }
  }

  const artifacts = generateStrictKiCadArtifacts(compiled, realPcbLayout, resolved, kicadCli.majorVersion);
  fs.writeFileSync(resolveSafePath(buildDir, `${safeSlug}.kicad_sch`), artifacts.schContent, 'utf8');
  fs.writeFileSync(resolveSafePath(buildDir, `${safeSlug}.kicad_pcb`), artifacts.pcbContent, 'utf8');
  fs.writeFileSync(resolveSafePath(buildDir, `${safeSlug}.kicad_dru`), artifacts.druContent, 'utf8');
  fs.writeFileSync(resolveSafePath(buildDir, 'netlist.json'), artifacts.netlistJson, 'utf8');
  fs.writeFileSync(resolveSafePath(buildDir, 'drc_report.json'), artifacts.drcReportJson, 'utf8');
  fs.writeFileSync(resolveSafePath(buildDir, 'build_pipeline.py'), artifacts.buildPipelinePy, 'utf8');

  // Stage 3: Execute real kicad-cli strictly
  const nativeRes = runNativeKiCadCli(buildDir, safeSlug);
  for (const m of nativeRes.messages) {
    logBoth('info', `[kicad-cli] ${m}`);
  }
  for (const err of nativeRes.errors) {
    logBoth('error', `[${err.code}] ${err.message}`);
  }

  writeValidationReport(buildDir, safeSlug, nativeRes.errors, resolved.symbolDir, resolved.footprintDir);

  const durationMs = Math.max(1, Date.now() - started);
  const totalErr = nativeRes.errors.length + realPcbLayout.metrics.dslErrors + realPcbLayout.metrics.drcErrors;
  const totalWarn = realPcbLayout.metrics.drcWarnings + realPcbLayout.metrics.ercWarnings;
  const status: 'passed' | 'warnings' | 'failed' =
    totalErr > 0 ? 'failed' : totalWarn > 0 ? 'warnings' : 'passed';

  const summary =
    totalErr > 0
      ? `Build FAILED (${totalErr} error(s), ${realPcbLayout.metrics.unconnectedCount} unrouted) in ${durationMs}ms.`
      : `Real KiCad build PASSED in ${durationMs}ms — ${realPcbLayout.metrics.routedNets}/${realPcbLayout.metrics.totalNets} nets routed (${realPcbLayout.metrics.totalTrackLengthMm}mm copper, ${realPcbLayout.vias.length} vias).`;
  logBoth(status === 'failed' ? 'error' : status === 'warnings' ? 'warn' : 'success', `[Stage 3/3] ${summary}`);

  dbUpsertProject({
    slug: safeSlug,
    name: row.name,
    description: row.description,
    targetMcu: row.target_mcu,
    netCount: realPcbLayout.metrics.totalNets,
    moduleCount: compiled.modules.length,
    drcErrors: totalErr,
    drcWarnings: totalWarn,
    lastBuildAt: new Date().toISOString(),
  });

  dbInsertBuildRun({
    projectSlug: safeSlug,
    status,
    durationMs,
    netCount: realPcbLayout.metrics.totalNets,
    routedCount: realPcbLayout.metrics.routedNets,
    drcErrors: totalErr,
    drcWarnings: totalWarn,
    ercErrors: realPcbLayout.metrics.ercErrors,
    ercWarnings: realPcbLayout.metrics.ercWarnings,
    summary,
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
  const status = readKiCadStatus(safeSlug);
  if (status.errors.length > 0) return null;
  const dir = getProjectDir(safeSlug);
  const targetName = kind === 'schematic.svg' ? `${safeSlug}.svg` : `${safeSlug}_pcb.svg`;
  const svgPath = resolveSafePath(dir, 'build', 'svg', targetName);
  if (!fs.existsSync(svgPath)) return null;
  return svgPath;
}
