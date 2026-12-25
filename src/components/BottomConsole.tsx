import React, { useState } from 'react';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FileCode2,
  Folder,
  FolderOpen,
  Play,
  Terminal,
} from 'lucide-react';
import { edaApi } from '../api/client.ts';
import type {
  BackendCapabilities,
  BottomPanelTab,
  ConsoleLogRecord,
  PcbLayout,
  ProjectFileEntry,
} from '../../shared/types.ts';

interface BottomConsoleProps {
  projectSlug: string;
  activeTab: BottomPanelTab;
  onChangeTab: (tab: BottomPanelTab) => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  logs: ConsoleLogRecord[];
  layout: PcbLayout;
  files: ProjectFileEntry[];
  capabilities: BackendCapabilities | null;
  statusLine: string;
}

export const BottomConsole: React.FC<BottomConsoleProps> = ({
  projectSlug,
  activeTab,
  onChangeTab,
  collapsed,
  onToggleCollapse,
  logs,
  layout,
  files,
  capabilities,
  statusLine,
}) => {
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [previewContent, setPreviewContent] = useState<string>('');
  const [previewError, setPreviewError] = useState<string>('');

  const issueCount = layout.issues.filter((i) => i.severity !== 'info').length;
  const outputLogs = logs.filter((l) => l.channel === 'output');
  const termLogs = logs.filter((l) => l.channel === 'terminal');

  const openFile = async (filePath: string) => {
    setPreviewPath(filePath);
    setPreviewError('');
    try {
      const res = await edaApi.readFile(projectSlug, filePath);
      setPreviewContent(res.content);
    } catch (e) {
      setPreviewError(e instanceof Error ? e.message : 'Unable to read file.');
      setPreviewContent('');
    }
  };

  const backendStatusText = capabilities
    ? `SQLite: OK · IR (${capabilities.compiler})${
        capabilities.kicadCli
          ? ` · kicad-cli ${capabilities.kicadVersion ? `v${capabilities.kicadVersion}` : 'OK'}`
          : ' · KiCad 10: Export Mode'
      }${capabilities.atopile ? ' · atopile' : ''}`
    : 'Connecting to backend…';

  return (
    <footer className="shrink-0 bg-white border-t border-slate-200 flex flex-col z-30">
      <div className="h-9 px-3 flex items-center justify-between border-b border-slate-100 select-none">
        <div className="flex items-center gap-1 overflow-x-auto">
          {[
            { id: 'output' as BottomPanelTab, label: 'Output', icon: Play },
            { id: 'terminal' as BottomPanelTab, label: 'Terminal', icon: Terminal },
            {
              id: 'problems' as BottomPanelTab,
              label: issueCount > 0 ? `Problems (${issueCount})` : 'Problems',
              icon: AlertCircle,
            },
            { id: 'telemetry' as BottomPanelTab, label: 'Metrics', icon: Activity },
            { id: 'files' as BottomPanelTab, label: `Project Files (${files.filter((f) => f.kind === 'file').length})`, icon: FolderOpen },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  onChangeTab(tab.id);
                  if (collapsed) onToggleCollapse();
                }}
                className={`h-9 px-2.5 flex items-center gap-1.5 text-[12px] font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                  active ? 'border-slate-900 text-slate-900' : 'border-transparent text-slate-500 hover:text-slate-800'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={onToggleCollapse}
          className="h-7 w-7 flex items-center justify-center text-slate-500 hover:text-slate-900 hover:bg-slate-100"
          title={collapsed ? 'Expand console' : 'Collapse console'}
        >
          {collapsed ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
        </button>
      </div>

      {!collapsed && (
        <div className="h-36 overflow-auto eda-scroll bg-white">
          {activeTab === 'terminal' && (
            <div className="px-3.5 py-2 font-mono text-[11.5px] leading-[1.6] space-y-0.5">
              {termLogs.length === 0 ? (
                <div className="text-slate-400">No terminal logs yet for {projectSlug}.</div>
              ) : (
                termLogs.map((entry) => (
                  <div
                    key={entry.id}
                    className={
                      entry.level === 'error'
                        ? 'text-red-700'
                        : entry.level === 'warn'
                        ? 'text-amber-700'
                        : entry.level === 'success'
                        ? 'text-emerald-800'
                        : entry.level === 'cmd'
                        ? 'text-blue-700'
                        : 'text-slate-800'
                    }
                  >
                    <span className="text-slate-400 mr-2 tabular-nums">
                      [{entry.createdAt.slice(11, 19)}]
                    </span>
                    <span>{entry.message}</span>
                  </div>
                ))
              )}
            </div>
          )}

          {activeTab === 'output' && (
            <div className="px-3.5 py-2 font-mono text-[11.5px] leading-[1.6] space-y-0.5 text-slate-700">
              {outputLogs.length === 0 ? (
                <div className="text-slate-400">Click Build (Monolithic PCB) to write real artifacts to projects/{projectSlug}/build/.</div>
              ) : (
                outputLogs.map((entry) => (
                  <div key={entry.id}>
                    <span className="text-slate-400 mr-2 tabular-nums">
                      [{entry.createdAt.slice(11, 19)}]
                    </span>
                    <span>{entry.message}</span>
                  </div>
                ))
              )}
            </div>
          )}

          {activeTab === 'problems' && (
            <div className="px-3.5 py-2 space-y-1.5 text-[12px]">
              {layout.issues.length === 0 ? (
                <div className="flex items-center gap-2 text-emerald-700 py-2">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Zero DSL, ERC, or DRC diagnostics reported across {layout.metrics.totalNets} nets.</span>
                </div>
              ) : (
                layout.issues.map((issue) => (
                  <div key={issue.id} className="flex items-start gap-2 py-1 border-b border-slate-100 last:border-b-0">
                    {issue.severity === 'error' ? (
                      <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                    ) : issue.severity === 'warning' ? (
                      <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                    ) : (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="text-slate-900">
                        <span className="font-mono font-semibold text-[11px] mr-1.5 text-slate-600">
                          {issue.source}/{issue.code}
                        </span>
                        {issue.message}
                      </div>
                      {(issue.target || issue.line) && (
                        <div className="text-[11px] font-mono text-slate-400">
                          {issue.target ?? ''}
                          {issue.line ? `${issue.target ? ' · ' : ''}Line ${issue.line}` : ''}
                        </div>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {activeTab === 'telemetry' && (
            <div className="px-4 py-3 grid grid-cols-2 md:grid-cols-5 gap-4 text-[12px] tabular-nums">
              <div>
                <div className="text-[11px] text-slate-500">Nets Routed</div>
                <div className="font-mono text-[14px] font-semibold text-slate-900">
                  {layout.metrics.routedNets} / {layout.metrics.totalNets}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">Total Track Length</div>
                <div className="font-mono text-[14px] font-semibold text-slate-900">
                  {layout.metrics.totalTrackLengthMm} mm
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">Footprints / Pads</div>
                <div className="font-mono text-[14px] font-semibold text-slate-900">
                  {layout.metrics.componentCount} / {layout.metrics.totalPads}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">GND Copper Coverage</div>
                <div className="font-mono text-[14px] font-semibold text-slate-900">
                  {layout.metrics.copperCoveragePct.toFixed(1)}%
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">MCU Pins Assigned</div>
                <div className="font-mono text-[14px] font-semibold text-slate-900">
                  {layout.metrics.mcuPinsUsed} / {layout.metrics.mcuPinsTotal}
                </div>
              </div>
            </div>
          )}

          {activeTab === 'files' && (
            <div className="flex h-full overflow-hidden">
              <div className="w-72 shrink-0 border-r border-slate-200 overflow-y-auto eda-scroll py-1 bg-slate-50/50">
                <div className="px-3 py-1 text-[10.5px] font-mono text-slate-400 border-b border-slate-100">
                  projects/{projectSlug}/
                </div>
                {files.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    disabled={f.kind === 'folder'}
                    onClick={() => openFile(f.path)}
                    className={`w-full text-left px-3 py-1 text-[11.5px] font-mono flex items-center justify-between gap-2 ${
                      f.kind === 'folder'
                        ? 'text-slate-500 font-semibold cursor-default'
                        : previewPath === f.path
                        ? 'bg-blue-50 text-blue-900'
                        : 'text-slate-700 hover:bg-white'
                    }`}
                  >
                    <span className="flex items-center gap-1.5 truncate">
                      {f.kind === 'folder' ? <Folder className="w-3.5 h-3.5 text-amber-600 shrink-0" /> : <FileCode2 className="w-3.5 h-3.5 text-slate-400 shrink-0" />}
                      <span className="truncate">{f.path}</span>
                    </span>
                    {f.kind === 'file' && (
                      <span className="text-[10px] text-slate-400 tabular-nums shrink-0">{f.size} B</span>
                    )}
                  </button>
                ))}
              </div>
              <div className="flex-1 min-w-0 overflow-auto eda-scroll p-2.5 bg-white font-mono text-[11px] leading-[1.5]">
                {previewError ? (
                  <div className="text-red-700">{previewError}</div>
                ) : previewPath ? (
                  <pre className="m-0 whitespace-pre text-slate-800">{previewContent}</pre>
                ) : (
                  <div className="text-slate-400">Select any file on the left to inspect its real contents on disk.</div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Honest Status Bar */}
      <div className="h-7 px-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-4 text-[11px] text-slate-600 select-none">
        <div className="flex items-center gap-3 min-w-0 tabular-nums">
          <span className="truncate font-medium text-slate-700">{statusLine}</span>
          <span className="text-slate-300 hidden sm:inline">|</span>
          <span className="hidden sm:inline whitespace-nowrap">
            MCU Pins: <strong className="font-mono text-slate-800">{layout.metrics.mcuPinsUsed}/{layout.metrics.mcuPinsTotal}</strong>
          </span>
          <span className="hidden md:inline whitespace-nowrap">
            Copper: <strong className="font-mono text-slate-800">{layout.metrics.totalTrackLengthMm}mm</strong>
          </span>
        </div>
        <div className="whitespace-nowrap shrink-0 text-slate-500 font-mono text-[10.5px]">
          {backendStatusText}
        </div>
      </div>
    </footer>
  );
};
