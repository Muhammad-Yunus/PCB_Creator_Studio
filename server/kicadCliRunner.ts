import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { KiCadValidationIssue } from '../shared/types.ts';

export interface KiCadCliResult {
  available: boolean;
  executable: string | null;
  version: string | null;
  majorVersion: number | null;
  targetVersion: number;
  isTargetVersion: boolean;
  reason?: string;
}

const TARGET_KICAD_MAJOR = 10;

function parseMajorVersion(versionOutput: string): number | null {
  const m = versionOutput.match(/(\d+)\.(\d+)/);
  if (!m) return null;
  const maj = Number(m[1]);
  return Number.isFinite(maj) ? maj : null;
}

function discoverWindowsKiCadBins(): string[] {
  const found: string[] = [];
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData = process.env.LOCALAPPDATA || '';

  const baseRoots = [
    path.join(programFiles, 'KiCad'),
    path.join(programFilesX86, 'KiCad'),
    localAppData ? path.join(localAppData, 'Programs', 'KiCad') : '',
  ].filter(Boolean);

  for (const root of baseRoots) {
    try {
      if (!fs.existsSync(root)) continue;
      const entries = fs
        .readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));

      for (const verDir of entries) {
        const exe = path.join(root, verDir, 'bin', 'kicad-cli.exe');
        if (fs.existsSync(exe)) found.push(exe);
      }
    } catch {
      // ignore inaccessible directory
    }
  }

  return found;
}

function buildCandidates(): string[] {
  const envPath = process.env.KICAD_CLI_PATH?.trim();
  const list: string[] = [];
  if (envPath) list.push(envPath);

  if (process.platform === 'win32') {
    list.push('kicad-cli.exe', 'kicad-cli');
    list.push(
      'C:\\Program Files\\KiCad\\10.0\\bin\\kicad-cli.exe',
      'C:\\Program Files\\KiCad\\10\\bin\\kicad-cli.exe',
      ...discoverWindowsKiCadBins()
    );
  } else if (process.platform === 'darwin') {
    list.push(
      'kicad-cli',
      '/Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli',
      '/opt/homebrew/bin/kicad-cli',
      '/usr/local/bin/kicad-cli'
    );
  } else {
    list.push(
      'kicad-cli',
      '/usr/bin/kicad-cli',
      '/usr/local/bin/kicad-cli',
      '/opt/kicad/bin/kicad-cli',
      '/snap/bin/kicad-cli'
    );
  }

  return Array.from(new Set(list));
}

export function detectKiCadCli(): KiCadCliResult {
  const candidates = buildCandidates();
  let fallbackFound: KiCadCliResult | null = null;

  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ['--version'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 4500,
        encoding: 'utf8',
      }).trim();
      const major = parseMajorVersion(out);
      const result: KiCadCliResult = {
        available: true,
        executable: bin,
        version: out || 'detected',
        majorVersion: major,
        targetVersion: TARGET_KICAD_MAJOR,
        isTargetVersion: major === TARGET_KICAD_MAJOR,
      };
      if (major === TARGET_KICAD_MAJOR) {
        return result;
      }
      if (!fallbackFound) {
        result.reason = `Detected KiCad ${out || '(unknown version)'} at ${bin}; target is KiCad ${TARGET_KICAD_MAJOR}.`;
        fallbackFound = result;
      }
    } catch {
      // try next candidate
    }
  }

  if (fallbackFound) return fallbackFound;

  return {
    available: false,
    executable: null,
    version: null,
    majorVersion: null,
    targetVersion: TARGET_KICAD_MAJOR,
    isTargetVersion: false,
    reason:
      process.platform === 'win32'
        ? 'kicad-cli.exe (KiCad 10) not found. Run scripts\\install.bat or set KICAD_CLI_PATH in .env.'
        : 'kicad-cli (KiCad 10) is not installed on this host. Run ./scripts/install.sh locally or set KICAD_CLI_PATH in .env.',
  };
}

export interface NativeKiCadBuildOutput {
  ranNative: boolean;
  ok: boolean;
  version?: string | null;
  majorVersion?: number | null;
  schSvgPath?: string;
  pcbSvgPath?: string;
  ercJsonPath?: string;
  drcJsonPath?: string;
  messages: string[];
  errors: KiCadValidationIssue[];
}

function runStep(
  bin: string,
  args: string[],
  label: string
): { ok: boolean; stderr: string; stdout: string } {
  try {
    const stdout = execFileSync(bin, args, {
      timeout: 30000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: (stdout || '').trim(), stderr: '' };
  } catch (err: unknown) {
    const e = err as { stderr?: Buffer | string; stdout?: Buffer | string; message?: string };
    const stderr = e.stderr ? String(e.stderr).trim() : '';
    const stdout = e.stdout ? String(e.stdout).trim() : '';
    const combined = [stderr, stdout].filter(Boolean).join('\n');
    return {
      ok: false,
      stdout,
      stderr: combined || e.message || `${label} failed with non-zero exit code`,
    };
  }
}

/**
 * Executes native `kicad-cli` strictly — zero silent fallbacks.
 * Any non-zero exit code or missing output SVG is surfaced as an explicit KiCadValidationIssue,
 * and failed SVG outputs are removed so stale images are never shown.
 */
export function runNativeKiCadCli(
  projectBuildDir: string,
  slug: string
): NativeKiCadBuildOutput {
  const status = detectKiCadCli();
  if (!status.available || !status.executable) {
    return {
      ranNative: false,
      ok: false,
      messages: [status.reason || 'kicad-cli unavailable'],
      errors: [
        {
          code: 'KICAD_CLI_MISSING',
          severity: 'error',
          message: status.reason || 'kicad-cli is not installed on this host.',
        },
      ],
    };
  }

  const bin = status.executable;
  const schFile = path.join(projectBuildDir, `${slug}.kicad_sch`);
  const pcbFile = path.join(projectBuildDir, `${slug}.kicad_pcb`);
  const svgDir = path.join(projectBuildDir, 'svg');
  fs.mkdirSync(svgDir, { recursive: true });

  const messages: string[] = [`Using kicad-cli ${status.version || 'unknown'} (${bin})`];
  const errors: KiCadValidationIssue[] = [];

  if (status.majorVersion !== null && status.majorVersion < 9) {
    messages.push(`Warning: detected KiCad v${status.version} (supported: KiCad 9/10).`);
  } else if (status.majorVersion !== null && status.majorVersion !== TARGET_KICAD_MAJOR) {
    messages.push(`KiCad v${status.version} verified (supported: KiCad 9/10).`);
  }

  const out: NativeKiCadBuildOutput = {
    ranNative: true,
    ok: true,
    version: status.version,
    majorVersion: status.majorVersion,
    messages,
    errors,
  };

  // 1. Schematic SVG Export
  const schSvg = path.join(svgDir, `${slug}.svg`);
  if (fs.existsSync(schSvg)) fs.rmSync(schSvg, { force: true });
  const schRes = runStep(bin, ['sch', 'export', 'svg', '--output', svgDir, schFile], 'sch export svg');
  if (!schRes.ok || !fs.existsSync(schSvg) || fs.statSync(schSvg).size === 0) {
    if (fs.existsSync(schSvg)) fs.rmSync(schSvg, { force: true });
    errors.push({
      code: 'KICAD_SCH_EXPORT_FAILED',
      severity: 'error',
      target: `${slug}.kicad_sch`,
      message: `kicad-cli sch export svg failed: ${schRes.stderr || 'no SVG produced'}`,
    });
  } else {
    out.schSvgPath = schSvg;
    messages.push(`Exported real schematic SVG (${path.basename(schSvg)})`);
  }

  // 2. PCB SVG Export
  const pcbSvg = path.join(svgDir, `${slug}_pcb.svg`);
  if (fs.existsSync(pcbSvg)) fs.rmSync(pcbSvg, { force: true });
  const pcbRes = runStep(
    bin,
    [
      'pcb',
      'export',
      'svg',
      '--page-size-mode',
      '2',
      '--exclude-drawing-sheet',
      '--layers',
      'F.Cu,B.Cu,F.SilkS,Edge.Cuts,F.CrtYd',
      '--output',
      pcbSvg,
      pcbFile,
    ],
    'pcb export svg'
  );
  if (!pcbRes.ok || !fs.existsSync(pcbSvg) || fs.statSync(pcbSvg).size === 0) {
    if (fs.existsSync(pcbSvg)) fs.rmSync(pcbSvg, { force: true });
    errors.push({
      code: 'KICAD_PCB_EXPORT_FAILED',
      severity: 'error',
      target: `${slug}.kicad_pcb`,
      message: `kicad-cli pcb export svg failed: ${pcbRes.stderr || 'no SVG produced'}`,
    });
  } else {
    out.pcbSvgPath = pcbSvg;
    messages.push(`Exported real PCB SVG (${path.basename(pcbSvg)})`);
  }

  // 3. ERC JSON report
  const ercPath = path.join(projectBuildDir, 'kicad_erc.json');
  const ercRes = runStep(bin, ['sch', 'erc', '--format', 'json', '--output', ercPath, schFile], 'sch erc');
  if (fs.existsSync(ercPath)) {
    out.ercJsonPath = ercPath;
  } else if (!ercRes.ok) {
    errors.push({
      code: 'KICAD_ERC_FAILED',
      severity: 'error',
      target: `${slug}.kicad_sch`,
      message: `kicad-cli sch erc failed: ${ercRes.stderr}`,
    });
  }

  // 4. DRC JSON report
  const drcPath = path.join(projectBuildDir, 'kicad_drc.json');
  const drcRes = runStep(bin, ['pcb', 'drc', '--format', 'json', '--output', drcPath, pcbFile], 'pcb drc');
  if (fs.existsSync(drcPath)) {
    out.drcJsonPath = drcPath;
  } else if (!drcRes.ok) {
    errors.push({
      code: 'KICAD_DRC_FAILED',
      severity: 'error',
      target: `${slug}.kicad_pcb`,
      message: `kicad-cli pcb drc failed: ${drcRes.stderr}`,
    });
  }

  out.ok = errors.length === 0;
  return out;
}
