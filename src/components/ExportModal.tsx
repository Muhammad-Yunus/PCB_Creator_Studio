import React, { useEffect, useState } from 'react';
import { Download, FileCode2, FolderArchive, Loader2, X } from 'lucide-react';
import { edaApi } from '../api/client.ts';
import type { ProjectFileEntry } from '../../shared/types.ts';

interface ExportModalProps {
  projectSlug: string;
  files: ProjectFileEntry[];
  onClose: () => void;
  onExported: (message: string) => void;
}

export const ExportModal: React.FC<ExportModalProps> = ({
  projectSlug,
  files,
  onClose,
  onExported,
}) => {
  const realFiles = files.filter((f) => f.kind === 'file');
  const [selectedPath, setSelectedPath] = useState<string>(
    realFiles.find((f) => f.path.endsWith('.kicad_pcb'))?.path ?? realFiles[0]?.path ?? ''
  );
  const [content, setContent] = useState('');
  const [loadingFile, setLoadingFile] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!selectedPath) return;
    let active = true;
    setLoadingFile(true);
    setError('');
    edaApi
      .readFile(projectSlug, selectedPath)
      .then((res) => {
        if (active) setContent(res.content);
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : 'Failed to load file.');
      })
      .finally(() => {
        if (active) setLoadingFile(false);
      });
    return () => {
      active = false;
    };
  }, [projectSlug, selectedPath]);

  const handleDownloadSingle = () => {
    if (!selectedPath || !content) return;
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = selectedPath.split('/').pop() || selectedPath;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    onExported(`Downloaded ${selectedPath} from projects/${projectSlug}/.`);
  };

  const handleDownloadZip = () => {
    const a = document.createElement('a');
    a.href = edaApi.exportZipUrl(projectSlug);
    a.download = `${projectSlug}_kicad_project.zip`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    onExported(`Exported real disk folder projects/${projectSlug}/ as ZIP.`);
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/35 flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="w-full max-w-4xl h-[560px] bg-white border border-slate-300 shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="h-12 px-4 border-b border-slate-200 flex items-center justify-between shrink-0 bg-slate-50">
          <div>
            <h2 className="text-[14px] font-semibold text-slate-900">Export KiCad Project Folder</h2>
            <p className="text-[11px] text-slate-500 font-mono">
              projects/{projectSlug}/ · {realFiles.length} real files on disk
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="h-7 w-7 flex items-center justify-center text-slate-500 hover:text-slate-900 hover:bg-slate-200/70"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 flex overflow-hidden">
          <div className="w-72 shrink-0 border-r border-slate-200 bg-slate-50/60 overflow-y-auto eda-scroll">
            {realFiles.map((file) => (
              <button
                key={file.path}
                type="button"
                onClick={() => setSelectedPath(file.path)}
                className={`w-full text-left px-3 py-2 border-b border-slate-100 flex items-center justify-between gap-2 ${
                  file.path === selectedPath ? 'bg-white text-slate-900 font-semibold' : 'text-slate-700 hover:bg-white/70'
                }`}
              >
                <span className="flex items-center gap-1.5 text-[11.5px] font-mono truncate">
                  <FileCode2 className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span className="truncate">{file.path}</span>
                </span>
                <span className="text-[10px] text-slate-400 tabular-nums shrink-0">{file.size} B</span>
              </button>
            ))}
          </div>

          <div className="flex-1 min-w-0 flex flex-col overflow-hidden bg-white">
            <div className="h-9 px-3 border-b border-slate-200 flex items-center justify-between text-[11.5px] shrink-0">
              <span className="font-mono font-semibold text-slate-800 truncate">{selectedPath}</span>
              <button
                type="button"
                onClick={handleDownloadSingle}
                disabled={loadingFile || !content}
                className="h-6 px-2 border border-slate-200 hover:border-slate-400 disabled:opacity-50 text-[11px] font-medium text-slate-700 flex items-center gap-1 shrink-0"
              >
                <Download className="w-3 h-3" />
                <span>Download File</span>
              </button>
            </div>
            <div className="flex-1 overflow-auto eda-scroll p-3 bg-slate-50/40">
              {loadingFile ? (
                <div className="flex items-center gap-2 text-[12px] text-slate-500">
                  <Loader2 className="w-4 h-4 animate-spin" /> Reading from disk…
                </div>
              ) : error ? (
                <div className="text-[12px] text-red-700">{error}</div>
              ) : (
                <pre className="font-mono text-[11.5px] leading-[1.55] text-slate-800 m-0 whitespace-pre">
                  {content}
                </pre>
              )}
            </div>
          </div>
        </div>

        <div className="h-12 px-4 border-t border-slate-200 bg-white flex items-center justify-between shrink-0">
          <span className="text-[11px] text-slate-500">
            ZIP downloads fresh built artifacts directly from Express server disk storage.
          </span>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} className="h-8 px-3 border border-slate-200 text-[12px] font-medium text-slate-700 hover:bg-slate-50">
              Close
            </button>
            <button
              type="button"
              onClick={handleDownloadZip}
              className="h-8 px-3.5 bg-slate-900 hover:bg-slate-800 text-white text-[12px] font-semibold flex items-center gap-1.5"
            >
              <FolderArchive className="w-3.5 h-3.5" />
              <span>Download .ZIP Folder</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
