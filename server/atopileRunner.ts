/**
 * Safe host `ato` / `atopile` CLI runner.
 *
 * - Never uses shell string interpolation (strict execFileSync arg arrays).
 * - Confines all paths and validates target names before invoking the host binary.
 * - Zero silent fallbacks: honestly reports `missing_cli` when `ato` is not
 *   installed in the environment (e.g. cloud preview sandbox).
 * - Parses real stdout/stderr diagnostics and scans real build artifacts on disk.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ATOPILE_REQUIRED_SPEC } from '../shared/atopileEmitter.ts';
import type {
  AtopileArtifactInfo,
  AtopileBuildIssue,
  AtopileBuildStatus,
} from '../shared/types.ts';

export interface AtopileCliDetection {
  available: boolean;
  executable: string | null;
  version: string | null;
  reason: string;
}

const DEFAULT_INSTALL_HINT = 'uv tool install atopile  # atau: pipx install atopile';
const BUILD_TIMEOUT_MS = 120_000;
const VERSION_TIMEOUT_MS = 5_000;
const MAX_OUTPUT_CHARS = 8_000;
const MAX_ARTIFACTS = 60;

function trimTail(text: string, maxChars = MAX_OUTPUT_CHARS): string {
  const s = String(text || '').trim();
  if (s.length <= maxChars) return s;
  return `…[truncated]\n${s.slice(-maxChars)}`;
}

function resolveFromPath(cmd: string): string | null {
  const lookup = process.platform === 'win32' ? 'where' : 'which';
  try {
    const out = execFileSync(lookup, [cmd], {
      encoding: 'utf8',
      timeout: 3_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const first = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    return first && fs.existsSync(first) ? first : null;
  } catch {
    return null;
  }
}

function probeVersion(executable: string): string | null {
  try {
    const out = execFileSync(executable, ['--version'], {
      encoding: 'utf8',
      timeout: VERSION_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const line = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
    const verMatch = line.match(/(\d+\.\d+\.\d+(?:[-+.\w]*)?)/);
    return verMatch ? verMatch[1] : line || 'installed';
  } catch {
    return null;
  }
}

export function detectAtopileCli(): AtopileCliDetection {
  const cwd = process.cwd();
  const home = os.homedir();
  const candidates: string[] = [];

  if (process.env.ATO_CLI_PATH?.trim()) {
    candidates.push(process.env.ATO_CLI_PATH.trim());
  }

  for (const cmd of ['ato', 'atopile']) {
    const found = resolveFromPath(cmd);
    if (found) candidates.push(found);
  }

  candidates.push(
    path.resolve(cwd, '.venv', 'bin', 'ato'),
    path.resolve(cwd, '.venv', 'bin', 'atopile'),
    path.resolve(cwd, '.venv', 'Scripts', 'ato.exe'),
    path.resolve(cwd, '.venv', 'Scripts', 'atopile.exe'),
    path.resolve(home, '.local', 'bin', 'ato'),
    path.resolve(home, '.local', 'bin', 'atopile'),
    '/usr/local/bin/ato',
    '/usr/local/bin/atopile'
  );

  const seen = new Set<string>();
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    try {
      if (!fs.existsSync(cand) || fs.statSync(cand).isDirectory()) continue;
      const version = probeVersion(cand);
      if (version !== null) {
        return {
          available: true,
          executable: cand,
          version,
          reason: `Detected ${cand} (v${version})`,
        };
      }
    } catch {
      // continue probing next candidate
    }
  }

  return {
    available: false,
    executable: null,
    version: null,
    reason: `Host atopile CLI (ato / atopile) is not installed. Install locally with: ${DEFAULT_INSTALL_HINT}`,
  };
}

function classifyArtifactKind(relPath: string): AtopileArtifactInfo['kind'] {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.kicad_pcb')) return 'pcb';
  if (lower.endsWith('.net') || lower.includes('netlist')) return 'netlist';
  if (lower.includes('bom') && (lower.endsWith('.csv') || lower.endsWith('.json') || lower.endsWith('.tsv'))) {
    return 'bom';
  }
  if (lower.includes('gerber') || lower.endsWith('.gbr') || lower.endsWith('.drl')) return 'gerber';
  if (lower.includes('layouts/')) return 'layout';
  return 'other';
}

function scanAtopileArtifacts(projectDir: string): AtopileArtifactInfo[] {
  const artifacts: AtopileArtifactInfo[] = [];
  const roots = ['build/builds', 'layouts'];

  const walk = (dir: string, relBase: string) => {
    if (artifacts.length >= MAX_ARTIFACTS || !fs.existsSync(dir)) return;
    let items: fs.Dirent[] = [];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (artifacts.length >= MAX_ARTIFACTS) break;
      const full = path.join(dir, item.name);
      const rel = `${relBase}/${item.name}`.replace(/\\/g, '/');
      if (item.isDirectory()) {
        if (item.name === '.git' || item.name === 'cache' || item.name === '__pycache__') continue;
        walk(full, rel);
      } else {
        try {
          const stat = fs.statSync(full);
          artifacts.push({
            path: rel,
            size: stat.size,
            kind: classifyArtifactKind(rel),
          });
        } catch {
          // ignore transient file error
        }
      }
    }
  };

  for (const r of roots) {
    walk(path.join(projectDir, r), r);
  }
  return artifacts;
}

function stripAnsi(text: string): string {
  return String(text || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

function parseAtopileDiagnostics(stdout: string, stderr: string): AtopileBuildIssue[] {
  const combined = stripAnsi(`${stdout}\n${stderr}`);
  const issues: AtopileBuildIssue[] = [];
  const seen = new Set<string>();

  for (const rawLine of combined.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const isError =
      /\b(ERROR|CRITICAL|FAIL(?:ED)?|BuildException|UserException|ParseError|SyntaxError|ValueError|VersionError|KeyError|AssertionError|Traceback|Exception|mismatch|not compatible|invalid|cannot|could not|no such)\b/i.test(
        line
      );
    const isWarn = !isError && /\b(WARNING|WARN)\b/i.test(line);
    if (!isError && !isWarn) continue;

    const fileMatch = line.match(/([A-Za-z0-9_./-]+\.(?:ato|yaml|yml)):(\d+)/);
    const message = line.slice(0, 320);
    const dedupeKey = `${isError ? 'E' : 'W'}:${message}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    issues.push({
      code: isError ? 'ATO_BUILD_ERROR' : 'ATO_BUILD_WARNING',
      severity: isError ? 'error' : 'warning',
      message,
      file: fileMatch?.[1],
      line: fileMatch ? Number(fileMatch[2]) : undefined,
    });

    if (issues.length >= 25) break;
  }

  return issues;
}

function getStatusReportPath(projectDir: string): string {
  const logsDir = path.join(projectDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  return path.join(logsDir, 'atopile_build.json');
}

export function writeAtopileStatusReport(projectDir: string, status: AtopileBuildStatus): void {
  try {
    fs.writeFileSync(getStatusReportPath(projectDir), JSON.stringify(status, null, 2) + '\n', 'utf8');
  } catch {
    // non-fatal report persistence error
  }
}

export function readAtopileStatus(projectDir: string): AtopileBuildStatus {
  const cli = detectAtopileCli();
  const reportPath = path.join(projectDir, 'logs', 'atopile_build.json');
  const artifacts = scanAtopileArtifacts(projectDir);

  if (fs.existsSync(reportPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as Partial<AtopileBuildStatus>;
      return {
        installed: cli.available,
        executable: cli.executable,
        version: cli.version,
        requiredSpec: ATOPILE_REQUIRED_SPEC,
        target: typeof parsed.target === 'string' ? parsed.target : 'default',
        lastRunAt: typeof parsed.lastRunAt === 'string' ? parsed.lastRunAt : null,
        status:
          parsed.status === 'passed' ||
          parsed.status === 'failed' ||
          parsed.status === 'missing_cli'
            ? parsed.status
            : 'idle',
        durationMs: typeof parsed.durationMs === 'number' ? parsed.durationMs : null,
        exitCode: typeof parsed.exitCode === 'number' ? parsed.exitCode : null,
        issues: Array.isArray(parsed.issues) ? parsed.issues : [],
        artifacts,
        stdoutTail: typeof parsed.stdoutTail === 'string' ? parsed.stdoutTail : '',
        stderrTail: typeof parsed.stderrTail === 'string' ? parsed.stderrTail : '',
        installHint: cli.available ? undefined : DEFAULT_INSTALL_HINT,
      };
    } catch {
      // fall through to fresh status if report is corrupt
    }
  }

  return {
    installed: cli.available,
    executable: cli.executable,
    version: cli.version,
    requiredSpec: ATOPILE_REQUIRED_SPEC,
    target: 'default',
    lastRunAt: null,
    status: cli.available ? 'idle' : 'missing_cli',
    durationMs: null,
    exitCode: null,
    issues: cli.available
      ? []
      : [
          {
            code: 'ATOPILE_CLI_MISSING',
            severity: 'info',
            message: 'Host `ato` CLI belum terpasang di environment ini. File proyek atopile (ato.yaml, main.ato, modules/*.ato) tetap valid dan siap dijalankan di komputer lokal.',
            hint: DEFAULT_INSTALL_HINT,
          },
        ],
    artifacts,
    stdoutTail: '',
    stderrTail: '',
    installHint: cli.available ? undefined : DEFAULT_INSTALL_HINT,
  };
}

export function runAtopileBuild(
  projectDir: string,
  _slug: string,
  target = 'default'
): AtopileBuildStatus {
  const safeTarget = String(target || 'default').trim();
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(safeTarget)) {
    throw new Error('Invalid atopile build target name.');
  }

  const cli = detectAtopileCli();
  const started = Date.now();
  const nowIso = new Date().toISOString();

  if (!cli.available || !cli.executable) {
    const missing: AtopileBuildStatus = {
      installed: false,
      executable: null,
      version: null,
      requiredSpec: ATOPILE_REQUIRED_SPEC,
      target: safeTarget,
      lastRunAt: nowIso,
      status: 'missing_cli',
      durationMs: Math.max(1, Date.now() - started),
      exitCode: null,
      issues: [
        {
          code: 'ATOPILE_CLI_MISSING',
          severity: 'warning',
          message: 'Perintah `ato build` tidak dijalankan karena CLI atopile (`ato`/`atopile`) tidak ditemukan di host.',
          hint: DEFAULT_INSTALL_HINT,
        },
      ],
      artifacts: scanAtopileArtifacts(projectDir),
      stdoutTail: '',
      stderrTail: cli.reason,
      installHint: DEFAULT_INSTALL_HINT,
    };
    writeAtopileStatusReport(projectDir, missing);
    return missing;
  }

  // `ato build` builds the default target across atopile 0.10–0.16+; `-b <target>` selects non-default targets.
  const args = safeTarget === 'default' ? ['build'] : ['build', '-b', safeTarget];
  let stdout = '';
  let stderr = '';
  let exitCode = 0;
  let timedOut = false;

  try {
    stdout = execFileSync(cli.executable, args, {
      cwd: projectDir,
      encoding: 'utf8',
      timeout: BUILD_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NO_COLOR: '1',
        PYTHONUNBUFFERED: '1',
      },
    });
  } catch (err: unknown) {
    const e = err as {
      status?: number | null;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      killed?: boolean;
      signal?: string;
      message?: string;
    };
    stdout = typeof e.stdout === 'string' ? e.stdout : e.stdout ? e.stdout.toString('utf8') : '';
    stderr = typeof e.stderr === 'string' ? e.stderr : e.stderr ? e.stderr.toString('utf8') : e.message || '';
    exitCode = typeof e.status === 'number' ? e.status : 1;
    timedOut = Boolean(e.killed && e.signal === 'SIGTERM');
  }

  const parsedIssues = parseAtopileDiagnostics(stdout, stderr);
  if (timedOut) {
    parsedIssues.unshift({
      code: 'ATO_BUILD_TIMEOUT',
      severity: 'error',
      message: `ato build exceeded timeout of ${BUILD_TIMEOUT_MS / 1000}s and was terminated.`,
    });
  } else if (exitCode !== 0 && parsedIssues.every((i) => i.severity !== 'error')) {
    const rawTailLines = stripAnsi(`${stderr}\n${stdout}`)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !/^[│╭╰─┌┐└┘═║╔╗╚╝]+$/.test(l));
    const snippet = rawTailLines.slice(-3).join(' | ').slice(0, 320);
    parsedIssues.unshift({
      code: 'ATO_BUILD_FAILED',
      severity: 'error',
      message: snippet
        ? `ato build exited with code ${exitCode}: ${snippet}`
        : `ato build exited with code ${exitCode} (empty stdout/stderr).`,
    });
  }

  const status: AtopileBuildStatus = {
    installed: true,
    executable: cli.executable,
    version: cli.version,
    requiredSpec: ATOPILE_REQUIRED_SPEC,
    target: safeTarget,
    lastRunAt: nowIso,
    status: exitCode === 0 && !timedOut ? 'passed' : 'failed',
    durationMs: Math.max(1, Date.now() - started),
    exitCode,
    issues: parsedIssues,
    artifacts: scanAtopileArtifacts(projectDir),
    stdoutTail: trimTail(stdout),
    stderrTail: trimTail(stderr),
  };
  writeAtopileStatusReport(projectDir, status);
  return status;
}

const ATO_PACKAGE_SPEC_RE = /^[a-zA-Z0-9][a-zA-Z0-9._\/-]{1,95}(?:@[a-zA-Z0-9._^~+-]{1,32})?$/;

export function runAtopileAdd(
  projectDir: string,
  packageSpec: string
): import('../shared/types.ts').AtoAddResult {
  const cleanSpec = String(packageSpec || '').trim();
  if (!cleanSpec || cleanSpec.includes('..') || cleanSpec.startsWith('-') || !ATO_PACKAGE_SPEC_RE.test(cleanSpec)) {
    throw new Error('Invalid atopile package name. Example: "atopile/generics" or "atopile/ti-tca9548a".');
  }

  const cli = detectAtopileCli();
  if (!cli.available || !cli.executable) {
    return {
      ok: false,
      packageSpec: cleanSpec,
      installed: false,
      exitCode: null,
      stdoutTail: '',
      stderrTail: cli.reason,
      message: `Host \`ato\` CLI belum terpasang. Jalankan di komputer lokal: ato add ${cleanSpec}`,
      installHint: DEFAULT_INSTALL_HINT,
    };
  }

  let stdout = '';
  let stderr = '';
  let exitCode = 0;

  try {
    stdout = execFileSync(cli.executable, ['add', cleanSpec], {
      cwd: projectDir,
      encoding: 'utf8',
      timeout: BUILD_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NO_COLOR: '1',
        PYTHONUNBUFFERED: '1',
      },
    });
  } catch (err: unknown) {
    const e = err as {
      status?: number | null;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
    };
    stdout = typeof e.stdout === 'string' ? e.stdout : e.stdout ? e.stdout.toString('utf8') : '';
    stderr = typeof e.stderr === 'string' ? e.stderr : e.stderr ? e.stderr.toString('utf8') : e.message || '';
    exitCode = typeof e.status === 'number' ? e.status : 1;
  }

  return {
    ok: exitCode === 0,
    packageSpec: cleanSpec,
    installed: true,
    exitCode,
    stdoutTail: trimTail(stdout, 4_000),
    stderrTail: trimTail(stderr, 4_000),
    message:
      exitCode === 0
        ? `Installed package ${cleanSpec} via host \`ato add\`.`
        : `\`ato add ${cleanSpec}\` exited with code ${exitCode}.`,
  };
}
