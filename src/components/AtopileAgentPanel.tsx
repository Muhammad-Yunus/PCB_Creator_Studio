import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  FileCode2,
  FileUp,
  Loader2,
  Play,
  Send,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AgentActionInput,
  AgentChatMessage,
  AgentLoopStepResult,
  AtopileBuildStatus,
  DatasheetExtractionResult,
} from '../../shared/types.ts';

interface AtopileAgentPanelProps {
  projectSlug: string;
  atopileStatus: AtopileBuildStatus;
  messages: AgentChatMessage[];
  isSending: boolean;
  isAtoBuilding: boolean;
  isLoopRunning: boolean;
  isReadingPdf: boolean;
  autoApply: boolean;
  extractedDatasheet: DatasheetExtractionResult | null;
  loopSteps: AgentLoopStepResult[];
  onToggleAutoApply: (next: boolean) => void;
  onSendMessage: (text: string) => void;
  onApplyProposedAction: (action: AgentActionInput) => Promise<void>;
  onRunAtoBuild: () => void;
  onRunAutoFixLoop: () => void;
  onUploadDatasheetPdf: (file: File) => void;
  onSaveDatasheetModule: (path: string, code: string) => Promise<void>;
  onDismissDatasheet: () => void;
  onClearMessages: () => void;
  onClose: () => void;
}

const QUICK_HARDWARE_PROMPTS = [
  'Audit kelengkapan modul & decoupling cap di board ini',
  'Cek error DRC/ERC & kompatibilitas tegangan MAX485',
  'Rapikan komentar & tambahkan catatan proteksi TVS di modules/max485_transceiver.ato',
  'Review main.ato dan orientasi konektor edge PCB',
];

export const AtopileAgentPanel: React.FC<AtopileAgentPanelProps> = ({
  projectSlug,
  atopileStatus,
  messages,
  isSending,
  isAtoBuilding,
  isLoopRunning,
  isReadingPdf,
  autoApply,
  extractedDatasheet,
  loopSteps,
  onToggleAutoApply,
  onSendMessage,
  onApplyProposedAction,
  onRunAtoBuild,
  onRunAutoFixLoop,
  onUploadDatasheetPdf,
  onSaveDatasheetModule,
  onDismissDatasheet,
  onClearMessages,
  onClose,
}) => {
  const [input, setInput] = useState('');
  const [applyingKey, setApplyingKey] = useState<string | null>(null);
  const [savingPdfMod, setSavingPdfMod] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, isSending, isLoopRunning, extractedDatasheet, loopSteps]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || isSending) return;
    onSendMessage(trimmed);
    setInput('');
  };

  const handleApplyOne = async (msgId: string, idx: number, action: AgentActionInput) => {
    const key = `${msgId}-${idx}`;
    setApplyingKey(key);
    try {
      await onApplyProposedAction(action);
    } finally {
      setApplyingKey(null);
    }
  };

  const handleSaveExtracted = async () => {
    if (!extractedDatasheet || savingPdfMod) return;
    setSavingPdfMod(true);
    try {
      await onSaveDatasheetModule(
        extractedDatasheet.suggestedAtoPath,
        extractedDatasheet.suggestedAtoCode
      );
      onDismissDatasheet();
    } finally {
      setSavingPdfMod(false);
    }
  };

  return (
    <aside className="w-full sm:w-[400px] lg:w-[430px] shrink-0 h-full bg-white border-l border-slate-200 flex flex-col overflow-hidden z-30 shadow-sm">
      {/* Header */}
      <div className="h-10 shrink-0 px-3 border-b border-slate-200 flex items-center justify-between gap-2 bg-slate-50/70">
        <div className="flex items-center gap-2 min-w-0">
          <Bot className="w-4 h-4 text-slate-800 shrink-0" />
          <span className="text-[12.5px] font-semibold text-slate-900 truncate">
            Hardware Agent
          </span>
          <span className="text-[10.5px] font-mono text-slate-500 truncate">
            {atopileStatus.requiredSpec}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {messages.length > 0 && (
            <button
              type="button"
              onClick={onClearMessages}
              className="h-6 w-6 flex items-center justify-center text-slate-400 hover:text-slate-800 hover:bg-slate-200/60"
              title="Clear conversation"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="h-6 w-6 flex items-center justify-center text-slate-500 hover:text-slate-900 hover:bg-slate-200/60"
            title="Close Hardware Agent"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Host atopile + Agentic Action Bar */}
      <div className="shrink-0 px-3 py-2 border-b border-slate-200 bg-white flex flex-wrap items-center justify-between gap-1.5">
        <div className="min-w-0 flex items-center gap-1.5 text-[11px]">
          {atopileStatus.installed ? (
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
          ) : (
            <Terminal className="w-3.5 h-3.5 text-amber-600 shrink-0" />
          )}
          <span className="truncate font-mono text-slate-700">
            {atopileStatus.installed
              ? `ato v${atopileStatus.version ?? 'ok'} · ${atopileStatus.status}`
              : 'ato CLI absent'}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,application/pdf"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onUploadDatasheetPdf(f);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={isReadingPdf}
            className="h-6 px-2 border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-50 text-slate-800 text-[10.5px] font-medium flex items-center gap-1 transition-colors"
            title="Upload component datasheet PDF to extract pinout & .ato module"
          >
            {isReadingPdf ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <FileUp className="w-3 h-3" />
            )}
            <span>PDF</span>
          </button>

          <button
            type="button"
            onClick={onRunAutoFixLoop}
            disabled={isLoopRunning || isSending}
            className="h-6 px-2 border border-slate-900 bg-white hover:bg-slate-50 disabled:opacity-50 text-slate-900 text-[10.5px] font-medium flex items-center gap-1 transition-colors"
            title="Run bounded 3-step agentic constraint/DRC auto-fix loop"
          >
            {isLoopRunning ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <Sparkles className="w-3 h-3" />
            )}
            <span>Auto-Fix</span>
          </button>

          <button
            type="button"
            onClick={onRunAtoBuild}
            disabled={isAtoBuilding}
            className="h-6 px-2 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-500 text-white text-[10.5px] font-medium flex items-center gap-1 transition-colors"
          >
            {isAtoBuilding ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <Play className="w-3 h-3" />
            )}
            <span>ato build</span>
          </button>
        </div>
      </div>

      {/* Conversation History & Cards */}
      <div
        ref={scrollRef}
        className="flex-1 min-h-0 overflow-y-auto eda-scroll p-3 space-y-3 bg-white"
      >
        {/* Extracted Datasheet PDF Card */}
        {extractedDatasheet && (
          <div className="border border-blue-200 bg-blue-50/50 p-2.5 space-y-2 text-[11.5px]">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="font-semibold text-slate-900 flex items-center gap-1.5">
                  <FileCode2 className="w-3.5 h-3.5 text-blue-700 shrink-0" />
                  <span className="truncate">{extractedDatasheet.partName}</span>
                </div>
                <div className="text-[10.5px] font-mono text-slate-600">
                  {extractedDatasheet.manufacturer} · {extractedDatasheet.packageName} ·{' '}
                  {extractedDatasheet.supplyVoltageRange}
                </div>
              </div>
              <button
                type="button"
                onClick={onDismissDatasheet}
                className="text-slate-400 hover:text-slate-700"
                title="Dismiss"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <p className="text-slate-700 leading-snug">{extractedDatasheet.summary}</p>
            <div className="font-mono text-[10.5px] text-slate-600">
              {extractedDatasheet.pins.length} pins extracted ·{' '}
              {extractedDatasheet.requiredParts.length} support part(s) ·{' '}
              {extractedDatasheet.suggestedAtoPath}
            </div>
            {extractedDatasheet.warnings.length > 0 && (
              <div className="text-[10.5px] text-amber-900 bg-amber-50 border border-amber-200 px-2 py-1 space-y-0.5">
                {extractedDatasheet.warnings.slice(0, 3).map((w, i) => (
                  <div key={i}>{w}</div>
                ))}
              </div>
            )}
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={onDismissDatasheet}
                className="h-6 px-2 border border-slate-300 bg-white text-[11px] text-slate-700 hover:bg-slate-50"
              >
                Tutup
              </button>
              <button
                type="button"
                onClick={() => void handleSaveExtracted()}
                disabled={savingPdfMod}
                className="h-6 px-2.5 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-500 text-white text-[11px] font-medium flex items-center gap-1"
              >
                {savingPdfMod && <Loader2 className="w-3 h-3 animate-spin" />}
                <span>Save Module .ato</span>
              </button>
            </div>
          </div>
        )}

        {/* Multi-step Auto-Fix Loop Trace */}
        {loopSteps.length > 0 && (
          <div className="border border-slate-200 bg-slate-50 p-2.5 space-y-1.5 text-[11px]">
            <div className="font-semibold text-slate-900 text-[11.5px] flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-slate-700" />
              <span>Agentic Auto-Fix Trace</span>
            </div>
            {loopSteps.map((st) => (
              <div
                key={st.step}
                className="bg-white border border-slate-200 px-2 py-1.5 space-y-0.5"
              >
                <div className="flex items-center justify-between font-mono text-[10.5px]">
                  <span className="font-semibold text-slate-900">Step {st.step}</span>
                  <span className="text-slate-600 tabular-nums">
                    err {st.errorsBefore}→{st.errorsAfter} · warn {st.warningsBefore}→{st.warningsAfter}
                  </span>
                </div>
                <div className="text-slate-700">{st.summary}</div>
              </div>
            ))}
          </div>
        )}

        {messages.length === 0 && !extractedDatasheet && loopSteps.length === 0 ? (
          <div className="space-y-3 py-2">
            <div className="text-[12px] text-slate-600 leading-relaxed">
              Upload <strong>PDF Datasheet</strong> untuk ekstrak pinout &amp; modul{' '}
              <code className="font-mono text-slate-900">.ato</code>, jalankan{' '}
              <strong>Auto-Fix</strong> (loop 3 iterasi), atau chat langsung untuk proyek{' '}
              <code className="font-mono text-slate-900">{projectSlug}</code>.
            </div>
            <div className="space-y-1.5">
              <div className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-400">
                Contoh Prompt
              </div>
              {QUICK_HARDWARE_PROMPTS.map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => onSendMessage(p)}
                  disabled={isSending}
                  className="w-full text-left px-2.5 py-2 border border-slate-200 hover:border-slate-400 hover:bg-slate-50 text-[11.5px] text-slate-700 transition-colors disabled:opacity-50"
                >
                  {p}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg) => (
            <div
              key={msg.id}
              className={`space-y-1.5 ${msg.role === 'user' ? 'pl-6' : 'pr-1'}`}
            >
              <div
                className={`px-3 py-2 text-[12px] leading-relaxed whitespace-pre-wrap break-words border ${
                  msg.role === 'user'
                    ? 'bg-slate-900 text-white border-slate-900'
                    : msg.error
                    ? 'bg-red-50 text-red-900 border-red-200'
                    : 'bg-slate-50 text-slate-800 border-slate-200'
                }`}
              >
                {msg.error && (
                  <div className="flex items-center gap-1.5 font-semibold text-red-800 mb-1 text-[11px]">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>Agent Error</span>
                  </div>
                )}
                {msg.text}
              </div>

              {msg.actions && msg.actions.length > 0 && (
                <div className="space-y-1">
                  {msg.actions.map((act, idx) => (
                    <div
                      key={idx}
                      className={`px-2 py-1 text-[11px] font-mono border flex items-start gap-1.5 ${
                        act.applied
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                          : 'bg-amber-50 border-amber-200 text-amber-900'
                      }`}
                    >
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span className="break-all">
                        {act.path ? `${act.path}: ` : ''}
                        {act.detail}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {msg.proposedActions &&
                msg.proposedActions.length > 0 &&
                (!msg.actions || msg.actions.length === 0) && (
                  <div className="space-y-1.5 pt-0.5">
                    <div className="text-[10.5px] font-semibold text-slate-500 uppercase tracking-wider">
                      Proposed Actions
                    </div>
                    {msg.proposedActions.map((pa, idx) => {
                      const key = `${msg.id}-${idx}`;
                      const busy = applyingKey === key;
                      return (
                        <div
                          key={key}
                          className="p-2 border border-slate-200 bg-white flex items-start justify-between gap-2"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex items-center gap-1.5 text-[11px] font-mono font-semibold text-slate-900">
                              <FileCode2 className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                              <span className="truncate">{pa.path || pa.type}</span>
                            </div>
                            <div className="text-[11px] text-slate-600 leading-snug">
                              {pa.reason}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleApplyOne(msg.id, idx, pa)}
                            className="h-6 px-2 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-400 text-white text-[10.5px] font-medium shrink-0 flex items-center gap-1"
                          >
                            {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : 'Apply'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
            </div>
          ))
        )}

        {(isSending || isReadingPdf || isLoopRunning) && (
          <div className="px-3 py-2 bg-slate-50 border border-slate-200 text-[12px] text-slate-600 flex items-center gap-2">
            <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-800" />
            <span>
              {isReadingPdf
                ? 'Membaca PDF datasheet & mengekstrak pinout…'
                : isLoopRunning
                ? 'Menjalankan agentic auto-fix loop…'
                : 'Menganalisis skematik, constraints & file .ato…'}
            </span>
          </div>
        )}
      </div>

      {/* Input Composer */}
      <form
        onSubmit={handleSubmit}
        className="shrink-0 border-t border-slate-200 bg-slate-50 p-2.5 space-y-2"
      >
        <div className="flex items-center justify-between text-[11px] text-slate-600">
          <label className="flex items-center gap-1.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={autoApply}
              onChange={(e) => onToggleAutoApply(e.target.checked)}
              className="accent-slate-900"
            />
            <span>Auto-apply proposed edits</span>
          </label>
          <span className="font-mono text-[10px] text-slate-400">Shift+Enter newline</span>
        </div>

        <div className="flex items-end gap-1.5">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSubmit(e);
              }
            }}
            rows={2}
            placeholder="Minta agent audit, edit modules/*.ato, atau diagnosa DRC…"
            className="flex-1 px-2.5 py-1.5 bg-white border border-slate-200 focus:border-slate-900 focus:outline-none text-[12px] text-slate-900 placeholder:text-slate-400 resize-none leading-snug"
          />
          <button
            type="submit"
            disabled={isSending || !input.trim()}
            className="h-[50px] px-3 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-400 text-white text-[11.5px] font-medium flex items-center justify-center shrink-0 transition-colors"
            title="Send message"
          >
            {isSending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
          </button>
        </div>
      </form>
    </aside>
  );
};
