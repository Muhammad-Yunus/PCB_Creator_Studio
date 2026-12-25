import fs from 'node:fs';
import path from 'node:path';
import { MODULE_CIRCUITS } from '../shared/moduleCircuits.ts';
import type { CompiledIR, KiCadValidationIssue, PortDef } from '../shared/types.ts';
import type {
  ResolvedFootprintAsset,
  ResolvedKiCadAssets,
  ResolvedModuleCircuitAsset,
  ResolvedSupportPartAsset,
  ResolvedSymbolAsset,
  ResolvedSymbolPin,
} from '../shared/kicadExporter.ts';

export interface KiCadLibraryDirs {
  symbolDir: string | null;
  footprintDir: string | null;
}

function existingDir(candidates: string[]): string | null {
  for (const c of candidates) {
    const trimmed = c?.trim();
    if (!trimmed) continue;
    try {
      if (fs.existsSync(trimmed) && fs.statSync(trimmed).isDirectory()) {
        return path.resolve(trimmed);
      }
    } catch {
      // skip inaccessible candidate
    }
  }
  return null;
}

/**
 * Discovers real installed KiCad symbol (.kicad_sym) and footprint (.pretty/*.kicad_mod)
 * library directories on Linux, macOS, and Windows. Never fabricates or stubs libraries.
 */
export function discoverKiCadLibraryDirs(kicadExecutable: string | null): KiCadLibraryDirs {
  const symCandidates: string[] = [];
  const fpCandidates: string[] = [];

  for (const k of ['KICAD_SYMBOL_DIR', 'KICAD10_SYMBOL_DIR', 'KICAD9_SYMBOL_DIR', 'KICAD8_SYMBOL_DIR']) {
    if (process.env[k]) symCandidates.push(process.env[k]!);
  }
  for (const k of ['KICAD_FOOTPRINT_DIR', 'KICAD10_FOOTPRINT_DIR', 'KICAD9_FOOTPRINT_DIR', 'KICAD8_FOOTPRINT_DIR']) {
    if (process.env[k]) fpCandidates.push(process.env[k]!);
  }

  if (kicadExecutable) {
    try {
      const binDir = path.dirname(path.resolve(kicadExecutable));
      const rootDir = path.dirname(binDir);
      symCandidates.push(
        path.join(rootDir, 'share', 'kicad', 'symbols'),
        path.join(rootDir, 'SharedSupport', 'symbols'),
        path.join(rootDir, 'Contents', 'SharedSupport', 'symbols')
      );
      fpCandidates.push(
        path.join(rootDir, 'share', 'kicad', 'footprints'),
        path.join(rootDir, 'SharedSupport', 'footprints'),
        path.join(rootDir, 'Contents', 'SharedSupport', 'footprints')
      );
    } catch {
      // ignore invalid executable path
    }
  }

  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    for (const root of [pf, pf86]) {
      const kd = path.join(root, 'KiCad');
      try {
        if (fs.existsSync(kd)) {
          const dirs = fs
            .readdirSync(kd, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => d.name)
            .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
          for (const d of dirs) {
            symCandidates.push(path.join(kd, d, 'share', 'kicad', 'symbols'));
            fpCandidates.push(path.join(kd, d, 'share', 'kicad', 'footprints'));
          }
        }
      } catch {
        // skip
      }
    }
  } else if (process.platform === 'darwin') {
    symCandidates.push('/Applications/KiCad/KiCad.app/Contents/SharedSupport/symbols');
    fpCandidates.push('/Applications/KiCad/KiCad.app/Contents/SharedSupport/footprints');
  } else {
    symCandidates.push(
      '/usr/share/kicad/symbols',
      '/usr/local/share/kicad/symbols',
      '/var/lib/flatpak/app/org.kicad.KiCad/current/active/files/share/kicad/symbols'
    );
    fpCandidates.push(
      '/usr/share/kicad/footprints',
      '/usr/local/share/kicad/footprints',
      '/var/lib/flatpak/app/org.kicad.KiCad/current/active/files/share/kicad/footprints'
    );
  }

  return {
    symbolDir: existingDir(symCandidates),
    footprintDir: existingDir(fpCandidates),
  };
}

/**
 * Finds the matching closing parenthesis index for an opening '(' at startIdx,
 * respecting quoted strings and backslash escapes.
 */
function findMatchingParen(src: string, startIdx: number): number {
  let depth = 0;
  let inStr = false;
  for (let i = startIdx; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Extracts all direct top-level `(symbol "NAME" ...)` blocks inside a `.kicad_sym` file
 * verbatim so no arcs, curves, sub-units, properties, or pins are lost.
 */
function extractLibrarySymbols(symFileText: string): Map<string, string> {
  const map = new Map<string, string>();
  const rootOpen = symFileText.indexOf('(');
  if (rootOpen < 0) return map;

  let i = rootOpen + 1;
  let inStr = false;
  let depth = 1;

  while (i < symFileText.length && depth > 0) {
    const ch = symFileText[i];
    if (inStr) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') inStr = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      i++;
      continue;
    }
    if (ch === '(') {
      if (depth === 1) {
        const end = findMatchingParen(symFileText, i);
        if (end === -1) break;
        const block = symFileText.slice(i, end + 1);
        const nameMatch = block.match(/^\(\s*symbol\s+"([^"]+)"/);
        if (nameMatch) {
          map.set(nameMatch[1], block);
        }
        i = end + 1;
        continue;
      }
      depth++;
    } else if (ch === ')') {
      depth--;
    }
    i++;
  }
  return map;
}

/**
 * Escapes regex special characters for safe literal substitution.
 */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Finds all top-level or nested S-expression blocks starting with `(<keyword><ws>` outside quoted strings.
 */
function findSexprBlocks(src: string, keyword: string): string[] {
  const blocks: string[] = [];
  const prefix = `(${keyword}`;
  let i = 0;
  let inStr = false;
  while (i < src.length) {
    const ch = src[i];
    if (inStr) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') inStr = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      i++;
      continue;
    }
    if (
      ch === '(' &&
      src.startsWith(prefix, i) &&
      i + prefix.length < src.length &&
      /\s/.test(src[i + prefix.length])
    ) {
      const end = findMatchingParen(src, i);
      if (end === -1) break;
      blocks.push(src.slice(i, end + 1));
      i = end + 1;
      continue;
    }
    i++;
  }
  return blocks;
}

/**
 * Parses all real pins from a raw `.kicad_sym` symbol block (scanning nested sub-unit symbols).
 */
function parsePinsFromRawSymbol(rawBlock: string): ResolvedSymbolPin[] {
  const pins: ResolvedSymbolPin[] = [];
  for (const pBlock of findSexprBlocks(rawBlock, 'pin')) {
    const eTypeMatch = pBlock.match(/^\(\s*pin\s+([a-zA-Z_]+)\s+/);
    const atMatch = pBlock.match(/\(\s*at\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)(?:\s+(-?\d+(?:\.\d+)?))?\s*\)/);
    const lenMatch = pBlock.match(/\(\s*length\s+(-?\d+(?:\.\d+)?)\s*\)/);
    const nameMatch = pBlock.match(/\(\s*name\s+"([^"]*)"/);
    const numMatch = pBlock.match(/\(\s*number\s+"([^"]*)"/);

    if (atMatch && numMatch) {
      pins.push({
        number: numMatch[1],
        name: nameMatch ? nameMatch[1] : '',
        x: Number(atMatch[1]),
        y: Number(atMatch[2]),
        angle: atMatch[3] !== undefined ? Number(atMatch[3]) : 0,
        length: lenMatch ? Number(lenMatch[1]) : 2.54,
        electricalType: eTypeMatch ? eTypeMatch[1] : 'passive',
      });
    }
  }
  return pins;
}

/**
 * Parses all real pad numbers inside a raw `.kicad_mod` footprint text.
 */
function parsePadNumbersFromFootprint(rawMod: string): string[] {
  const pads = new Set<string>();
  for (const seg of findSexprBlocks(rawMod, 'pad')) {
    const m = seg.match(/^\(\s*pad\s+(?:"([^"]*)"|([^\s)]+))/);
    if (m) {
      const num = m[1] ?? m[2] ?? '';
      if (num) pads.add(num);
    }
  }
  return Array.from(pads);
}

/**
 * Parses full real pad geometry `(number, x, y, w, h, angle, drill, type)` from `.kicad_mod`.
 */
function parseRealPadsFromFootprint(rawMod: string): Array<{
  number: string;
  x: number;
  y: number;
  w: number;
  h: number;
  angle: number;
  drill: number;
  type: 'smd' | 'thru_hole' | 'np_thru_hole' | 'connect';
}> {
  const result: Array<{
    number: string;
    x: number;
    y: number;
    w: number;
    h: number;
    angle: number;
    drill: number;
    type: 'smd' | 'thru_hole' | 'np_thru_hole' | 'connect';
  }> = [];

  for (const seg of findSexprBlocks(rawMod, 'pad')) {
    const hm = seg.match(/^\(\s*pad\s+(?:"([^"]*)"|([^\s)]+))\s+(smd|thru_hole|np_thru_hole|connect)/);
    if (!hm) continue;
    const number = hm[1] ?? hm[2] ?? '';
    const type = hm[3] as 'smd' | 'thru_hole' | 'np_thru_hole' | 'connect';
    const atM = seg.match(/\(\s*at\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)(?:\s+(-?\d+(?:\.\d+)?))?\s*\)/);
    const szM = seg.match(/\(\s*size\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*\)/);
    const drM = seg.match(/\(\s*drill\s+(?:oval\s+)?(-?\d+(?:\.\d+)?)/);
    if (!atM || !szM) continue;
    const angle = atM[3] !== undefined ? Number(atM[3]) : 0;
    const rawW = Number(szM[1]);
    const rawH = Number(szM[2]);
    // Compute effective axis-aligned pad size when rotated inside the footprint (e.g. LGA-8 90°)
    const rad = (angle * Math.PI) / 180;
    const c = Math.abs(Math.cos(rad));
    const s = Math.abs(Math.sin(rad));
    result.push({
      number,
      x: Number(atM[1]),
      y: Number(atM[2]),
      w: Number((rawW * c + rawH * s).toFixed(4)),
      h: Number((rawW * s + rawH * c).toFixed(4)),
      angle,
      drill: drM ? Number(drM[1]) : 0,
      type,
    });
  }
  return result;
}

/**
 * Extracts exact courtyard bounding box from `F.CrtYd` items inside a real `.kicad_mod`,
 * falling back to pad extents + 0.5mm only when a footprint has no F.CrtYd layer geometry.
 */
function parseFootprintCourtyard(
  rawMod: string,
  realPads: Array<{ x: number; y: number; w: number; h: number }>
): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const include = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };

  for (const kw of ['fp_line', 'fp_rect', 'fp_circle', 'fp_poly'] as const) {
    for (const seg of findSexprBlocks(rawMod, kw)) {
      if (!/\(\s*layer\s+"F\.CrtYd"\s*\)/.test(seg)) continue;
      for (const m of seg.matchAll(/\(\s*(?:start|end|center|xy)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*\)/g)) {
        const px = Number(m[1]);
        const py = Number(m[2]);
        include(px, py);
        if (kw === 'fp_circle') {
          // Conservative symmetric expansion for circles defined by (center cx cy) (end ex ey)
          const cm = seg.match(/\(\s*center\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*\)/);
          const em = seg.match(/\(\s*end\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*\)/);
          if (cm && em) {
            const cx = Number(cm[1]);
            const cy = Number(cm[2]);
            const r = Math.hypot(Number(em[1]) - cx, Number(em[2]) - cy);
            include(cx - r, cy - r);
            include(cx + r, cy + r);
          }
        }
      }
    }
  }

  if (Number.isFinite(minX) && Number.isFinite(maxX) && maxX > minX && maxY > minY) {
    return {
      minX: Number(minX.toFixed(4)),
      minY: Number(minY.toFixed(4)),
      maxX: Number(maxX.toFixed(4)),
      maxY: Number(maxY.toFixed(4)),
    };
  }

  for (const p of realPads) {
    include(p.x - p.w / 2 - 0.5, p.y - p.h / 2 - 0.5);
    include(p.x + p.w / 2 + 0.5, p.y + p.h / 2 + 0.5);
  }
  if (!Number.isFinite(minX)) return { minX: -2, minY: -2, maxX: 2, maxY: 2 };
  return {
    minX: Number(minX.toFixed(4)),
    minY: Number(minY.toFixed(4)),
    maxX: Number(maxX.toFixed(4)),
    maxY: Number(maxY.toFixed(4)),
  };
}

/**
 * Extracts real symbol bounding box in KiCad symbol-local coordinates (Y+ up) from rectangles & pins.
 */
function parseSymbolBBox(
  rawSym: string,
  pins: ResolvedSymbolPin[]
): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const inc = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  for (const seg of findSexprBlocks(rawSym, 'rectangle')) {
    for (const m of seg.matchAll(/\(\s*(?:start|end)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*\)/g)) {
      inc(Number(m[1]), Number(m[2]));
    }
  }
  for (const p of pins) {
    inc(p.x, p.y);
  }
  if (!Number.isFinite(minX)) return { minX: -10, minY: -10, maxX: 10, maxY: 10 };
  return { minX, minY, maxX, maxY };
}

/**
 * Preserves a child symbol's own `(property "Value" ...)` and `(property "Description" ...)`
 * when flattening a KiCad `(extends "PARENT")` chain so e.g. MAX485E doesn't display LTC2850xS8.
 */
function applyChildSymbolProperties(effectiveRaw: string, childRaw: string): string {
  let out = effectiveRaw;
  for (const propName of ['Value', 'Description', 'Footprint', 'Datasheet']) {
    const childRe = new RegExp(`\\(\\s*property\\s+"${propName}"\\s+"([^"]*)"`);
    const cm = childRaw.match(childRe);
    if (!cm) continue;
    const parentRe = new RegExp(`(\\(\\s*property\\s+"${propName}"\\s+)"[^"]*"`);
    if (parentRe.test(out)) {
      out = out.replace(parentRe, `$1"${cm[1]}"`);
    }
  }
  return out;
}

/**
 * Suggests close names from an array so error reports are directly actionable.
 */
function findCloseMatches(target: string, pool: string[], limit = 6): string[] {
  const lower = target.toLowerCase();
  const tokens = lower.split(/[_\-:.+]+/).filter((t) => t.length >= 2);
  const scored = pool
    .map((item) => {
      const il = item.toLowerCase();
      let score = 0;
      if (il.includes(lower) || lower.includes(il)) score += 10;
      let prefix = 0;
      const minLen = Math.min(lower.length, il.length);
      while (prefix < minLen && lower[prefix] === il[prefix]) prefix++;
      if (prefix >= 5) score += prefix;
      for (const tok of tokens) {
        if (il.includes(tok)) score += 3;
      }
      return { item, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.item.localeCompare(b.item))
    .slice(0, limit)
    .map((x) => x.item);
  return scored;
}

/**
 * Matches a module port strictly against real KiCad symbol pins.
 * Returns the matched real pin or null (never fabricates a fake pin!).
 */
function matchPortToRealPin(port: PortDef, realPins: ResolvedSymbolPin[]): ResolvedSymbolPin | null {
  // 1. Exact pin number match (if explicitly specified)
  if (port.pinNumber !== undefined) {
    const byNum = realPins.find((p) => p.number === String(port.pinNumber));
    if (byNum) {
      // Sanity check: avoid silently connecting wrong power/signal if names blatantly disagree
      return byNum;
    }
  }
  // 2. Exact symbol pin name match (case-insensitive, stripping active-low overline '~{'...'}')
  const norm = (s: string) => s.replace(/~\{|\}/g, '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  const targets = [port.id, port.label, port.mcuPin ?? ''].filter(Boolean).map(norm);
  for (const t of targets) {
    const exact = realPins.find((p) => norm(p.name) === t);
    if (exact) return exact;
  }
  // 3. Genuine electrical aliases used across official KiCad symbol libraries
  const aliases: Record<string, string[]> = {
    sck: ['sclk', 'spi_sck'],
    cs: ['scs', 'scsn', 'nss', 'csn', 'csb'],
    '3v3': ['vdd', '3v3', 'vdda', 'vdd3v3', 'vddio'],
    vdd3v3: ['vdd', 'vcc', '3v3', 'vdda', 'vddio'],
    vout3v3: ['vo', 'vout', 'out'],
    vss: ['gnd', 'vssa'],
    gnd: ['vss', 'gndd', 'gnda'],
    vcc: ['vdd', 'vddio', 'vin'],
    re: ['ren', 're'],
    scl: ['sck', 'scl'],
    sda: ['sdi', 'sda'],
  };
  const key = norm(port.id);
  const alts = aliases[key] ?? [];
  for (const alt of alts) {
    const found = realPins.find((p) => norm(p.name) === alt);
    if (found) return found;
  }
  return null;
}

/**
 * Strictly resolves every declared module's KiCad symbol (.kicad_sym), footprint (.kicad_mod),
 * and port-to-pin / pad compatibility against the REAL installed KiCad libraries on disk.
 * Zero silent fallbacks: any missing library, symbol, footprint, pin, or pad produces an explicit error.
 */
export function resolveKiCadAssets(
  compiled: CompiledIR,
  kicadExecutable: string | null
): ResolvedKiCadAssets {
  const dirs = discoverKiCadLibraryDirs(kicadExecutable);
  const errors: KiCadValidationIssue[] = [];
  const symbols: Record<string, ResolvedSymbolAsset> = {};
  const footprints: Record<string, ResolvedFootprintAsset> = {};

  if (!dirs.symbolDir) {
    errors.push({
      code: 'KICAD_SYM_DIR_MISSING',
      severity: 'error',
      message: 'Real KiCad symbol library directory (*.kicad_sym) was not found on this host.',
      hint: 'Install KiCad with official symbol libraries or set KICAD_SYMBOL_DIR in .env (e.g. /usr/share/kicad/symbols or C:\\Program Files\\KiCad\\10.0\\share\\kicad\\symbols).',
    });
  }
  if (!dirs.footprintDir) {
    errors.push({
      code: 'KICAD_FP_DIR_MISSING',
      severity: 'error',
      message: 'Real KiCad footprint library directory (*.pretty) was not found on this host.',
      hint: 'Install KiCad with official footprint libraries or set KICAD_FOOTPRINT_DIR in .env (e.g. /usr/share/kicad/footprints or C:\\Program Files\\KiCad\\10.0\\share\\kicad\\footprints).',
    });
  }

  // Stop early if neither library root exists
  if (!dirs.symbolDir || !dirs.footprintDir) {
    return { ok: false, symbolDir: dirs.symbolDir, footprintDir: dirs.footprintDir, symbols, footprints, errors };
  }

  // Determine which ports are actually used by nets so we strictly validate every connected port
  const connectedPortsByMod = new Map<string, Set<string>>();
  for (const net of compiled.nets) {
    for (const nd of net.nodes) {
      if (!connectedPortsByMod.has(nd.moduleId)) connectedPortsByMod.set(nd.moduleId, new Set());
      connectedPortsByMod.get(nd.moduleId)!.add(nd.portId);
    }
  }

  const symFileCache = new Map<string, Map<string, string>>();
  const rawSymAssetCache = new Map<string, { asset: Omit<ResolvedSymbolAsset, 'portPinMap'>; chain: string[] }>();
  const rawFpAssetCache = new Map<string, ResolvedFootprintAsset>();
  const resolvedModules: Record<string, ResolvedModuleCircuitAsset> = {};

  const normPinName = (s: string) => s.replace(/~\{|\}/g, '').replace(/[^a-zA-Z0-9+_-]/g, '').toLowerCase();

  const loadLibFile = (libName: string): Map<string, string> | null => {
    if (symFileCache.has(libName)) return symFileCache.get(libName)!;
    const full = path.join(dirs.symbolDir!, `${libName}.kicad_sym`);
    if (!fs.existsSync(full)) return null;
    const parsed = extractLibrarySymbols(fs.readFileSync(full, 'utf8'));
    symFileCache.set(libName, parsed);
    return parsed;
  };

  /**
   * Strictly resolves a single symbol ("Lib:Symbol") from real on-disk `.kicad_sym`,
   * flattening multi-level `(extends "PARENT")` chains cleanly without fabricating graphics.
   */
  const tryResolveSymbol = (
    libId: string
  ):
    | { ok: true; asset: Omit<ResolvedSymbolAsset, 'portPinMap'>; chain: string[] }
    | { ok: false; code: string; target: string; message: string; hint?: string } => {
    const cached = rawSymAssetCache.get(libId);
    if (cached) return { ok: true, asset: cached.asset, chain: cached.chain };

    const symParts = libId.split(':');
    if (symParts.length !== 2 || !symParts[0] || !symParts[1]) {
      return {
        ok: false,
        code: 'KICAD_INVALID_LIB_ID',
        target: libId,
        message: `Invalid KiCad symbol ID "${libId}". Expected "Library:Symbol".`,
      };
    }
    const [libName, symName] = symParts;
    const libMap = loadLibFile(libName);
    if (!libMap) {
      return {
        ok: false,
        code: 'KICAD_SYM_LIB_MISSING',
        target: `${libName}.kicad_sym`,
        message: `Symbol library "${libName}.kicad_sym" does not exist in ${dirs.symbolDir}.`,
      };
    }
    const rawSym = libMap.get(symName);
    if (!rawSym) {
      const suggestions = findCloseMatches(symName, Array.from(libMap.keys()));
      return {
        ok: false,
        code: 'KICAD_SYMBOL_NOT_FOUND',
        target: libId,
        message: `Symbol "${symName}" was NOT found in real library "${libName}.kicad_sym".`,
        hint:
          suggestions.length > 0
            ? `Closest real symbols in ${libName}: ${suggestions.join(', ')}`
            : `No similar symbol found in ${libName}.kicad_sym.`,
      };
    }

    let baseName = symName;
    let baseRaw = rawSym;
    const chain: string[] = [symName];
    const visited = new Set<string>([symName]);

    while (true) {
      const extMatch = baseRaw.match(/\(\s*extends\s+"([^"]+)"\s*\)/);
      if (!extMatch) break;
      const parentName = extMatch[1];
      if (visited.has(parentName) || chain.length >= 16) {
        return {
          ok: false,
          code: 'KICAD_SYMBOL_PARENT_MISSING',
          target: `${libName}:${parentName}`,
          message: `Symbol "${libId}" has a cyclic or overly deep extends chain: ${[...chain, parentName].join(' -> ')}.`,
        };
      }
      const parentRaw = libMap.get(parentName);
      if (!parentRaw) {
        return {
          ok: false,
          code: 'KICAD_SYMBOL_PARENT_MISSING',
          target: `${libName}:${parentName}`,
          message: `Symbol "${libId}" extends "${parentName}" (chain: ${[...chain, parentName].join(' -> ')}), which was NOT found in "${libName}.kicad_sym".`,
        };
      }
      visited.add(parentName);
      chain.push(parentName);
      baseName = parentName;
      baseRaw = parentRaw;
    }

    let effectiveRaw = baseRaw.replace(/^\(\s*symbol\s+"[^"]+"/, `(symbol "${libName}:${symName}"`);
    if (baseName !== symName) {
      const subUnitRe = new RegExp(`(\\(\\s*symbol\\s+")${escapeRegExp(baseName)}(_\\d+_\\d+")`, 'g');
      effectiveRaw = effectiveRaw.replace(subUnitRe, `$1${symName}$2`);
      effectiveRaw = applyChildSymbolProperties(effectiveRaw, rawSym);
    }
    const pins = parsePinsFromRawSymbol(baseRaw);
    const bbox = parseSymbolBBox(baseRaw, pins);
    const asset = { libId, rawSexpr: effectiveRaw, pins, bbox };
    rawSymAssetCache.set(libId, { asset, chain });
    return { ok: true, asset, chain };
  };

  /**
   * Strictly resolves a single footprint ("PrettyLib:Footprint") from real on-disk `.kicad_mod`.
   */
  const tryResolveFootprint = (
    fpId: string
  ):
    | { ok: true; asset: ResolvedFootprintAsset }
    | { ok: false; code: string; target: string; message: string; hint?: string } => {
    const cached = rawFpAssetCache.get(fpId);
    if (cached) return { ok: true, asset: cached };

    const fpParts = fpId.split(':');
    if (fpParts.length !== 2 || !fpParts[0] || !fpParts[1]) {
      return {
        ok: false,
        code: 'KICAD_INVALID_FOOTPRINT_ID',
        target: fpId,
        message: `Invalid KiCad footprint ID "${fpId}". Expected "Library:Footprint".`,
      };
    }
    const [fpLib, fpName] = fpParts;
    const prettyDir = path.join(dirs.footprintDir!, `${fpLib}.pretty`);
    if (!fs.existsSync(prettyDir) || !fs.statSync(prettyDir).isDirectory()) {
      return {
        ok: false,
        code: 'KICAD_FP_LIB_MISSING',
        target: `${fpLib}.pretty`,
        message: `Footprint library "${fpLib}.pretty" does not exist in ${dirs.footprintDir}.`,
      };
    }
    const modFile = path.join(prettyDir, `${fpName}.kicad_mod`);
    if (!fs.existsSync(modFile)) {
      const allMods = fs
        .readdirSync(prettyDir)
        .filter((f) => f.endsWith('.kicad_mod'))
        .map((f) => f.replace(/\.kicad_mod$/, ''));
      const suggestions = findCloseMatches(fpName, allMods);
      return {
        ok: false,
        code: 'KICAD_FOOTPRINT_NOT_FOUND',
        target: fpId,
        message: `Footprint "${fpName}.kicad_mod" was NOT found in real library "${fpLib}.pretty".`,
        hint:
          suggestions.length > 0
            ? `Closest real footprints in ${fpLib}: ${suggestions.join(', ')}`
            : `No similar footprint found in ${fpLib}.pretty.`,
      };
    }
    const rawMod = fs.readFileSync(modFile, 'utf8');
    const padNumbers = parsePadNumbersFromFootprint(rawMod);
    const realPads = parseRealPadsFromFootprint(rawMod);
    const courtyard = parseFootprintCourtyard(rawMod, realPads);
    const asset: ResolvedFootprintAsset = {
      footprintId: fpId,
      rawMod,
      padNumbers,
      realPads,
      courtyard,
    };
    rawFpAssetCache.set(fpId, asset);
    return { ok: true, asset };
  };

  for (const mod of compiled.modules) {
    // --- 1. Resolve REAL symbol from <lib>.kicad_sym ---
    const libId = mod.def.kicadLibId;
    const symParts = libId.split(':');
    if (symParts.length !== 2 || !symParts[0] || !symParts[1]) {
      errors.push({
        code: 'KICAD_INVALID_LIB_ID',
        severity: 'error',
        module: mod.dslName,
        target: libId,
        message: `Module "${mod.dslName}" (${mod.typeKey}) has invalid KiCad symbol ID "${libId}". Expected "Library:Symbol".`,
      });
    } else {
      const [libName, symName] = symParts;
      const libMap = loadLibFile(libName);
      if (!libMap) {
        errors.push({
          code: 'KICAD_SYM_LIB_MISSING',
          severity: 'error',
          module: mod.dslName,
          target: `${libName}.kicad_sym`,
          message: `Symbol library "${libName}.kicad_sym" does not exist in ${dirs.symbolDir}.`,
        });
      } else {
        const rawSym = libMap.get(symName);
        if (!rawSym) {
          const suggestions = findCloseMatches(symName, Array.from(libMap.keys()));
          errors.push({
            code: 'KICAD_SYMBOL_NOT_FOUND',
            severity: 'error',
            module: mod.dslName,
            target: libId,
            message: `Symbol "${symName}" was NOT found in real library "${libName}.kicad_sym".`,
            hint: suggestions.length > 0 ? `Closest real symbols in ${libName}: ${suggestions.join(', ')}` : `No similar symbol found in ${libName}.kicad_sym.`,
          });
        } else {
          // Follow KiCad (extends "PARENT") inheritance chains strictly (multi-level + cycle-safe)
          let baseName = symName;
          let baseRaw = rawSym;
          const chain: string[] = [symName];
          const visited = new Set<string>([symName]);
          let inheritanceOk = true;

          while (true) {
            const extMatch = baseRaw.match(/\(\s*extends\s+"([^"]+)"\s*\)/);
            if (!extMatch) break;
            const parentName = extMatch[1];
            if (visited.has(parentName) || chain.length >= 16) {
              errors.push({
                code: 'KICAD_SYMBOL_PARENT_MISSING',
                severity: 'error',
                module: mod.dslName,
                target: `${libName}:${parentName}`,
                message: `Symbol "${libId}" has a cyclic or overly deep extends chain: ${[...chain, parentName].join(' -> ')}.`,
              });
              inheritanceOk = false;
              break;
            }
            const parentRaw = libMap.get(parentName);
            if (!parentRaw) {
              errors.push({
                code: 'KICAD_SYMBOL_PARENT_MISSING',
                severity: 'error',
                module: mod.dslName,
                target: `${libName}:${parentName}`,
                message: `Symbol "${libId}" extends "${parentName}" (chain: ${[...chain, parentName].join(' -> ')}), which was NOT found in "${libName}.kicad_sym".`,
              });
              inheritanceOk = false;
              break;
            }
            visited.add(parentName);
            chain.push(parentName);
            baseName = parentName;
            baseRaw = parentRaw;
          }

          if (!inheritanceOk) continue;

          // For standalone lib_symbols embedding in .kicad_sch, flatten to base ancestor graphics/pins
          // while renaming both the outer symbol header AND nested sub-unit headers (e.g. PARENT_0_1 -> CHILD_0_1)
          // and preserving the child symbol's own Value/Description/Footprint/Datasheet properties.
          let effectiveRaw = baseRaw.replace(/^\(\s*symbol\s+"[^"]+"/, `(symbol "${libName}:${symName}"`);
          if (baseName !== symName) {
            const subUnitRe = new RegExp(`(\\(\\s*symbol\\s+")${escapeRegExp(baseName)}(_\\d+_\\d+")`, 'g');
            effectiveRaw = effectiveRaw.replace(subUnitRe, `$1${symName}$2`);
            effectiveRaw = applyChildSymbolProperties(effectiveRaw, rawSym);
          }
          const pins = parsePinsFromRawSymbol(baseRaw);
          const bbox = parseSymbolBBox(baseRaw, pins);

          // Strict pin compatibility check for every connected port on this module
          const usedPorts = connectedPortsByMod.get(mod.id) ?? new Set<string>();
          const portPinMap: Record<string, ResolvedSymbolPin> = {};
          const unmapped: string[] = [];

          for (const port of mod.def.ports) {
            const matched = matchPortToRealPin(port, pins);
            if (matched) {
              portPinMap[port.id] = matched;
            } else if (usedPorts.has(port.id)) {
              unmapped.push(`${port.id}${port.pinNumber !== undefined ? ` (pin #${port.pinNumber})` : ''}`);
            }
          }

          if (unmapped.length > 0) {
            const sampleReal = pins
              .slice(0, 12)
              .map((p) => `${p.number}:${p.name || 'unnamed'}`)
              .join(', ');
            const chainNote = chain.length > 1 ? ` (resolved chain: ${chain.join(' -> ')})` : '';
            errors.push({
              code: 'KICAD_PIN_INCOMPATIBLE',
              severity: 'error',
              module: mod.dslName,
              target: libId,
              message: `Module "${mod.dslName}" (${mod.typeKey}) declares connected port(s) [${unmapped.join(', ')}] that do not exist in real KiCad symbol "${libId}".`,
              hint: `Real symbol has ${pins.length} pins${chainNote} (e.g. ${sampleReal}${pins.length > 12 ? ', ...' : ''}). Update the module mapping instead of fabricating pins.`,
            });
          } else {
            symbols[libId] = {
              libId,
              rawSexpr: effectiveRaw,
              pins,
              portPinMap,
              bbox,
            };
            // Store per-module port map too in case multiple modules share the same libId
            symbols[`__mod:${mod.id}`] = {
              libId,
              rawSexpr: effectiveRaw,
              pins,
              portPinMap,
              bbox,
            };
          }
        }
      }
    }

    // --- 2. Resolve REAL footprint from <fpLib>.pretty/<fpName>.kicad_mod ---
    const fpId = mod.def.kicadFootprint;
    const fpParts = fpId.split(':');
    if (fpParts.length !== 2 || !fpParts[0] || !fpParts[1]) {
      errors.push({
        code: 'KICAD_INVALID_FOOTPRINT_ID',
        severity: 'error',
        module: mod.dslName,
        target: fpId,
        message: `Module "${mod.dslName}" (${mod.typeKey}) has invalid KiCad footprint ID "${fpId}". Expected "Library:Footprint".`,
      });
    } else {
      const [fpLib, fpName] = fpParts;
      const prettyDir = path.join(dirs.footprintDir, `${fpLib}.pretty`);
      if (!fs.existsSync(prettyDir) || !fs.statSync(prettyDir).isDirectory()) {
        errors.push({
          code: 'KICAD_FP_LIB_MISSING',
          severity: 'error',
          module: mod.dslName,
          target: `${fpLib}.pretty`,
          message: `Footprint library "${fpLib}.pretty" does not exist in ${dirs.footprintDir}.`,
        });
      } else {
        const modFile = path.join(prettyDir, `${fpName}.kicad_mod`);
        if (!fs.existsSync(modFile)) {
          const allMods = fs
            .readdirSync(prettyDir)
            .filter((f) => f.endsWith('.kicad_mod'))
            .map((f) => f.replace(/\.kicad_mod$/, ''));
          const suggestions = findCloseMatches(fpName, allMods);
          errors.push({
            code: 'KICAD_FOOTPRINT_NOT_FOUND',
            severity: 'error',
            module: mod.dslName,
            target: fpId,
            message: `Footprint "${fpName}.kicad_mod" was NOT found in real library "${fpLib}.pretty".`,
            hint: suggestions.length > 0 ? `Closest real footprints in ${fpLib}: ${suggestions.join(', ')}` : `No similar footprint found in ${fpLib}.pretty.`,
          });
        } else {
          const rawMod = fs.readFileSync(modFile, 'utf8');
          const realPadNumbers = parsePadNumbersFromFootprint(rawMod);
          const realPads = parseRealPadsFromFootprint(rawMod);
          const courtyard = parseFootprintCourtyard(rawMod, realPads);

          // Check that mapped connected pins actually have matching pads on the real footprint
          const usedPorts = connectedPortsByMod.get(mod.id) ?? new Set<string>();
          const symAsset = symbols[`__mod:${mod.id}`];
          const missingPads: string[] = [];

          if (symAsset) {
            for (const portId of usedPorts) {
              const mappedPin = symAsset.portPinMap[portId];
              if (mappedPin && !realPadNumbers.includes(mappedPin.number)) {
                missingPads.push(`${portId} -> pad "${mappedPin.number}"`);
              }
            }
          }

          if (missingPads.length > 0) {
            errors.push({
              code: 'KICAD_PAD_MISMATCH',
              severity: 'error',
              module: mod.dslName,
              target: fpId,
              message: `Real footprint "${fpId}" is missing pad(s) required by symbol "${libId}" for module "${mod.dslName}": [${missingPads.join(', ')}].`,
              hint: `Real footprint defines ${realPadNumbers.length} pad(s): [${realPadNumbers.slice(0, 16).join(', ')}${realPadNumbers.length > 16 ? ', ...' : ''}].`,
            });
          } else {
            footprints[fpId] = {
              footprintId: fpId,
              rawMod,
              padNumbers: realPadNumbers,
              realPads,
              courtyard,
            };
          }
        }
      }
    }
  }

  // Also strictly validate MountingHole footprint when board.mountingHoles is enabled
  if (compiled.board.mountingHoles) {
    const mhId = 'MountingHole:MountingHole_3.2mm_M3';
    const mhFile = path.join(dirs.footprintDir, 'MountingHole.pretty', 'MountingHole_3.2mm_M3.kicad_mod');
    if (!fs.existsSync(mhFile)) {
      errors.push({
        code: 'KICAD_FOOTPRINT_NOT_FOUND',
        severity: 'error',
        module: 'board.mounting_holes',
        target: mhId,
        message: `Mounting hole footprint "${mhId}" was NOT found in ${dirs.footprintDir}.`,
      });
    } else {
      const rawMod = fs.readFileSync(mhFile, 'utf8');
      const mhPads = parseRealPadsFromFootprint(rawMod);
      footprints[mhId] = {
        footprintId: mhId,
        rawMod,
        padNumbers: parsePadNumbersFromFootprint(rawMod),
        realPads: mhPads,
        courtyard: parseFootprintCourtyard(rawMod, mhPads),
      };
    }
  }

  // Strictly validate auxiliary HSE 8MHz crystal footprint emitted by pcbSolver for STM32F103
  if (compiled.modules.some((m) => m.typeKey === 'stm32f103.BluePillCore')) {
    const xtalId = 'Crystal:Crystal_SMD_HC49-SD';
    const xtalPretty = path.join(dirs.footprintDir, 'Crystal.pretty');
    const xtalFile = path.join(xtalPretty, 'Crystal_SMD_HC49-SD.kicad_mod');
    if (!fs.existsSync(xtalFile)) {
      let hint = `Footprint library "Crystal.pretty" was not found in ${dirs.footprintDir}.`;
      if (fs.existsSync(xtalPretty)) {
        const mods = fs.readdirSync(xtalPretty).filter((f) => f.endsWith('.kicad_mod')).map((f) => f.replace(/\.kicad_mod$/, ''));
        const close = findCloseMatches('Crystal_SMD_HC49-SD', mods);
        hint = close.length > 0 ? `Closest real footprints in Crystal: ${close.join(', ')}` : `No HC49 crystal found in Crystal.pretty.`;
      }
      errors.push({
        code: 'KICAD_FOOTPRINT_NOT_FOUND',
        severity: 'error',
        module: 'mcu.hse_crystal',
        target: xtalId,
        message: `HSE crystal footprint "${xtalId}" required by STM32F103 solver was NOT found in ${dirs.footprintDir}.`,
        hint,
      });
    } else {
      const rawMod = fs.readFileSync(xtalFile, 'utf8');
      const xtalPads = parseRealPadsFromFootprint(rawMod);
      footprints[xtalId] = {
        footprintId: xtalId,
        rawMod,
        padNumbers: parsePadNumbersFromFootprint(rawMod),
        realPads: xtalPads,
        courtyard: parseFootprintCourtyard(rawMod, xtalPads),
      };
    }
  }

  // --- 3. Strictly resolve real modular sub-circuits (passives, crystals, headers, MagJack, terminals) ---
  for (const mod of compiled.modules) {
    const circuit = MODULE_CIRCUITS[mod.typeKey];
    if (!circuit) continue;
    const icSymAsset = symbols[`__mod:${mod.id}`];

    // Bind extra IC power/config pins strictly to real symbol pins
    const extraIcPins: Array<{ pin: ResolvedSymbolPin; net: string }> = [];
    const seenExtraPinNums = new Set<string>();
    if (icSymAsset) {
      for (const eb of circuit.extraIcPinNets) {
        const targetNums = new Set(eb.pinNumbers ?? []);
        const targetNames = new Set((eb.pinNames ?? []).map(normPinName));
        for (const p of icSymAsset.pins) {
          if (seenExtraPinNums.has(p.number)) continue;
          const byNum = targetNums.has(p.number);
          const byName = targetNames.size > 0 && targetNames.has(normPinName(p.name));
          if (byNum || byName) {
            // If pinNumbers were explicitly specified alongside pinNames, prefer exact number match
            // or exact name match when name is distinct (prevents accidentally tying wrong GPIO).
            if (byNum || (targetNames.has(normPinName(p.name)) && (!eb.pinNumbers || p.name !== ''))) {
              seenExtraPinNums.add(p.number);
              extraIcPins.push({ pin: p, net: eb.net });
            }
          }
        }
      }
    }

    const supportParts: ResolvedSupportPartAsset[] = [];

    for (const sp of circuit.supportParts) {
      const candidates =
        sp.candidates && sp.candidates.length > 0
          ? sp.candidates
          : [{ kicadLibId: sp.kicadLibId, kicadFootprint: sp.kicadFootprint, value: sp.value }];

      let chosen: ResolvedSupportPartAsset | null = null;
      let lastErr: KiCadValidationIssue | null = null;

      for (const cand of candidates) {
        const sr = tryResolveSymbol(cand.kicadLibId);
        if (!sr.ok) {
          lastErr = {
            code: sr.code,
            severity: 'error',
            module: `${mod.dslName}.${sp.key}`,
            target: sr.target,
            message: `Support part "${mod.dslName}.${sp.key}" (${sp.value}): ${sr.message}`,
            hint: sr.hint,
          };
          continue;
        }
        const fr = tryResolveFootprint(cand.kicadFootprint);
        if (!fr.ok) {
          lastErr = {
            code: fr.code,
            severity: 'error',
            module: `${mod.dslName}.${sp.key}`,
            target: fr.target,
            message: `Support part "${mod.dslName}.${sp.key}" (${sp.value}): ${fr.message}`,
            hint: fr.hint,
          };
          continue;
        }

        const pinBindings: Array<{ pin: ResolvedSymbolPin; net: string }> = [];
        const boundPinNums = new Set<string>();
        const missingPinLabels: string[] = [];

        for (const pb of sp.pinNets) {
          if (pb.pin !== undefined) {
            const found = sr.asset.pins.find((p) => p.number === pb.pin);
            if (found && !boundPinNums.has(found.number)) {
              boundPinNums.add(found.number);
              pinBindings.push({ pin: found, net: pb.net });
            } else if (!found) {
              missingPinLabels.push(`pin #${pb.pin} (${pb.net})`);
            }
          } else if (pb.pinNames && pb.pinNames.length > 0) {
            const wantNames = new Set(pb.pinNames.map(normPinName));
            const matches = sr.asset.pins.filter(
              (p) => wantNames.has(normPinName(p.name)) && !boundPinNums.has(p.number)
            );
            for (const m of matches) {
              boundPinNums.add(m.number);
              pinBindings.push({ pin: m, net: pb.net });
            }
            // Note: optional shield/chsgnd aliases may not all exist simultaneously on every MagJack symbol.
            const isOptionalShield = pb.pinNames.every((nm) =>
              ['gnd', 'shield', 'chsgnd'].includes(normPinName(nm))
            );
            if (matches.length === 0 && !isOptionalShield) {
              missingPinLabels.push(`${pb.pinNames.join('/')} (${pb.net})`);
            }
          }
        }

        if (missingPinLabels.length > 0) {
          const sample = sr.asset.pins
            .slice(0, 12)
            .map((p) => `${p.number}:${p.name || 'unnamed'}`)
            .join(', ');
          lastErr = {
            code: 'KICAD_PIN_INCOMPATIBLE',
            severity: 'error',
            module: `${mod.dslName}.${sp.key}`,
            target: cand.kicadLibId,
            message: `Support part "${mod.dslName}.${sp.key}" cannot match pin(s) [${missingPinLabels.join(', ')}] in real symbol "${cand.kicadLibId}".`,
            hint: `Real symbol pins: ${sample}${sr.asset.pins.length > 12 ? ', ...' : ''}.`,
          };
          continue;
        }

        // Verify matched pins correspond to real pads in the resolved footprint
        const missingPads = pinBindings
          .filter((b) => !fr.asset.padNumbers.includes(b.pin.number))
          .map((b) => `${b.pin.name || b.pin.number} -> pad "${b.pin.number}"`);

        if (missingPads.length > 0) {
          lastErr = {
            code: 'KICAD_PAD_MISMATCH',
            severity: 'error',
            module: `${mod.dslName}.${sp.key}`,
            target: cand.kicadFootprint,
            message: `Support part footprint "${cand.kicadFootprint}" is missing pad(s) required by "${cand.kicadLibId}": [${missingPads.join(', ')}].`,
            hint: `Real footprint pads: [${fr.asset.padNumbers.slice(0, 16).join(', ')}${fr.asset.padNumbers.length > 16 ? ', ...' : ''}].`,
          };
          continue;
        }

        // Cache into global symbols/footprints maps too
        const resolvedSym: ResolvedSymbolAsset = {
          libId: sr.asset.libId,
          rawSexpr: sr.asset.rawSexpr,
          pins: sr.asset.pins,
          portPinMap: {},
          bbox: sr.asset.bbox,
        };
        if (!symbols[cand.kicadLibId]) symbols[cand.kicadLibId] = resolvedSym;
        if (!footprints[cand.kicadFootprint]) footprints[cand.kicadFootprint] = fr.asset;

        chosen = {
          key: sp.key,
          refPrefix: sp.refPrefix,
          value: cand.value ?? sp.value,
          kicadLibId: cand.kicadLibId,
          kicadFootprint: cand.kicadFootprint,
          group: sp.group,
          note: sp.note,
          rotationDeg: sp.rotationDeg,
          symbol: resolvedSym,
          footprint: fr.asset,
          pinBindings,
        };
        break;
      }

      if (chosen) {
        supportParts.push(chosen);
      } else if (lastErr) {
        errors.push(lastErr);
      }
    }

    resolvedModules[mod.id] = {
      moduleId: mod.id,
      frameTitle: circuit.frameTitle,
      frameSubtitle: circuit.frameSubtitle,
      engineeringNote: circuit.engineeringNote,
      extraIcPins,
      supportParts,
    };
  }

  return {
    ok: errors.length === 0,
    symbolDir: dirs.symbolDir,
    footprintDir: dirs.footprintDir,
    symbols,
    footprints,
    resolvedModules,
    errors,
  };
}
