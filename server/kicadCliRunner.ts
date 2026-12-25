import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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
        // Sort descending so 10.x always wins over 9.x / 8.x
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

  // Deduplicate while preserving priority order (KICAD_CLI_PATH -> PATH -> KiCad 10 -> older fallback)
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
        ? 'kicad-cli.exe (KiCad 10) tidak ditemukan. Jalankan scripts\\install.bat atau atur KICAD_CLI_PATH di file .env (misal: C:\\Program Files\\KiCad\\10.0\\bin\\kicad-cli.exe).'
        : 'kicad-cli (KiCad 10) tidak terpasang di lingkungan ini. Jalankan ./scripts/install.sh secara lokal atau atur KICAD_CLI_PATH di file .env untuk mengaktifkan ekspor SVG, ERC, DRC, dan Gerber native.',
  };
}

export interface NativeKiCadBuildOutput {
  ranNative: boolean;
  version?: string | null;
  schSvgPath?: string;
  pcbSvgPath?: string;
  ercJsonPath?: string;
  drcJsonPath?: string;
  messages: string[];
}

/**
 * Safely executes native KiCad 10 `kicad-cli` without shell interpolation when installed.
 * Produces genuine KiCad SVG exports, ERC, and DRC reports directly inside `projects/<slug>/build/`.
 */
export function runNativeKiCadCli(
  projectBuildDir: string,
  slug: string
): NativeKiCadBuildOutput {
  const status = detectKiCadCli();
  if (!status.available || !status.executable) {
    return {
      ranNative: false,
      messages: [status.reason || 'kicad-cli (KiCad 10) unavailable'],
    };
  }

  const bin = status.executable;
  const schFile = path.join(projectBuildDir, `${slug}.kicad_sch`);
  const pcbFile = path.join(projectBuildDir, `${slug}.kicad_pcb`);
  const svgDir = path.join(projectBuildDir, 'svg');
  fs.mkdirSync(svgDir, { recursive: true });

  const messages: string[] = [
    `Using kicad-cli ${status.version || 'unknown'} (${bin})`,
  ];
  if (status.majorVersion !== null && status.majorVersion !== TARGET_KICAD_MAJOR) {
    messages.push(
      `Warning: target is KiCad ${TARGET_KICAD_MAJOR}, but detected v${status.version}. Proceeding with backward-compatible S-expression files.`
    );
  }

  const out: NativeKiCadBuildOutput = {
    ranNative: true,
    version: status.version,
    messages,
  };

  try {
    execFileSync(bin, ['sch', 'export', 'svg', '--output', svgDir, schFile], {
      timeout: 25000,
      stdio: 'pipe',
    });
    const schSvg = path.join(svgDir, `${slug}.svg`);
    if (fs.existsSync(schSvg)) {
      out.schSvgPath = schSvg;
      messages.push(`Exported schematic SVG (${path.basename(schSvg)})`);
    }
  } catch (err) {
    messages.push(`sch export svg failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const pcbSvg = path.join(svgDir, `${slug}_pcb.svg`);
    execFileSync(
      bin,
      [
        'pcb',
        'export',
        'svg',
        '--layers',
        'F.Cu,B.Cu,F.SilkS,Edge.Cuts',
        '--output',
        pcbSvg,
        pcbFile,
      ],
      { timeout: 25000, stdio: 'pipe' }
    );
    if (fs.existsSync(pcbSvg)) {
      out.pcbSvgPath = pcbSvg;
      messages.push(`Exported PCB SVG (${path.basename(pcbSvg)})`);
    }
  } catch (err) {
    messages.push(`pcb export svg failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const ercPath = path.join(projectBuildDir, 'kicad_erc.json');
    execFileSync(bin, ['sch', 'erc', '--format', 'json', '--output', ercPath, schFile], {
      timeout: 25000,
      stdio: 'pipe',
    });
    if (fs.existsSync(ercPath)) out.ercJsonPath = ercPath;
  } catch {
    const ercPath = path.join(projectBuildDir, 'kicad_erc.json');
    if (fs.existsSync(ercPath)) out.ercJsonPath = ercPath;
  }

  try {
    const drcPath = path.join(projectBuildDir, 'kicad_drc.json');
    execFileSync(bin, ['pcb', 'drc', '--format', 'json', '--output', drcPath, pcbFile], {
      timeout: 25000,
      stdio: 'pipe',
    });
    if (fs.existsSync(drcPath)) out.drcJsonPath = drcPath;
  } catch {
    const drcPath = path.join(projectBuildDir, 'kicad_drc.json');
    if (fs.existsSync(drcPath)) out.drcJsonPath = drcPath;
  }

  return out;
}
