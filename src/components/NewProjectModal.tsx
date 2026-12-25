import React, { useState } from 'react';
import { FolderPlus, X } from 'lucide-react';

interface NewProjectModalProps {
  onClose: () => void;
  onCreate: (payload: {
    slug: string;
    name: string;
    description: string;
    template: 'industrial' | 'gateway' | 'blank';
  }) => Promise<void>;
}

export const NewProjectModal: React.FC<NewProjectModalProps> = ({ onClose, onCreate }) => {
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [template, setTemplate] = useState<'industrial' | 'gateway' | 'blank'>('industrial');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const normalized = slug.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_');
    if (normalized.length < 2) {
      setError('Enter a project folder name (at least 2 alphanumeric characters).');
      return;
    }
    setSubmitting(true);
    try {
      await onCreate({
        slug: normalized,
        name: name.trim() || normalized,
        description: description.trim(),
        template,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create project folder.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/35 flex items-center justify-center p-4" onClick={onClose}>
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md bg-white border border-slate-300 shadow-xl"
      >
        <div className="h-11 px-4 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
          <div className="flex items-center gap-2 text-[13px] font-semibold text-slate-900">
            <FolderPlus className="w-4 h-4" />
            <span>New KiCad Project Folder</span>
          </div>
          <button type="button" onClick={onClose} className="text-slate-500 hover:text-slate-900">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-3 text-[12px]">
          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">Folder Name (slug)</label>
            <input
              type="text"
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              placeholder="e.g. motor_driver_rev2"
              className="w-full h-8 px-2.5 border border-slate-200 font-mono text-[12px] focus:border-blue-500 focus:outline-none"
              autoFocus
            />
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">Display Title</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Motor Driver Rev 2"
              className="w-full h-8 px-2.5 border border-slate-200 text-[12px] focus:border-blue-500 focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">Starting Template</label>
            <select
              value={template}
              onChange={(e) => setTemplate(e.target.value as 'industrial' | 'gateway' | 'blank')}
              className="w-full h-8 px-2 border border-slate-200 bg-white text-[12px]"
            >
              <option value="industrial">STM32F103 Industrial Controller (5 modules)</option>
              <option value="gateway">Ethernet-to-RS485 + BME280 Gateway</option>
              <option value="blank">Minimal Core (STM32 + 24V Power)</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">Notes (optional)</label>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Short board description"
              className="w-full h-8 px-2.5 border border-slate-200 text-[12px] focus:border-blue-500 focus:outline-none"
            />
          </div>

          {error && (
            <div className="p-2 bg-red-50 border border-red-200 text-red-700 text-[11.5px]">
              {error}
            </div>
          )}
        </div>

        <div className="h-12 px-4 border-t border-slate-200 bg-slate-50 flex items-center justify-end gap-2">
          <button type="button" onClick={onClose} className="h-8 px-3 border border-slate-200 bg-white text-[12px] text-slate-700 hover:bg-slate-100">
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="h-8 px-3.5 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-500 text-white text-[12px] font-semibold"
          >
            {submitting ? 'Creating…' : 'Create Project'}
          </button>
        </div>
      </form>
    </div>
  );
};
