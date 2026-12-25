import React, { useState } from 'react';
import { Code2, Download, Eye, Layers } from 'lucide-react';

interface SchematicViewerProps {
  projectSlug: string;
  schContent: string;
  nativeSvgAvailable?: boolean;
  renderVersion?: string | number;
  onOpenExport?: () => void;
}

/**
 * Honest KiCad 10 Schematic Viewer.
 * Displays ONLY the real native SVG rendered by host `kicad-cli` when installed.
 * When `kicad-cli` is unavailable, shows a clean blank state instead of a synthetic preview.
 */
export const SchematicViewer: React.FC<SchematicViewerProps> = ({
  projectSlug,
  schContent,
  nativeSvgAvailable = false,
  renderVersion = '0',
  onOpenExport,
}) => {
  const [showSource, setShowSource] = useState(false);

  return (
    <div className="relative flex flex-col h-full w-full overflow-hidden bg-white select-none">
      {/* Minimal Toolbar */}
      <div className="h-9 shrink-0 px-3 bg-white border-b border-slate-200 flex items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-1.5">
          <Layers className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          <button
            type="button"
            onClick={() => setShowSource(false)}
            className={`h-6 px-2 border font-medium whitespace-nowrap flex items-center gap-1 ${
              !showSource
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-600 border-slate-200 hover:border-slate-400'
            }`}
          >
            <Eye className="w-3 h-3" />
            <span>KiCad 10 Render</span>
          </button>
          <button
            type="button"
            onClick={() => setShowSource(true)}
            className={`h-6 px-2 border font-medium whitespace-nowrap flex items-center gap-1 ${
              showSource
                ? 'bg-blue-700 text-white border-blue-700'
                : 'bg-white text-slate-600 border-slate-200 hover:border-slate-400'
            }`}
          >
            <Code2 className="w-3 h-3" />
            <span>.kicad_sch</span>
          </button>
        </div>

        <span className="font-mono text-[10.5px] text-slate-400 whitespace-nowrap hidden sm:inline">
          {nativeSvgAvailable ? 'kicad-cli SVG' : 'No KiCad render'}
        </span>
      </div>

      {/* Content */}
      {showSource ? (
        <div className="flex-1 overflow-auto bg-white p-3 font-mono text-[11px] leading-[1.5] eda-scroll select-text">
          <pre className="m-0 whitespace-pre text-slate-800">{schContent}</pre>
        </div>
      ) : nativeSvgAvailable ? (
        <div className="flex-1 overflow-auto bg-white flex items-center justify-center p-3 eda-scroll">
          <img
            src={`/api/projects/${encodeURIComponent(projectSlug)}/render/schematic.svg?v=${encodeURIComponent(String(renderVersion))}`}
            alt={`${projectSlug} KiCad 10 schematic render`}
            className="max-w-full max-h-full object-contain border border-slate-200"
          />
        </div>
      ) : (
        <div className="flex-1 bg-white flex flex-col items-center justify-center p-8 text-center">
          <p className="text-[13px] font-medium text-slate-700">
            No KiCad schematic render available
          </p>
          <p className="mt-1.5 text-[12px] text-slate-500 max-w-sm leading-relaxed">
            <span className="font-mono">kicad-cli</span> (KiCad 10) is not installed in this
            environment. Run locally with KiCad 10 installed (<span className="font-mono">scripts/install.sh</span>{' '}
            or <span className="font-mono">scripts\install.bat</span>) to render the real schematic,
            or export the <span className="font-mono">.kicad_sch</span> file to open directly in KiCad 10.
          </p>
          <div className="mt-4 flex items-center gap-2">
            {onOpenExport && (
              <button
                type="button"
                onClick={onOpenExport}
                className="h-7 px-3 border border-slate-300 bg-white hover:bg-slate-50 text-[11.5px] font-medium text-slate-800 flex items-center gap-1.5"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export KiCad Project</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowSource(true)}
              className="h-7 px-3 border border-slate-200 bg-slate-50 hover:bg-slate-100 text-[11.5px] font-medium text-slate-700"
            >
              Inspect .kicad_sch Source
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
