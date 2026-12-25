import type {
  BackendCapabilities,
  ProjectFileEntry,
  ProjectFullState,
  ProjectSummary,
} from '../../shared/types.ts';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    const errMsg =
      body && typeof body === 'object' && 'error' in body
        ? String((body as { error: unknown }).error)
        : `HTTP ${res.status} ${res.statusText}`;
    throw new Error(errMsg);
  }
  return body as T;
}

export const edaApi = {
  health: () =>
    requestJson<{ ok: boolean; capabilities: BackendCapabilities; projectCount: number }>('/api/health'),

  listProjects: () => requestJson<{ projects: ProjectSummary[] }>('/api/projects'),

  getProject: (slug: string) =>
    requestJson<ProjectFullState>(`/api/projects/${encodeURIComponent(slug)}`),

  createProject: (payload: {
    slug: string;
    name: string;
    description?: string;
    targetMcu?: string;
    template: 'industrial' | 'gateway' | 'blank';
  }) =>
    requestJson<ProjectFullState>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  saveDsl: (slug: string, dslCode: string, targetMcu?: string, note?: string) =>
    requestJson<ProjectFullState>(`/api/projects/${encodeURIComponent(slug)}/dsl`, {
      method: 'PUT',
      body: JSON.stringify({ dslCode, targetMcu, note }),
    }),

  optimize: (slug: string, prompt: string) =>
    requestJson<{ matched: boolean; summary: string; state: ProjectFullState }>(
      `/api/projects/${encodeURIComponent(slug)}/optimize`,
      {
        method: 'POST',
        body: JSON.stringify({ prompt }),
      }
    ),

  buildProject: (slug: string) =>
    requestJson<ProjectFullState>(`/api/projects/${encodeURIComponent(slug)}/build`, {
      method: 'POST',
    }),

  setPinLock: (slug: string, pin: number, locked: boolean) =>
    requestJson<ProjectFullState>(`/api/projects/${encodeURIComponent(slug)}/pins/${pin}`, {
      method: 'PUT',
      body: JSON.stringify({ locked }),
    }),

  listFiles: (slug: string) =>
    requestJson<{ files: ProjectFileEntry[] }>(`/api/projects/${encodeURIComponent(slug)}/files`),

  readFile: (slug: string, filePath: string) =>
    requestJson<{ path: string; content: string; size: number }>(
      `/api/projects/${encodeURIComponent(slug)}/file?path=${encodeURIComponent(filePath)}`
    ),

  deleteProject: (slug: string) =>
    requestJson<{ ok: boolean; projects: ProjectSummary[] }>(
      `/api/projects/${encodeURIComponent(slug)}`,
      { method: 'DELETE' }
    ),

  exportZipUrl: (slug: string) => `/api/projects/${encodeURIComponent(slug)}/export.zip`,
};
