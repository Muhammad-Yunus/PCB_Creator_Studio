/**
 * Server-side Gemini AI Hardware Agent powered by @google/genai Interactions API.
 *
 * Strictly follows platform SDK rules:
 *   - Uses `ai.interactions.create` with free-tier `gemini-helium`
 *   - Sets `User-Agent: 'aistudio-build'` header and `store: false`
 *   - Server-side `process.env.GEMINI_API_KEY` only (zero client exposure, zero API-key UI)
 *   - Honest error propagation (never returns fabricated AI responses)
 *   - Transient retry with exponential backoff + strict input/action validation
 */

import { GoogleGenAI } from '@google/genai';
import {
  isAllowedAtoRelativePath,
  toAtoClassName,
  toAtoIdentifier,
  validateAtoSyntaxBasic,
} from '../shared/atopileEmitter.ts';
import type {
  AgentActionInput,
  AgentActionType,
  AtopileBuildStatus,
  AtopileFileEntry,
  CompiledIR,
  ConstraintSolverReport,
  DatasheetExtractionResult,
  DatasheetPinEntry,
  DatasheetSupportPart,
  KiCadBuildStatus,
  PcbLayout,
} from '../shared/types.ts';

export const AI_AGENT_MODEL = 'gemini-helium';
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_RETRIES = 2;
const MAX_HISTORY_ITEMS = 10;
const MAX_MESSAGE_CHARS = 4_000;
const MAX_FILE_CONTEXT_CHARS = 16_000;

export class AiAgentError extends Error {
  statusCode: number;
  code: string;
  constructor(message: string, statusCode = 500, code = 'AI_AGENT_ERROR') {
    super(message);
    this.name = 'AiAgentError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface AgentHistoryItem {
  role: 'user' | 'assistant';
  text: string;
}

export interface AgentRequestContext {
  slug: string;
  message: string;
  history: AgentHistoryItem[];
  dslCode: string;
  compiled: CompiledIR;
  pcbLayout: PcbLayout;
  atopileFiles: AtopileFileEntry[];
  atopileStatus: AtopileBuildStatus;
  kicadStatus: KiCadBuildStatus;
  constraintReport?: ConstraintSolverReport;
}

export interface ParsedAgentOutput {
  reply: string;
  summary: string;
  actions: AgentActionInput[];
  model: string;
}

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    reply: {
      type: 'string',
      description:
        'Clear, honest hardware engineering answer in the same language as the user (default Indonesian if user writes Indonesian).',
    },
    summary: {
      type: 'string',
      description: 'Short 1-line summary of the recommendation or actions.',
    },
    actions: {
      type: 'array',
      description:
        'Concrete structured workspace actions. Return an empty array [] if the user only asked a question.',
      items: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['update_ato_file', 'update_dsl', 'run_build', 'run_ato_build'],
          },
          path: {
            type: 'string',
            description:
              'For update_ato_file only: ato.yaml, main.ato, or modules/<name>.ato',
          },
          content: {
            type: 'string',
            description:
              'Complete replacement file content for update_ato_file or update_dsl.',
          },
          reason: {
            type: 'string',
            description: 'Short explanation of why this action is proposed.',
          },
        },
        required: ['type', 'reason'],
      },
    },
  },
  required: ['reply', 'summary', 'actions'],
};

const SYSTEM_INSTRUCTION = `You are a senior embedded hardware & PCB engineer integrated inside PCB Creator Studio, working natively on top of modular atopile (^0.16.0) projects and KiCad.

Your responsibilities:
- Think like a practical hardware engineer: decoupling caps, crystal load capacitors, pull-ups, termination resistors, ESD/TVS protection, connector edge orientation, voltage level compatibility (e.g. 5V MAX485 vs 3.3V MAX3485), copper clearance, creepage/isolation gaps, and clean GND return paths.
- Match the user's language (if the user writes Indonesian, reply in concise natural Indonesian).
- Never invent fake tool results or pretend an external CLI succeeded. Be completely honest about what is in the project context.
- When proposing edits to atopile files:
  - Only target "ato.yaml", "main.ato", or "modules/<safe_name>.ato".
  - Emit valid atopile ^0.16.0 syntax:
    - ALWAYS use \`import ClassName from "modules/file.ato"\` (NEVER Python \`from "..." import ...\`).
    - Use \`name = new ModuleClass\` (NEVER \`new name = new ModuleClass\`).
    - Use typed assertions: \`resistance: ohm\` + \`assert resistance within 10kohm +/- 5%\`, \`capacitance: F\` + \`assert capacitance within 100nF +/- 10%\`, \`assert power_3v3.voltage within 3.3V +/- 5%\`.
    - Connect with \`~\` and bind exact numeric pins with \`pin 1 ~ signal\`.
  - Always provide the COMPLETE updated file content when returning \`update_ato_file\` or \`update_dsl\`.
- Only return \`run_build\` or \`run_ato_build\` when the user explicitly asks to build/rebuild or after modifying source files so diagnostics update.
- If the user is only asking a question or review, return \`actions: []\`.`;

export function isAiAgentConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
}

function sanitizeHistory(raw: unknown): AgentHistoryItem[] {
  if (!Array.isArray(raw)) return [];
  const items: AgentHistoryItem[] = [];
  for (const entry of raw.slice(-MAX_HISTORY_ITEMS)) {
    if (!entry || typeof entry !== 'object') continue;
    const role = (entry as { role?: unknown }).role;
    const text = (entry as { text?: unknown }).text;
    if ((role === 'user' || role === 'assistant') && typeof text === 'string' && text.trim()) {
      items.push({ role, text: text.trim().slice(0, 2_000) });
    }
  }
  return items;
}

function buildContextPrompt(ctx: AgentRequestContext): string {
  const board = ctx.compiled.board;
  const modSummary = ctx.compiled.modules
    .map(
      (m) =>
        `- ${m.dslName} (${m.typeKey})${m.edgePosition ? ` edge=${m.edgePosition}` : ''}${
          m.isolationGapMm !== undefined ? ` isolation=${m.isolationGapMm}mm` : ''
        }`
    )
    .join('\n');

  const kicadErrors = ctx.kicadStatus.errors
    .slice(0, 12)
    .map((e) => `- [${e.code}] ${e.module ? `${e.module}: ` : ''}${e.message}`)
    .join('\n');

  const drcIssues = ctx.pcbLayout.issues
    .slice(0, 15)
    .map((i) => `- [${i.severity.toUpperCase()} ${i.source}/${i.code}] ${i.message}`)
    .join('\n');

  const atoIssues = ctx.atopileStatus.issues
    .slice(0, 12)
    .map((i) => `- [${i.severity.toUpperCase()} ${i.code}] ${i.message}`)
    .join('\n');

  // Keep file context within a disciplined token budget
  let fileBudget = MAX_FILE_CONTEXT_CHARS;
  const fileBlocks: string[] = [];
  const prioritized = [
    ...ctx.atopileFiles.filter((f) => f.kind === 'yaml'),
    ...ctx.atopileFiles.filter((f) => f.kind === 'main'),
    ...ctx.atopileFiles.filter((f) => f.kind === 'module'),
  ];
  for (const f of prioritized) {
    if (fileBudget <= 0) break;
    const snippet = f.content.slice(0, Math.min(fileBudget, 3_500));
    fileBudget -= snippet.length;
    fileBlocks.push(`=== ${f.path} ===\n${snippet}`);
  }

  const historyBlock =
    ctx.history.length > 0
      ? ctx.history
          .map((h) => `${h.role === 'user' ? 'USER' : 'ASSISTANT'}: ${h.text}`)
          .join('\n')
      : '(start of conversation)';

  return [
    `PROJECT: ${ctx.slug} | Target MCU: ${board.targetMcu}`,
    `BOARD: ${board.widthMm}x${board.heightMm}mm, ${board.layers}-layer, signal=${board.signalTrackMm}mm, power=${board.powerTrackMm}mm, isolation=${board.isolationGapMm}mm, HSE max=${board.hseMaxDistanceMm}mm`,
    `METRICS: components=${ctx.pcbLayout.metrics.componentCount}, nets=${ctx.pcbLayout.metrics.routedNets}/${ctx.pcbLayout.metrics.totalNets} routed, vias=${ctx.pcbLayout.vias.length}, unconnected=${ctx.pcbLayout.metrics.unconnectedCount}, DRC_err=${ctx.pcbLayout.metrics.drcErrors}, DRC_warn=${ctx.pcbLayout.metrics.drcWarnings}`,
    `HOST_ATOPILE: installed=${ctx.atopileStatus.installed}, version=${ctx.atopileStatus.version ?? 'none'}, last_status=${ctx.atopileStatus.status}`,
    '',
    'MODULES:',
    modSummary || '(none)',
    '',
    `KICAD_VALIDATION_ERRORS (${ctx.kicadStatus.errors.length}):`,
    kicadErrors || '(none)',
    '',
    `PCB_DRC_DIAGNOSTICS (${ctx.pcbLayout.issues.length}):`,
    drcIssues || '(none)',
    '',
    `ATOPILE_DIAGNOSTICS (${ctx.atopileStatus.issues.length}):`,
    atoIssues || '(none)',
    '',
    `CONSTRAINT_SOLVER (${ctx.constraintReport ? `${ctx.constraintReport.passCount} pass, ${ctx.constraintReport.warningCount} warn, ${ctx.constraintReport.failCount} fail` : 'n/a'}):`,
    ctx.constraintReport
      ? ctx.constraintReport.constraints
          .filter((c) => c.status !== 'pass')
          .slice(0, 15)
          .map((c) => `- [${c.status.toUpperCase()}] ${c.target} (${c.expression}): ${c.detail}`)
          .join('\n') || '(all pass)'
      : '(n/a)',
    '',
    'CANVAS_SYNC_DSL (<slug>.py):',
    ctx.dslCode.slice(0, 4_000),
    '',
    'ATOPILE_FILES:',
    fileBlocks.join('\n\n') || '(none)',
    '',
    'CONVERSATION_HISTORY:',
    historyBlock,
    '',
    `USER_REQUEST: ${ctx.message}`,
  ].join('\n');
}

function isRetryableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const status = (err as { status?: number })?.status;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  return /\b(429|500|502|503|504|ECONNRESET|ETIMEDOUT|fetch failed|overloaded|unavailable)\b/i.test(
    msg
  );
}

function extractHttpStatus(err: unknown): number {
  const s = (err as { status?: number })?.status;
  if (typeof s === 'number' && s >= 400 && s < 600) return s;
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b403\b|API_KEY_INVALID|permission/i.test(msg)) return 403;
  if (/\b429\b|quota|rate limit/i.test(msg)) return 429;
  if (/\b404\b|not found/i.test(msg)) return 404;
  if (/\b400\b|invalid argument/i.test(msg)) return 400;
  return 502;
}

function formatUpstreamError(err: unknown): AiAgentError {
  const status = extractHttpStatus(err);
  const raw = err instanceof Error ? err.message : String(err);
  if (status === 403) {
    return new AiAgentError(
      'GEMINI_API_KEY ditolak atau tidak memiliki izin. Periksa secret di Settings -> Secrets.',
      403,
      'AI_KEY_INVALID'
    );
  }
  if (status === 429) {
    return new AiAgentError(
      'Kuota atau rate limit Gemini API tercapai. Tunggu beberapa saat lalu coba lagi.',
      429,
      'AI_RATE_LIMIT'
    );
  }
  return new AiAgentError(`Gemini API error: ${raw.slice(0, 300)}`, status, 'AI_UPSTREAM_ERROR');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new AiAgentError(`AI agent timed out after ${ms / 1000}s.`, 504, 'AI_TIMEOUT')),
      ms
    );
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

const VALID_ACTION_TYPES = new Set<AgentActionType>([
  'update_ato_file',
  'update_dsl',
  'run_build',
  'run_ato_build',
]);

function normalizeActions(raw: unknown): AgentActionInput[] {
  if (!Array.isArray(raw)) return [];
  const clean: AgentActionInput[] = [];

  for (const item of raw.slice(0, 6)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const type = String(obj.type || '') as AgentActionType;
    if (!VALID_ACTION_TYPES.has(type)) continue;

    const reason = String(obj.reason || '').trim().slice(0, 240) || type;
    if (type === 'update_ato_file') {
      const targetPath = String(obj.path || '').trim().replace(/^\/+/, '');
      const content = typeof obj.content === 'string' ? obj.content : '';
      if (!isAllowedAtoRelativePath(targetPath) || !content.trim() || content.length > 200_000) {
        continue;
      }
      // Reject clearly broken syntax proposals early only on fatal null bytes/empty
      const fatal = validateAtoSyntaxBasic(targetPath, content).some(
        (i) => i.code === 'ATO_NULL_BYTE' || i.code === 'ATO_EMPTY_FILE'
      );
      if (fatal) continue;
      clean.push({ type, path: targetPath, content, reason });
    } else if (type === 'update_dsl') {
      const content = typeof obj.content === 'string' ? obj.content : '';
      if (!content.trim() || content.length > 200_000) continue;
      clean.push({ type, content, reason });
    } else {
      clean.push({ type, reason });
    }
  }

  return clean;
}

export async function runHardwareAgent(
  ctx: AgentRequestContext
): Promise<ParsedAgentOutput> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new AiAgentError(
      'GEMINI_API_KEY belum dikonfigurasi di server. Atur di AI Studio Settings -> Secrets atau .env lokal.',
      503,
      'AI_KEY_MISSING'
    );
  }

  const trimmedMessage = String(ctx.message || '').trim().slice(0, MAX_MESSAGE_CHARS);
  if (!trimmedMessage) {
    throw new AiAgentError('Pesan ke AI agent tidak boleh kosong.', 400, 'AI_EMPTY_MESSAGE');
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const input = buildContextPrompt({
    ...ctx,
    message: trimmedMessage,
    history: sanitizeHistory(ctx.history),
  });

  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const interaction = await withTimeout(
        ai.interactions.create({
          model: AI_AGENT_MODEL,
          input,
          system_instruction: SYSTEM_INSTRUCTION,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: RESPONSE_SCHEMA,
          },
          store: false,
        }),
        REQUEST_TIMEOUT_MS
      );

      const text = (interaction.output_text || '').trim();
      if (!text) {
        throw new AiAgentError('Model mengembalikan respons kosong.', 502, 'AI_EMPTY_RESPONSE');
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // Fallback: preserve honest raw reply with zero fabricated actions
        return {
          reply: text,
          summary: 'Respons teks diterima (tanpa aksi terstruktur).',
          actions: [],
          model: AI_AGENT_MODEL,
        };
      }

      return {
        reply: typeof parsed.reply === 'string' && parsed.reply.trim() ? parsed.reply.trim() : text,
        summary:
          typeof parsed.summary === 'string' && parsed.summary.trim()
            ? parsed.summary.trim().slice(0, 180)
            : 'Analisis selesai.',
        actions: normalizeActions(parsed.actions),
        model: AI_AGENT_MODEL,
      };
    } catch (err) {
      lastErr = err;
      if (err instanceof AiAgentError && err.code === 'AI_TIMEOUT' && attempt === MAX_RETRIES) {
        throw err;
      }
      if (attempt < MAX_RETRIES && isRetryableError(err)) {
        await sleep(800 * Math.pow(2.5, attempt));
        continue;
      }
      if (err instanceof AiAgentError) throw err;
      throw formatUpstreamError(err);
    }
  }

  throw lastErr instanceof AiAgentError ? lastErr : formatUpstreamError(lastErr);
}

const DATASHEET_SCHEMA = {
  type: 'object',
  properties: {
    partName: { type: 'string', description: 'Exact IC/component part number from datasheet.' },
    manufacturer: { type: 'string' },
    packageName: { type: 'string', description: 'e.g. SOIC-8, LQFP-48, QFN-24, SOT-23-5.' },
    supplyVoltageRange: { type: 'string', description: 'Recommended operating VCC/VDD range.' },
    summary: { type: 'string', description: 'Concise engineering summary in Indonesian.' },
    pins: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          pin: { type: 'string' },
          name: { type: 'string' },
          direction: {
            type: 'string',
            enum: ['input', 'output', 'bidirectional', 'power', 'ground', 'passive'],
          },
          description: { type: 'string' },
        },
        required: ['pin', 'name', 'direction', 'description'],
      },
    },
    requiredParts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          refPrefix: { type: 'string', enum: ['R', 'C', 'L', 'D', 'Y', 'J'] },
          value: { type: 'string' },
          packageHint: { type: 'string' },
          purpose: { type: 'string' },
        },
        required: ['refPrefix', 'value', 'packageHint', 'purpose'],
      },
    },
    suggestedAtoCode: {
      type: 'string',
      description:
        'Complete valid atopile ^0.16.0 module file using `import ElectricPower from "interfaces.ato"`, top-level `component` definition, `assert ... within ...` constraints, and exact verified pin bindings from the datasheet.',
    },
    warnings: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: [
    'partName',
    'manufacturer',
    'packageName',
    'supplyVoltageRange',
    'summary',
    'pins',
    'requiredParts',
    'suggestedAtoCode',
    'warnings',
  ],
};

const MAX_PDF_DECODED_BYTES = 10 * 1024 * 1024;

export async function extractDatasheetToAtoModule(params: {
  base64Pdf: string;
  filename: string;
  userNote?: string;
}): Promise<DatasheetExtractionResult> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new AiAgentError(
      'GEMINI_API_KEY belum dikonfigurasi di server. Atur di AI Studio Settings -> Secrets atau .env lokal.',
      503,
      'AI_KEY_MISSING'
    );
  }

  const cleanB64 = String(params.base64Pdf || '')
    .replace(/^data:application\/pdf;base64,/i, '')
    .replace(/\s+/g, '');
  if (!cleanB64) {
    throw new AiAgentError('File PDF datasheet kosong.', 400, 'PDF_EMPTY');
  }

  const decoded = Buffer.from(cleanB64, 'base64');
  if (decoded.length === 0 || decoded.length > MAX_PDF_DECODED_BYTES) {
    throw new AiAgentError('Ukuran file PDF melebihi batas maksimal 10MB.', 400, 'PDF_TOO_LARGE');
  }
  // Verify real PDF magic header (%PDF-) to reject spoofed non-PDF files
  if (decoded.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new AiAgentError('File bukan PDF valid (header %PDF- tidak ditemukan).', 400, 'PDF_INVALID_MAGIC');
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });

  const safeFilename = String(params.filename || 'datasheet.pdf').slice(0, 120);
  const note = String(params.userNote || '').trim().slice(0, 1000);
  const prompt = [
    `Analyze this component datasheet PDF ("${safeFilename}") honestly and accurately.`,
    'Extract the exact part number, manufacturer, package, recommended operating voltage range, pinout table (NEVER invent missing pins — only extract pins visibly documented), and required external supporting components (decoupling caps, pull-up/down resistors, crystals, diodes, connectors).',
    'Generate a clean, self-contained atopile (^0.16.0) module file using:',
    '- `import ElectricPower from "interfaces.ato"`',
    '- Top-level `component` definitions with `package = "..."`, `mpn = "..."`, and typed constraints (`resistance: ohm` + `assert resistance within ...`).',
    '- `module <PascalName>:` exposing `power = new ElectricPower` with `assert power.voltage within ...` and exact `ic.pin <num> ~ <signal>` bindings.',
    '- NEVER use Python `from "..." import ...` or `new x = new Y`.',
    note ? `User note: ${note}` : '',
    'Reply summary and warnings in concise Indonesian.',
  ]
    .filter(Boolean)
    .join('\n');

  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const interaction = await withTimeout(
        ai.interactions.create({
          model: AI_AGENT_MODEL,
          input: [
            {
              type: 'document',
              mime_type: 'application/pdf',
              data: cleanB64,
            },
            {
              type: 'text',
              text: prompt,
            },
          ],
          system_instruction: SYSTEM_INSTRUCTION,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: DATASHEET_SCHEMA,
          },
          store: false,
        }),
        90_000
      );

      const text = (interaction.output_text || '').trim();
      if (!text) {
        throw new AiAgentError('Model tidak mengembalikan hasil ekstraksi datasheet.', 502, 'AI_EMPTY_RESPONSE');
      }

      const parsed = JSON.parse(text) as Record<string, unknown>;
      const partName = String(parsed.partName || safeFilename.replace(/\.pdf$/i, '')).trim().slice(0, 80);
      const moduleSlug = toAtoIdentifier(partName.toLowerCase(), 'extracted_ic').slice(0, 48);
      const suggestedAtoPath = `modules/${moduleSlug}.ato`;
      const fallbackClass = toAtoClassName(partName, 'ExtractedModule');

      const rawPins = Array.isArray(parsed.pins) ? parsed.pins : [];
      const pins: DatasheetPinEntry[] = rawPins.slice(0, 128).map((p) => {
        const obj = (p ?? {}) as Record<string, unknown>;
        const dir = String(obj.direction || 'passive');
        const validDir = (
          ['input', 'output', 'bidirectional', 'power', 'ground', 'passive'].includes(dir)
            ? dir
            : 'passive'
        ) as DatasheetPinEntry['direction'];
        return {
          pin: String(obj.pin || '').slice(0, 12),
          name: String(obj.name || '').slice(0, 40),
          direction: validDir,
          description: String(obj.description || '').slice(0, 160),
        };
      });

      const rawParts = Array.isArray(parsed.requiredParts) ? parsed.requiredParts : [];
      const requiredParts: DatasheetSupportPart[] = rawParts.slice(0, 32).map((rp) => {
        const obj = (rp ?? {}) as Record<string, unknown>;
        const pfx = String(obj.refPrefix || 'C');
        const validPfx = (['R', 'C', 'L', 'D', 'Y', 'J'].includes(pfx) ? pfx : 'C') as DatasheetSupportPart['refPrefix'];
        return {
          refPrefix: validPfx,
          value: String(obj.value || '').slice(0, 40),
          packageHint: String(obj.packageHint || '0603').slice(0, 32),
          purpose: String(obj.purpose || '').slice(0, 120),
        };
      });

      const atoCode =
        typeof parsed.suggestedAtoCode === 'string' && parsed.suggestedAtoCode.trim()
          ? parsed.suggestedAtoCode.trim() + '\n'
          : `import ElectricPower from "interfaces.ato"\n\nmodule ${fallbackClass}:\n    power = new ElectricPower\n`;

      const rawWarnings = Array.isArray(parsed.warnings)
        ? parsed.warnings.map((w) => String(w).slice(0, 240))
        : [];
      const syntaxNotes = validateAtoSyntaxBasic(suggestedAtoPath, atoCode).map(
        (i) => `Syntax check: ${i.line ? `L${i.line} ` : ''}${i.message}`
      );

      return {
        partName,
        manufacturer: String(parsed.manufacturer || 'Unknown').slice(0, 80),
        packageName: String(parsed.packageName || 'Unknown').slice(0, 60),
        supplyVoltageRange: String(parsed.supplyVoltageRange || 'Verify in datasheet').slice(0, 80),
        summary: String(parsed.summary || 'Ekstraksi datasheet selesai.').slice(0, 1000),
        pins,
        requiredParts,
        suggestedAtoPath,
        suggestedAtoCode: atoCode,
        warnings: [...rawWarnings, ...syntaxNotes].slice(0, 12),
        model: AI_AGENT_MODEL,
      };
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_RETRIES && isRetryableError(err)) {
        await sleep(800 * Math.pow(2.5, attempt));
        continue;
      }
      if (err instanceof AiAgentError) throw err;
      throw formatUpstreamError(err);
    }
  }

  throw lastErr instanceof AiAgentError ? lastErr : formatUpstreamError(lastErr);
}
