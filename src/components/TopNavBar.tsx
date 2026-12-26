import React, { useState, useRef, useEffect } from 'react';
import {
  Bot,
  ChevronDown,
  Code2,
  Cpu,
  Download,
  FolderPlus,
  Hammer,
  LayoutGrid,
  Loader2,
  Table2,
  TerminalSquare,
  Trash2,
} from 'lucide-react';
import type { ProjectSummary, TopViewMode } from '../../shared/types.ts';

interface TopNavBarProps {
  projects: ProjectSummary[];
  activeSlug: string;
  onSelectProject: (slug: string) => void;
  onOpenNewProject: () => void;
  onDeleteProject: (slug: string) => void;
  targetMcu: string;
  onSelectTarget: (target: string) => void;
  viewMode: TopViewMode;
  onChangeViewMode: (mode: TopViewMode) => void;
  onGenerateCode: () => void;
  onBuildPcb: () => void;
  isBuilding: boolean;
  isSaving: boolean;
  agentOpen: boolean;
  onToggleAgent: () => void;
  onOpenExport: () => void;
}

const TARGET_OPTIONS = [
  'STM32F103C8T6 (48-Pin LQFP)',
  'STM32F103CBT6 (128KB Flash)',
  'STM32F401CCU6 (48-Pin UFQFPN)',
];

export const TopNavBar: React.FC<TopNavBarProps> = ({
  projects,
  activeSlug,
  onSelectProject,
  onOpenNewProject,
  onDeleteProject,
  targetMcu,
  onSelectTarget,
  viewMode,
  onChangeViewMode,
  onGenerateCode,
  onBuildPcb,
  isBuilding,
  isSaving,
  agentOpen,
  onToggleAgent,
  onOpenExport,
}) => {
  const [projectOpen, setProjectOpen] = useState(false);
  const [targetOpen, setTargetOpen] = useState(false);
  const projectRef = useRef<HTMLDivElement>(null);
  const targetRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (projectRef.current && !projectRef.current.contains(e.target as Node)) setProjectOpen(false);
      if (targetRef.current && !targetRef.current.contains(e.target as Node)) setTargetOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  const activeProject = projects.find((p) => p.slug === activeSlug) ?? projects[0];

  return (
    <header className="h-12 shrink-0 bg-white border-b border-slate-200 px-3 flex items-center justify-between gap-2 select-none z-40">
      {/* Left: Brand + SQLite Project Folder Selector + Target */}
      <div className="flex items-center gap-2 min-w-0">
        <div className="flex items-center gap-2 shrink-0 pr-1">
          <div className="w-7 h-7 bg-slate-900 text-white flex items-center justify-center shrink-0">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect x="4" y="4" width="8" height="8" stroke="currentColor" strokeWidth="1.5" />
              <path d="M6 1v3M10 1v3M6 12v3M10 12v3M1 6h3M1 10h3M12 6h3M12 10h3" stroke="currentColor" strokeWidth="1.3" />
              <rect x="6.5" y="6.5" width="3" height="3" fill="currentColor" />
            </svg>
          </div>
          <span className="text-[14px] font-bold tracking-tight text-slate-900 whitespace-nowrap">
            PCB Creator Studio
          </span>
        </div>

        <span className="text-slate-300 text-sm shrink-0">/</span>

        {/* Project Folder Dropdown */}
        <div className="relative" ref={projectRef}>
          <button
            type="button"
            onClick={() => setProjectOpen((v) => !v)}
            className="h-8 px-2 flex items-center gap-1.5 text-[13px] font-medium text-slate-700 hover:text-slate-900 hover:bg-slate-100 transition-colors whitespace-nowrap shrink-0"
          >
            <span className="max-w-[175px] truncate font-mono text-[12px]">
              {activeProject?.slug ?? activeSlug}
            </span>
            <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          </button>

          {projectOpen && (
            <div className="absolute left-0 top-9 w-80 bg-white border border-slate-200 shadow-lg py-1 z-50">
              <div className="px-3 py-1.5 text-[11px] font-semibold text-slate-400 border-b border-slate-100 flex items-center justify-between">
                <span>Project Folders (SQLite + Disk)</span>
                <span className="font-mono tabular-nums">{projects.length}</span>
              </div>

              <div className="max-h-64 overflow-y-auto eda-scroll">
                {projects.map((p) => (
                  <div
                    key={p.slug}
                    className={`group flex items-center justify-between gap-2 px-3 py-2 hover:bg-slate-50 transition-colors ${
                      p.slug === activeSlug ? 'bg-blue-50/70' : ''
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onSelectProject(p.slug);
                        setProjectOpen(false);
                      }}
                      className="flex-1 text-left min-w-0"
                    >
                      <div className="text-[12px] font-semibold font-mono text-slate-900 truncate">
                        {p.slug}/
                      </div>
                      <div className="text-[11px] text-slate-500 truncate">
                        {p.moduleCount} mods · {p.netCount} nets · {p.lastDrcErrors} err
                      </div>
                    </button>
                    {projects.length > 1 && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteProject(p.slug);
                          setProjectOpen(false);
                        }}
                        className="p-1 text-slate-400 hover:text-red-600 transition-colors opacity-0 group-hover:opacity-100"
                        title={`Delete folder projects/${p.slug}/`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>

              <div className="border-t border-slate-100 p-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setProjectOpen(false);
                    onOpenNewProject();
                  }}
                  className="w-full h-8 px-2.5 text-[12px] font-medium text-slate-800 bg-slate-50 hover:bg-slate-100 border border-slate-200 flex items-center justify-center gap-1.5 transition-colors"
                >
                  <FolderPlus className="w-3.5 h-3.5" />
                  <span>New Project Folder</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Target Selector */}
        <div className="relative hidden xl:block" ref={targetRef}>
          <button
            type="button"
            onClick={() => setTargetOpen((v) => !v)}
            className="h-8 px-2.5 border border-slate-200 bg-slate-50 hover:bg-slate-100 text-[12px] text-slate-700 flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
          >
            <Cpu className="w-3.5 h-3.5 text-slate-500 shrink-0" />
            <span className="font-medium text-slate-900 tabular-nums">{targetMcu}</span>
            <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          </button>
          {targetOpen && (
            <div className="absolute left-0 top-9 w-72 bg-white border border-slate-200 shadow-lg py-1 z-50">
              {TARGET_OPTIONS.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  onClick={() => {
                    onSelectTarget(opt);
                    setTargetOpen(false);
                  }}
                  className={`w-full text-left px-3 py-2 text-[12px] hover:bg-slate-50 transition-colors ${
                    opt === targetMcu ? 'bg-blue-50/70 font-semibold text-blue-900' : 'text-slate-700'
                  }`}
                >
                  {opt}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Right: Mode Switch + Actions */}
      <div className="flex items-center gap-2 shrink-0">
        {isSaving && (
          <span className="text-[11px] text-slate-400 font-mono hidden lg:inline">Saving…</span>
        )}

        <div className="flex items-center border border-slate-200 bg-slate-50 p-0.5 shrink-0">
          <button
            type="button"
            onClick={() => onChangeViewMode('design')}
            className={`h-7 px-2.5 flex items-center gap-1.5 text-[12px] font-medium transition-colors whitespace-nowrap shrink-0 ${
              viewMode === 'design' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <LayoutGrid className="w-3.5 h-3.5" />
            <span>Design</span>
          </button>
          <button
            type="button"
            onClick={() => onChangeViewMode('pin_planner')}
            className={`h-7 px-2.5 flex items-center gap-1.5 text-[12px] font-medium transition-colors whitespace-nowrap shrink-0 ${
              viewMode === 'pin_planner' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Table2 className="w-3.5 h-3.5" />
            <span>Pin Planner</span>
          </button>
          <button
            type="button"
            onClick={() => onChangeViewMode('code')}
            className={`h-7 px-2.5 flex items-center gap-1.5 text-[12px] font-medium transition-colors whitespace-nowrap shrink-0 ${
              viewMode === 'code' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <TerminalSquare className="w-3.5 h-3.5" />
            <span>Code</span>
          </button>
        </div>

        <button
          type="button"
          onClick={onGenerateCode}
          className="h-8 px-2.5 border border-slate-200 bg-white hover:bg-slate-50 text-[12px] font-medium text-slate-700 flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
        >
          <Code2 className="w-3.5 h-3.5 text-slate-500" />
          <span className="hidden lg:inline">Generate Code</span>
        </button>

        <button
          type="button"
          onClick={onBuildPcb}
          disabled={isBuilding}
          className="h-8 px-3 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-700 text-white text-[12px] font-semibold flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
        >
          {isBuilding ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Hammer className="w-3.5 h-3.5" />}
          <span>{isBuilding ? 'Building...' : 'Build (Monolithic PCB)'}</span>
        </button>

        <button
          type="button"
          onClick={onToggleAgent}
          className={`h-8 px-2.5 border text-[12px] font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
            agentOpen
              ? 'border-slate-900 bg-slate-900 text-white'
              : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
          }`}
          title="Toggle AI Hardware Agent"
        >
          <Bot className={`w-3.5 h-3.5 ${agentOpen ? 'text-white' : 'text-slate-500'}`} />
          <span className="hidden md:inline">AI Agent</span>
        </button>

        <button
          type="button"
          onClick={onOpenExport}
          className="h-8 px-2.5 border border-slate-200 bg-white hover:bg-slate-50 text-[12px] font-medium text-slate-700 flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
        >
          <Download className="w-3.5 h-3.5 text-slate-500" />
          <span className="hidden xl:inline">Export KiCad Project</span>
        </button>
      </div>
    </header>
  );
};
