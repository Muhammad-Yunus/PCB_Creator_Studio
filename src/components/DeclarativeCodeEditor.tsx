import React, { useRef, useState } from 'react';
import {
  Check,
  Copy,
  Lightbulb,
  Maximize2,
  Minimize2,
  RotateCcw,
  Send,
} from 'lucide-react';

interface DeclarativeCodeEditorProps {
  code: string;
  filename: string;
  onChangeCode: (nextCode: string) => void;
  onApplyOptimizer: (prompt: string) => Promise<{ summary: string; matched: boolean }> | { summary: string; matched: boolean };
  onResetCode: () => void;
  expanded?: boolean;
  onToggleExpand?: () => void;
  optimizerFeedback?: string;
}

const KEYWORDS = new Set(['import', 'class', 'True', 'False', 'from', 'def', 'return']);

function highlightLine(line: string): React.ReactNode {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('#')) {
    return <span className="text-emerald-700">{line}</span>;
  }

  // Split preserving strings, comments, identifiers, numbers, punctuation
  const tokens = line.split(/("[^"]*"|'[^']*'|#.*$|\b\d+(?:\.\d+)?(?:mm|ohm)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g);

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
    if (KEYWORDS.has(tok)) {
      return (
        <span
          key={i}
          className={tok === 'True' || tok === 'False' ? 'text-blue-700 font-medium' : 'text-purple-700 font-medium'}
        >
          {tok}
        </span>
      );
    }
    if (/^\d+(?:\.\d+)?(?:mm|ohm)?$/.test(tok)) {
      return (
        <span key={i} className="text-teal-700">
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
  onChangeCode,
  onApplyOptimizer,
  onResetCode,
  expanded = false,
  onToggleExpand,
  optimizerFeedback,
}) => {
  const [copied, setCopied] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [localFeedback, setLocalFeedback] = useState<string>(
    optimizerFeedback || 'Generated constraints applied to KiCad P&R engine.'
  );
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);

  const lines = code.split('\n');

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
    navigator.clipboard?.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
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

  return (
    <div className="flex flex-col h-full w-full overflow-hidden bg-white">
      {/* Editor Header Bar */}
      <div className="h-9 shrink-0 px-3 border-b border-slate-200 bg-white flex items-center justify-between gap-2 select-none">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[12px] font-semibold text-slate-900 whitespace-nowrap">
            Declarative Code Editor
          </span>
          <span className="text-slate-300">·</span>
          <span className="text-[11px] font-mono text-slate-500 truncate">{filename}</span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={handleCopy}
            className="h-6 px-2 text-[11px] text-slate-600 hover:text-slate-900 hover:bg-slate-100 flex items-center gap-1 transition-colors"
            title="Copy DSL code"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
          <button
            type="button"
            onClick={onResetCode}
            className="h-6 px-2 text-[11px] text-slate-600 hover:text-slate-900 hover:bg-slate-100 flex items-center gap-1 transition-colors"
            title="Regenerate DSL from canvas"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Sync</span>
          </button>
          {onToggleExpand && (
            <button
              type="button"
              onClick={onToggleExpand}
              className="h-6 w-6 text-slate-600 hover:text-slate-900 hover:bg-slate-100 flex items-center justify-center transition-colors"
              title={expanded ? 'Exit expanded code view' : 'Expand code editor'}
            >
              {expanded ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
            </button>
          )}
        </div>
      </div>

      {/* Main Editable Syntax-Highlighted Code Area + Minimap */}
      <div className="relative flex-1 min-h-0 flex overflow-hidden bg-white">
        {/* Line Numbers Gutter */}
        <div
          ref={gutterRef}
          className="w-10 shrink-0 py-3 pr-2.5 text-right font-mono text-[12px] leading-[1.6] text-slate-400 bg-slate-50/70 border-r border-slate-100 select-none overflow-hidden tabular-nums"
          aria-hidden="true"
        >
          {lines.map((_, idx) => (
            <div key={idx}>{idx + 1}</div>
          ))}
        </div>

        {/* Highlighted Overlay + Native Transparent Textarea */}
        <div className="relative flex-1 min-w-0 overflow-hidden">
          <pre
            ref={preRef}
            className="absolute inset-0 m-0 py-3 px-3 font-mono text-[12.5px] leading-[1.6] whitespace-pre overflow-hidden pointer-events-none"
            aria-hidden="true"
          >
            {lines.map((line, i) => (
              <div key={i} className="min-h-[20px]">
                {line.length > 0 ? highlightLine(line) : ' '}
              </div>
            ))}
          </pre>

          <textarea
            ref={textareaRef}
            value={code}
            onChange={(e) => onChangeCode(e.target.value)}
            onScroll={syncScroll}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label="Declarative atopile Python DSL code editor"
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
                : trim.startsWith('import') || trim.startsWith('class')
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

      {/* Inline AI Constraint Optimizer Bar */}
      <div className="shrink-0 border-t border-slate-200 bg-slate-50 px-3 py-2 space-y-1.5">
        <div className="flex items-center justify-between gap-2 text-[11px] text-slate-600">
          <div className="flex items-center gap-1.5 min-w-0">
            <Lightbulb className="w-3.5 h-3.5 text-amber-600 shrink-0" />
            <span className="truncate font-medium text-slate-700">{optimizerFeedback || localFeedback}</span>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="flex items-center gap-1.5">
          <input
            type="text"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder='AI Constraint Optimizer: e.g. "Move RJ45 to top edge", "Set relay creepage to 5mm"'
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
    </div>
  );
};
