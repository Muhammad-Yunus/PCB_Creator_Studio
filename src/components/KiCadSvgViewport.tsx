import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  RotateCcw,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';

export const MIN_ZOOM = 0.5;
export const MAX_ZOOM = 8;
const ZOOM_STEP = 1.25;
const PAN_STEP_PX = 90;

export function clampZoom(z: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(z.toFixed(3))));
}

/**
 * Copies text reliably on HTTPS and plain HTTP (e.g. local Debian/LAN dev URLs).
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below when Clipboard API is blocked or unavailable over HTTP
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

interface UseViewportResult {
  zoom: number;
  pan: { x: number; y: number };
  isDragging: boolean;
  containerRef: (node: HTMLDivElement | null) => void;
  zoomIn: () => void;
  zoomOut: () => void;
  panLeft: () => void;
  panRight: () => void;
  resetView: () => void;
  pointerHandlers: {
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
    onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => void;
    onPointerUp: (e: React.PointerEvent<HTMLDivElement>) => void;
    onPointerCancel: (e: React.PointerEvent<HTMLDivElement>) => void;
    onDoubleClick: () => void;
  };
}

export function useSvgViewport(resetKey: string): UseViewportResult {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null);
  const dragOriginRef = useRef<{ pointerX: number; pointerY: number; panX: number; panY: number } | null>(null);

  const containerRef = useCallback((node: HTMLDivElement | null) => {
    setContainerEl(node);
  }, []);

  useEffect(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, [resetKey]);

  const zoomIn = useCallback(() => {
    setZoom((z) => clampZoom(z * ZOOM_STEP));
  }, []);

  const zoomOut = useCallback(() => {
    setZoom((z) => clampZoom(z / ZOOM_STEP));
  }, []);

  // Panning "left" moves the view window toward the left side of the board/schematic (+X content shift).
  const panLeft = useCallback(() => {
    setPan((p) => ({ ...p, x: p.x + PAN_STEP_PX }));
  }, []);

  const panRight = useCallback(() => {
    setPan((p) => ({ ...p, x: p.x - PAN_STEP_PX }));
  }, []);

  const resetView = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  useEffect(() => {
    if (!containerEl) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      setZoom((prevZoom) => {
        const nextZoom = clampZoom(prevZoom * factor);
        if (nextZoom === prevZoom) return prevZoom;
        const rect = containerEl.getBoundingClientRect();
        const cursorX = e.clientX - rect.left - rect.width / 2;
        const cursorY = e.clientY - rect.top - rect.height / 2;
        const ratio = nextZoom / prevZoom;
        setPan((prevPan) => ({
          x: Math.round((cursorX - (cursorX - prevPan.x) * ratio) * 10) / 10,
          y: Math.round((cursorY - (cursorY - prevPan.y) * ratio) * 10) / 10,
        }));
        return nextZoom;
      });
    };
    containerEl.addEventListener('wheel', onWheel, { passive: false });
    return () => containerEl.removeEventListener('wheel', onWheel);
  }, [containerEl]);

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      dragOriginRef.current = {
        pointerX: e.clientX,
        pointerY: e.clientY,
        panX: pan.x,
        panY: pan.y,
      };
      setIsDragging(true);
    },
    [pan.x, pan.y]
  );

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin) return;
    setPan({
      x: origin.panX + (e.clientX - origin.pointerX),
      y: origin.panY + (e.clientY - origin.pointerY),
    });
  }, []);

  const endDrag = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (dragOriginRef.current) {
      dragOriginRef.current = null;
      setIsDragging(false);
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore if already released
      }
    }
  }, []);

  return {
    zoom,
    pan,
    isDragging,
    containerRef,
    zoomIn,
    zoomOut,
    panLeft,
    panRight,
    resetView,
    pointerHandlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
      onDoubleClick: resetView,
    },
  };
}

interface ViewportControlsProps {
  zoom: number;
  onPanLeft: () => void;
  onPanRight: () => void;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onReset: () => void;
}

export const ViewportControls: React.FC<ViewportControlsProps> = ({
  zoom,
  onPanLeft,
  onPanRight,
  onZoomOut,
  onZoomIn,
  onReset,
}) => (
  <div className="flex items-center gap-0.5">
    <button
      type="button"
      onClick={onPanLeft}
      title="Pan Left"
      aria-label="Pan Left"
      className="h-6 w-6 border border-slate-200 bg-white text-slate-600 hover:border-slate-400 hover:text-slate-900 flex items-center justify-center"
    >
      <ChevronLeft className="w-3.5 h-3.5" />
    </button>
    <button
      type="button"
      onClick={onPanRight}
      title="Pan Right"
      aria-label="Pan Right"
      className="h-6 w-6 border border-slate-200 bg-white text-slate-600 hover:border-slate-400 hover:text-slate-900 flex items-center justify-center"
    >
      <ChevronRight className="w-3.5 h-3.5" />
    </button>
    <button
      type="button"
      onClick={onZoomOut}
      disabled={zoom <= MIN_ZOOM}
      title="Zoom Out"
      aria-label="Zoom Out"
      className="h-6 w-6 border border-slate-200 bg-white text-slate-600 hover:border-slate-400 hover:text-slate-900 disabled:text-slate-300 disabled:hover:border-slate-200 disabled:cursor-not-allowed flex items-center justify-center"
    >
      <ZoomOut className="w-3 h-3" />
    </button>
    <button
      type="button"
      onClick={onReset}
      title="Reset zoom & pan (100%)"
      aria-label="Reset zoom"
      className="h-6 px-1.5 min-w-[42px] border border-slate-200 bg-white text-slate-700 hover:border-slate-400 font-mono text-[10px] tabular-nums"
    >
      {Math.round(zoom * 100)}%
    </button>
    <button
      type="button"
      onClick={onZoomIn}
      disabled={zoom >= MAX_ZOOM}
      title="Zoom In"
      aria-label="Zoom In"
      className="h-6 w-6 border border-slate-200 bg-white text-slate-600 hover:border-slate-400 hover:text-slate-900 disabled:text-slate-300 disabled:hover:border-slate-200 disabled:cursor-not-allowed flex items-center justify-center"
    >
      <ZoomIn className="w-3 h-3" />
    </button>
    <button
      type="button"
      onClick={onReset}
      title="Reset View"
      aria-label="Reset View"
      className="h-6 w-6 border border-slate-200 bg-white text-slate-600 hover:border-slate-400 hover:text-slate-900 flex items-center justify-center"
    >
      <RotateCcw className="w-3 h-3" />
    </button>
  </div>
);

interface CopyButtonProps {
  text: string | null;
  label: string;
}

export const CopyToClipboardButton: React.FC<CopyButtonProps> = ({ text, label }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (!text) return;
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      disabled={!text}
      title={text ? label : 'Nothing to copy yet'}
      aria-label={label}
      className={`h-6 px-2 border font-medium whitespace-nowrap flex items-center gap-1 transition-colors ${
        copied
          ? 'bg-emerald-50 text-emerald-700 border-emerald-300'
          : text
          ? 'bg-white text-slate-600 border-slate-200 hover:border-slate-400 hover:text-slate-900'
          : 'bg-slate-50 text-slate-400 border-slate-200 cursor-not-allowed'
      }`}
    >
      {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
      <span>{copied ? 'Copied' : 'Copy'}</span>
    </button>
  );
};
