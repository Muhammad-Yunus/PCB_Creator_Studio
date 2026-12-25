import React, { useMemo, useState } from 'react';
import { AlertCircle, Code2, Eye, Layers } from 'lucide-react';
import type { KiCadBuildStatus } from '../../shared/types.ts';
import {
  CopyToClipboardButton,
  ViewportControls,
  useSvgViewport,
} from './KiCadSvgViewport.tsx';

interface LivePcbViewerProps {
  projectSlug: string;
  kicadStatus: KiCadBuildStatus;
  renderVersion?: string | number;
}

/**
 * Strict KiCad PCB Viewer — zero fake renders, zero silent fallbacks.
 * Shows explicit validation errors when any symbol, footprint, pad, or kicad-cli step fails.
 * Renders SVG only when a real validated `.kicad_pcb` was exported by host `kicad-cli`.
 */
export const LivePcbViewer: React.FC<LivePcbViewerProps> = ({
  projectSlug,
  kicadStatus,
  renderVersion = '0',
}) => {
  const [showSource, setShowSource] = useState(false);
  const { errors, pcbSvgAvailable, pcbSource, symbolDir, footprintDir } = kicadStatus;
  const hasErrors = errors.length > 0;
  const showInteractiveSvg = !showSource && !hasErrors && pcbSvgAvailable;

  const viewport = useSvgViewport(projectSlug);

  const copyPayload = useMemo(() => {
    if (pcbSource) return pcbSource;
    if (hasErrors) {
      return [
        `project: ${projectSlug}`,
        `symbolDir: ${symbolDir ?? 'NOT FOUND'}`,
        `footprintDir: ${footprintDir ?? 'NOT FOUND'}`,
        ...errors.map(
          (e) =>
            `${e.code}${e.module ? ` (${e.module})` : ''}${e.target ? ` · ${e.target}` : ''}: ${e.message}${e.hint ? `\n  ${e.hint}` : ''}`
        ),
      ].join('\n');
    }
    return null;
  }, [pcbSource, hasErrors, projectSlug, symbolDir, footprintDir, errors]);

  return (
    <div className="relative flex flex-col h-full w-full overflow-hidden bg-white select-none">
      {/* Toolbar */}
      <div className="h-9 shrink-0 px-3 bg-white border-b border-slate-200 flex items-center justify-between gap-2 text-[11px] overflow-x-auto">
        <div className="flex items-center gap-1.5 shrink-0">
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
            <span>KiCad Render</span>
          </button>
          <button
            type="button"
            onClick={() => setShowSource(true)}
            disabled={!pcbSource}
            title={pcbSource ? 'Inspect validated .kicad_pcb on disk' : 'No validated .kicad_pcb exists on disk'}
            className={`h-6 px-2 border font-medium whitespace-nowrap flex items-center gap-1 ${
              showSource
                ? 'bg-blue-700 text-white border-blue-700'
                : pcbSource
                ? 'bg-white text-slate-600 border-slate-200 hover:border-slate-400'
                : 'bg-slate-50 text-slate-400 border-slate-200 cursor-not-allowed'
            }`}
          >
            <Code2 className="w-3 h-3" />
            <span>.kicad_pcb</span>
          </button>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {showInteractiveSvg && (
            <ViewportControls
              zoom={viewport.zoom}
              onPanLeft={viewport.panLeft}
              onPanRight={viewport.panRight}
              onZoomOut={viewport.zoomOut}
              onZoomIn={viewport.zoomIn}
              onReset={viewport.resetView}
            />
          )}

          <CopyToClipboardButton
            text={copyPayload}
            label={pcbSource ? 'Copy .kicad_pcb to clipboard' : 'Copy error details to clipboard'}
          />

          <span
            className={`font-mono text-[10.5px] whitespace-nowrap hidden xl:inline ${
              hasErrors ? 'text-red-700 font-semibold' : pcbSvgAvailable ? 'text-emerald-700' : 'text-slate-400'
            }`}
          >
            {hasErrors
              ? `${errors.length} error(s)`
              : pcbSvgAvailable
              ? 'Verified kicad-cli SVG'
              : 'No render'}
          </span>
        </div>
      </div>

      {/* Content */}
      {showSource && pcbSource ? (
        <div className="flex-1 overflow-auto bg-white p-3 font-mono text-[11px] leading-[1.5] eda-scroll select-text">
          <pre className="m-0 whitespace-pre text-slate-800">{pcbSource}</pre>
        </div>
      ) : hasErrors ? (
        <div className="flex-1 overflow-auto bg-white p-5 eda-scroll select-text">
          <div className="max-w-2xl border border-red-300 bg-red-50/70 p-4 space-y-3">
            <div className="flex items-start gap-2.5 text-red-800">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <div>
                {(() => {
                  const isCliFailure = errors.some((e) =>
                    e.code.startsWith('KICAD_SCH_EXPORT') ||
                    e.code.startsWith('KICAD_PCB_EXPORT') ||
                    e.code === 'KICAD_ERC_FAILED' ||
                    e.code === 'KICAD_DRC_FAILED' ||
                    e.code === 'KICAD_CLI_MISSING'
                  );
                  return (
                    <>
                      <h3 className="text-[13px] font-semibold">
                        {isCliFailure
                          ? `KiCad CLI Export / Check Failed — ${errors.length} Error(s)`
                          : `KiCad Build Blocked — ${errors.length} Library / Compatibility Error(s)`}
                      </h3>
                      <p className="text-[11.5px] text-red-700 mt-0.5">
                        {isCliFailure
                          ? 'Real KiCad libraries were checked, but kicad-cli failed to load or export the generated file below. No fallback graphics were shown.'
                          : 'No PCB or fallback footprint graphics were generated. Resolve the missing or incompatible real KiCad libraries/footprints/pads below and run Build again.'}
                      </p>
                    </>
                  );
                })()}
              </div>
            </div>

            <div className="text-[11px] font-mono text-slate-700 bg-white border border-red-200 px-3 py-2 space-y-0.5">
              <div>
                symbolDir: <strong className={symbolDir ? 'text-slate-900' : 'text-red-700'}>{symbolDir ?? 'NOT FOUND'}</strong>
              </div>
              <div>
                footprintDir: <strong className={footprintDir ? 'text-slate-900' : 'text-red-700'}>{footprintDir ?? 'NOT FOUND'}</strong>
              </div>
            </div>

            <div className="space-y-2">
              {errors.map((err, i) => (
                <div key={`${err.code}-${i}`} className="bg-white border border-red-200 p-2.5 text-[11.5px] space-y-1">
                  <div className="font-mono text-[11px] font-semibold text-red-800">
                    {err.code}
                    {err.module ? <span className="text-slate-600 font-normal"> · module: {err.module}</span> : null}
                    {err.target ? <span className="text-slate-600 font-normal"> · {err.target}</span> : null}
                  </div>
                  <div className="text-slate-800">{err.message}</div>
                  {err.hint && (
                    <div className="text-[11px] font-mono text-slate-600 bg-slate-50 border border-slate-200 px-2 py-1">
                      {err.hint}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : pcbSvgAvailable ? (
        <div
          ref={viewport.containerRef}
          {...viewport.pointerHandlers}
          className={`flex-1 overflow-hidden bg-slate-50 flex items-center justify-center p-3 touch-none ${
            viewport.isDragging ? 'cursor-grabbing' : 'cursor-grab'
          }`}
          title="Scroll to zoom · Drag to pan · Double-click to reset"
        >
          <img
            src={`/api/projects/${encodeURIComponent(projectSlug)}/render/pcb.svg?v=${encodeURIComponent(String(renderVersion))}`}
            alt={`${projectSlug} real kicad-cli PCB render`}
            draggable={false}
            className="max-w-full max-h-full object-contain bg-white border border-slate-200 origin-center transition-transform duration-75"
            style={{
              transform: `translate(${viewport.pan.x}px, ${viewport.pan.y}px) scale(${viewport.zoom})`,
              transitionProperty: viewport.isDragging ? 'none' : 'transform',
            }}
          />
        </div>
      ) : (
        <div className="flex-1 bg-white flex flex-col items-center justify-center p-8 text-center">
          <p className="text-[13px] font-medium text-slate-700">
            No KiCad PCB render available
          </p>
          <p className="mt-1.5 text-[12px] text-slate-500 max-w-sm leading-relaxed">
            Click <strong className="text-slate-700">Build (Monolithic PCB)</strong> to strictly validate
            every module against real installed KiCad symbol &amp; footprint libraries and export via{' '}
            <span className="font-mono">kicad-cli</span>.
          </p>
        </div>
      )}
    </div>
  );
};
