import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  FileCode2,
  Lightbulb,
  Loader2,
  Maximize2,
  Minimize2,
  Play,
  Plus,
  RotateCcw,
  Save,
  Send,
} from 'lucide-react';
import { validateAtoSyntaxBasic } from '../../shared/atopileEmitter.ts';
import type {
  AtopileBuildStatus,
  AtopileFileEntry,
  CrossProbeSelection,
} from '../../shared/types.ts';

interface DeclarativeCodeEditorProps {
  code: string;
  filename: string;
  atopileFiles: AtopileFileEntry[];
  atopileStatus: AtopileBuildStatus;
  crossProbe?: CrossProbeSelection | null;
  onCrossProbe?: (sel: CrossProbeSelection) => void;
  onChangeCode: (nextCode: string) => void;
  onSaveAtoFile: (relPath: string, content: string) => Promise<void>;
  onRunAtoBuild: () => void;
  onResyncAto?: () => void;
  onAddAtoPackage?: (packageSpec: string) => Promise<void>;
  isAtoBuilding?: boolean;
  onApplyOptimizer: (prompt: string) => Promise<{ summary: string; matched: boolean }> | { summary: string; matched: boolean };
  onResetCode: () => void;
  expanded?: boolean;
  onToggleExpand?: () => void;
  optimizerFeedback?: string;
}

const PY_KEYWORDS = new Set(['import', 'class', 'True', 'False', 'from', 'def', 'return']);
const ATO_KEYWORDS = new Set([
  'module',
  'component',
  'interface',
  'signal',
  'pin',
  'new',
  'import',
  'from',
  'assert',
  'trait',
  'is',
  'for',
  'in',
  'within',
  'package',
  'mpn',
  'pass',
  'requires-atopile',
  'paths',
  'builds',
  'default',
  'entry',
  'src',
  'layout',
]);

const ATO_INTERFACES = new Set(['ElectricPower', 'SPI', 'I2C', 'UART', 'CAN', 'SWD']);

function highlightLine(line: string, isAto: boolean): React.ReactNode {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('#')) {
    return <span className="text-emerald-700">{line}</span>;
  }

  const tokens = line.split(
    /("[^"]*"|'[^']*'|#.*$|\b\d+(?:\.\d+)?(?:kohm|Mohm|ohm|pF|nF|uF|mF|kHz|MHz|GHz|mm|ppm|%)?\b|\b[A-Za-z_][A-Za-z0-9_-]*\b|~)/g
  );

  return tokens.map((tok, i) => {
    if (!tok) return null;
    if (tok.startsWith('#')) {
      return (
        <span key={i} className="text-emerald-700">
          {tok}
        </span>
      );
    }
    if ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'"))) {
      return (
        <span key={i} className="text-red-700">
          {tok}
        </span>
      );
    }
    if (isAto && tok === '~') {
      return (
        <span key={i} className="text-amber-700 font-semibold">
          {tok}
        </span>
      );
    }
    if ((isAto ? ATO_KEYWORDS : PY_KEYWORDS).has(tok)) {
      return (
        <span
          key={i}
          className={
            tok === 'True' || tok === 'False'
              ? 'text-blue-700 font-medium'
              : 'text-purple-700 font-medium'
          }
        >
          {tok}
        </span>
      );
    }
    if (/^\d+(?:\.\d+)?(?:kohm|Mohm|ohm|pF|nF|uF|mF|kHz|MHz|GHz|mm|ppm|%)?$/.test(tok)) {
      return (
        <span key={i} className="text-teal-700">
          {tok}
        </span>
      );
    }
    if (isAto && ATO_INTERFACES.has(tok)) {
      return (
        <span key={i} className="text-sky-700 font-semibold">
          {tok}
        </span>
      );
    }
    if (
      tok === 'IndustrialController' ||
      tok === 'EthernetRs485Gateway' ||
      tok === 'BluePillCore' ||
      tok === 'EthernetModule' ||
      tok === 'Transceiver' ||
      tok === 'QuadRelayModule' ||
      tok === 'PowerSupply_24V_3V3' ||
      tok === 'EnvSensor' ||
      tok === 'CanTransceiver' ||
      tok === 'SwdHeader' ||
      tok === 'Rect' ||
      tok === 'M3_Holes'
    ) {
      return (
        <span key={i} className="text-blue-700">
          {tok}
        </span>
      );
    }
    return (
      <span key={i} className="text-slate-800">
        {tok}
      </span>
    );
  });
}

const QUICK_PROMPTS = [
  'Move RJ45 to top center',
  'Set relay creepage to 5mm',
  'Add BME280 sensor',
  'Add SWD header',
];

export const DeclarativeCodeEditor: React.FC<DeclarativeCodeEditorProps> = ({
  code,
  filename,
  atopileFiles,
  atopileStatus,
  crossProbe = null,
  onCrossProbe,
  onChangeCode,
  onSaveAtoFile,
  onRunAtoBuild,
  onResyncAto,
  onAddAtoPackage,
  isAtoBuilding = false,
  onApplyOptimizer,
  onResetCode,
  expanded = false,
  onToggleExpand,
  optimizerFeedback,
}) => {
  const [editorMode, setEditorMode] = useState<'ato' | 'dsl'>('ato');
  const [selectedAtoPath, setSelectedAtoPath] = useState<string>('main.ato');
  const [atoDraft, setAtoDraft] = useState<string>('');
  const [atoDirty, setAtoDirty] = useState(false);
  const [atoSaving, setAtoSaving] = useState(false);
  const [atoSaveError, setAtoSaveError] = useState('');
  const [atoPkgInput, setAtoPkgInput] = useState('');
  const [atoPkgAdding, setAtoPkgAdding] = useState(false);

  const [copied, setCopied] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [localFeedback, setLocalFeedback] = useState<string>(
    optimizerFeedback || 'Generated constraints applied to KiCad P&R engine.'
  );
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);

  // Sync active .ato file when cross-probed from canvas or Constraints tab
  useEffect(() => {
    if (
      crossProbe?.atoPath &&
      crossProbe.source !== 'code' &&
      atopileFiles.some((f) => f.path === crossProbe.atoPath)
    ) {
      setEditorMode('ato');
      setSelectedAtoPath(crossProbe.atoPath);
    }
  }, [crossProbe?.atoPath, crossProbe?.source, atopileFiles]);

  // Keep active selected .ato file valid when project switches
  const activeAtoFile = useMemo(() => {
    return (
      atopileFiles.find((f) => f.path === selectedAtoPath) ||
      atopileFiles.find((f) => f.path === 'main.ato') ||
      atopileFiles[0] ||
      null
    );
  }, [atopileFiles, selectedAtoPath]);

  useEffect(() => {
    if (activeAtoFile && activeAtoFile.path !== selectedAtoPath) {
      setSelectedAtoPath(activeAtoFile.path);
    }
    if (activeAtoFile) {
      setAtoDraft(activeAtoFile.content);
      setAtoDirty(false);
      setAtoSaveError('');
    }
  }, [activeAtoFile?.path, activeAtoFile?.content, selectedAtoPath]);

  const displayedCode = editorMode === 'ato' ? atoDraft : code;
  const displayedFilename = editorMode === 'ato' ? activeAtoFile?.path || 'main.ato' : filename;
  const lines = displayedCode.split('\n');

  const atoSyntaxIssues = useMemo(() => {
    if (editorMode !== 'ato' || !activeAtoFile) return [];
    return validateAtoSyntaxBasic(activeAtoFile.path, atoDraft);
  }, [editorMode, activeAtoFile, atoDraft]);

  const syncScroll = () => {
    const ta = textareaRef.current;
    if (!ta) return;
    if (preRef.current) {
      preRef.current.scrollTop = ta.scrollTop;
      preRef.current.scrollLeft = ta.scrollLeft;
    }
    if (gutterRef.current) {
      gutterRef.current.scrollTop = ta.scrollTop;
    }
  };

  const handleCopy = () => {
    navigator.clipboard?.writeText(displayedCode);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  const handleSaveAto = async () => {
    if (!activeAtoFile || atoSaving) return;
    setAtoSaving(true);
    setAtoSaveError('');
    try {
      await onSaveAtoFile(activeAtoFile.path, atoDraft);
      setAtoDirty(false);
    } catch (err) {
      setAtoSaveError(err instanceof Error ? err.message : 'Failed to save .ato file.');
    } finally {
      setAtoSaving(false);
    }
  };

  const runPrompt = async (text: string) => {
    const res = await onApplyOptimizer(text);
    setLocalFeedback(res.summary);
    if (res.matched) {
      setPrompt('');
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void runPrompt(prompt);
  };

  const handleAddPkgSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const spec = atoPkgInput.trim();
    if (!spec || !onAddAtoPackage || atoPkgAdding) return;
    setAtoPkgAdding(true);
    try {
      await onAddAtoPackage(spec);
      setAtoPkgInput('');
    } finally {
      setAtoPkgAdding(false);
    }
  };

  return (
    <div className="flex flex-col h-full w-full overflow-hidden bg-white">
      {/* Editor Header Bar */}
      <div className="h-9 shrink-0 px-2.5 border-b border-slate-200 bg-white flex items-center justify-between gap-2 select-none">
        <div className="flex items-center gap-1.5 min-w-0">
          <div className="flex items-center border border-slate-200 bg-slate-50 p-0.5 shrink-0">
            <button
              type="button"
              onClick={() => setEditorMode('ato')}
              className={`h-5 px-2 text-[10.5px] font-semibold transition-colors ${
                editorMode === 'ato'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              atopile ({atopileStatus.requiredSpec})
            </button>
            <button
              type="button"
              onClick={() => setEditorMode('dsl')}
              className={`h-5 px-2 text-[10.5px] font-semibold transition-colors ${
                editorMode === 'dsl'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              Canvas Sync (.py)
            </button>
          </div>
          <span className="text-[11px] font-mono text-slate-500 truncate hidden md:inline">
            {displayedFilename}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {editorMode === 'ato' && (
            <>
              <button
                type="button"
                onClick={() => void handleSaveAto()}
                disabled={!atoDirty || atoSaving}
                className="h-6 px-2 text-[11px] bg-slate-900 hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-500 text-white flex items-center gap-1 transition-colors"
                title="Save .ato file to project folder"
              >
                {atoSaving ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Save className="w-3 h-3" />
                )}
                <span>{atoDirty ? 'Save*' : 'Saved'}</span>
              </button>
              <button
                type="button"
                onClick={onRunAtoBuild}
                disabled={isAtoBuilding}
                className="h-6 px-2 text-[11px] border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 flex items-center gap-1 transition-colors"
                title="Run host `ato build`"
              >
                {isAtoBuilding ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Play className="w-3 h-3" />
                )}
                <span className="hidden sm:inline">ato build</span>
              </button>
            </>
          )}
          <button
            type="button"
            onClick={handleCopy}
            className="h-6 px-2 text-[11px] text-slate-600 hover:text-slate-900 hover:bg-slate-100 flex items-center gap-1 transition-colors"
            title="Copy code"
          >
            {copied ? (
              <Check className="w-3.5 h-3.5 text-emerald-600" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
            <span className="hidden sm:inline">{copied ? 'Copied' : 'Copy'}</span>
          </button>
          {editorMode === 'dsl' && (
            <button
              type="button"
              onClick={onResetCode}
              className="h-6 px-2 text-[11px] text-slate-600 hover:text-slate-900 hover:bg-slate-100 flex items-center gap-1 transition-colors"
              title="Regenerate DSL & .ato from canvas"
            >
              <RotateCcw className="w-3 h-3" />
              <span className="hidden sm:inline">Sync</span>
            </button>
          )}
          {onToggleExpand && (
            <button
              type="button"
              onClick={onToggleExpand}
              className="h-6 w-6 text-slate-600 hover:text-slate-900 hover:bg-slate-100 flex items-center justify-center transition-colors"
              title={expanded ? 'Exit expanded code view' : 'Expand code editor'}
            >
              {expanded ? (
                <Minimize2 className="w-3.5 h-3.5" />
              ) : (
                <Maximize2 className="w-3.5 h-3.5" />
              )}
            </button>
          )}
        </div>
      </div>

      {/* atopile File Tabs Bar */}
      {editorMode === 'ato' && atopileFiles.length > 0 && (
        <div className="h-8 shrink-0 px-2 bg-slate-50 border-b border-slate-200 flex items-center gap-1 overflow-x-auto eda-scroll select-none">
          {atopileFiles.map((f) => {
            const active = activeAtoFile?.path === f.path;
            const shortName = f.path.replace(/^modules\//, '');
            return (
              <button
                key={f.path}
                type="button"
                onClick={() => {
                  setSelectedAtoPath(f.path);
                  setAtoDraft(f.content);
                  setAtoDirty(false);
                  setAtoSaveError('');
                  onCrossProbe?.({ atoPath: f.path, source: 'code' });
                }}
                className={`h-6 px-2 text-[11px] font-mono flex items-center gap-1 whitespace-nowrap shrink-0 border transition-colors ${
                  active
                    ? 'bg-white border-slate-300 text-slate-900 font-semibold'
                    : crossProbe?.atoPath === f.path
                    ? 'bg-blue-50 border-blue-300 text-blue-800'
                    : 'bg-transparent border-transparent text-slate-500 hover:text-slate-800 hover:bg-slate-100'
                }`}
                title={f.path}
              >
                <FileCode2 className="w-3 h-3 shrink-0" />
                <span>{shortName}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Save error / syntax check banner */}
      {editorMode === 'ato' && (atoSaveError || atoSyntaxIssues.length > 0) && (
        <div
          className={`shrink-0 px-3 py-1.5 border-b text-[11px] flex items-start gap-1.5 ${
            atoSaveError || atoSyntaxIssues.some((i) => i.severity === 'error')
              ? 'bg-red-50 border-red-200 text-red-800'
              : 'bg-amber-50 border-amber-200 text-amber-800'
          }`}
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span className="truncate">
            {atoSaveError ||
              `${atoSyntaxIssues[0].line ? `Line ${atoSyntaxIssues[0].line}: ` : ''}${
                atoSyntaxIssues[0].message
              }${atoSyntaxIssues.length > 1 ? ` (+${atoSyntaxIssues.length - 1} more)` : ''}`}
          </span>
        </div>
      )}

      {/* Main Editable Syntax-Highlighted Code Area + Minimap */}
      <div className="relative flex-1 min-h-0 flex overflow-hidden bg-white">
        <div
          ref={gutterRef}
          className="w-10 shrink-0 py-3 pr-2.5 text-right font-mono text-[12px] leading-[1.6] text-slate-400 bg-slate-50/70 border-r border-slate-100 select-none overflow-hidden tabular-nums"
          aria-hidden="true"
        >
          {lines.map((_, idx) => (
            <div key={idx}>{idx + 1}</div>
          ))}
        </div>

        <div className="relative flex-1 min-w-0 overflow-hidden">
          <pre
            ref={preRef}
            className="absolute inset-0 m-0 py-3 px-3 font-mono text-[12.5px] leading-[1.6] whitespace-pre overflow-hidden pointer-events-none"
            aria-hidden="true"
          >
            {lines.map((line, i) => (
              <div key={i} className="min-h-[20px]">
                {line.length > 0 ? highlightLine(line, editorMode === 'ato') : ' '}
              </div>
            ))}
          </pre>

          <textarea
            ref={textareaRef}
            value={displayedCode}
            onChange={(e) => {
              if (editorMode === 'ato') {
                setAtoDraft(e.target.value);
                setAtoDirty(true);
                setAtoSaveError('');
              } else {
                onChangeCode(e.target.value);
              }
            }}
            onScroll={syncScroll}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label={
              editorMode === 'ato'
                ? 'atopile .ato code editor'
                : 'Declarative canvas sync Python DSL code editor'
            }
            className="absolute inset-0 w-full h-full py-3 px-3 font-mono text-[12.5px] leading-[1.6] text-transparent caret-slate-900 bg-transparent resize-none border-0 outline-none whitespace-pre overflow-auto eda-scroll"
          />
        </div>

        {/* Compact Minimap */}
        <div
          className="hidden xl:block w-16 shrink-0 border-l border-slate-100 bg-slate-50/40 p-2 overflow-hidden select-none pointer-events-none"
          aria-hidden="true"
        >
          <div className="space-y-[3px]">
            {lines.map((line, idx) => {
              const trim = line.trim();
              if (!trim) return <div key={idx} className="h-[2px]" />;
              const widthPct = Math.min(100, Math.max(18, trim.length * 1.9));
              const color = trim.startsWith('#')
                ? '#A7F3D0'
                : trim.startsWith('import') ||
                  trim.startsWith('from') ||
                  trim.startsWith('class') ||
                  trim.startsWith('module') ||
                  trim.startsWith('component')
                ? '#C4B5FD'
                : trim.includes('"')
                ? '#FECACA'
                : '#CBD5E1';
              return (
                <div
                  key={idx}
                  className="h-[2px]"
                  style={{ width: `${widthPct}%`, backgroundColor: color }}
                />
              );
            })}
          </div>
        </div>
      </div>

      {/* Footer Bar */}
      {editorMode === 'ato' ? (
        <div className="shrink-0 border-t border-slate-200 bg-slate-50 px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600">
          <span className="truncate font-mono">
            {atopileStatus.installed
              ? `Host ato v${atopileStatus.version ?? 'ok'} · last: ${atopileStatus.status}`
              : `1:1 atopile ${atopileStatus.requiredSpec} · ${atopileFiles.length} file(s) synced`}
          </span>

          <div className="flex items-center gap-2 shrink-0">
            {onAddAtoPackage && (
              <form onSubmit={(e) => void handleAddPkgSubmit(e)} className="flex items-center gap-1">
                <input
                  type="text"
                  value={atoPkgInput}
                  onChange={(e) => setAtoPkgInput(e.target.value)}
                  placeholder="ato add pkg (e.g. atopile/generics)"
                  className="h-6 w-48 px-2 bg-white border border-slate-200 focus:border-blue-500 focus:outline-none text-[10.5px] font-mono text-slate-800 placeholder:text-slate-400"
                />
                <button
                  type="submit"
                  disabled={!atoPkgInput.trim() || atoPkgAdding}
                  className="h-6 px-2 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-500 text-white text-[10.5px] flex items-center gap-1 transition-colors"
                  title="Install package via host `ato add`"
                >
                  {atoPkgAdding ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Plus className="w-3 h-3" />
                  )}
                  <span>add</span>
                </button>
              </form>
            )}
            <button
              type="button"
              onClick={onResyncAto || onResetCode}
              className="text-[10.5px] font-medium text-slate-700 hover:text-slate-900 underline shrink-0"
              title="Force overwrite .ato files from Block Design canvas IR (clears custom .ato edits)"
            >
              Re-sync
            </button>
          </div>
        </div>
      ) : (
        <div className="shrink-0 border-t border-slate-200 bg-slate-50 px-3 py-2 space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-[11px] text-slate-600">
            <div className="flex items-center gap-1.5 min-w-0">
              <Lightbulb className="w-3.5 h-3.5 text-amber-600 shrink-0" />
              <span className="truncate font-medium text-slate-700">
                {optimizerFeedback || localFeedback}
              </span>
            </div>
          </div>

          <form onSubmit={handleSubmit} className="flex items-center gap-1.5">
            <input
              type="text"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder='Constraint Optimizer: e.g. "Move RJ45 to top edge", "Set relay creepage to 5mm"'
              className="flex-1 h-7 px-2.5 bg-white border border-slate-200 focus:border-blue-500 focus:outline-none text-[11.5px] text-slate-800 placeholder:text-slate-400"
            />
            <button
              type="submit"
              className="h-7 px-2.5 bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-medium flex items-center gap-1 shrink-0 transition-colors"
            >
              <Send className="w-3 h-3" />
              <span>Apply</span>
            </button>
          </form>

          <div className="flex flex-wrap items-center gap-1.5">
            {QUICK_PROMPTS.map((q) => (
              <button
                key={q}
                type="button"
                onClick={() => runPrompt(q)}
                className="px-1.5 py-0.5 bg-white border border-slate-200 hover:border-slate-400 text-[10.5px] text-slate-600 hover:text-slate-900 transition-colors"
              >
                {q}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
