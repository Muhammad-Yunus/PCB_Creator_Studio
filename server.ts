import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createServer as createViteServer } from 'vite';
import { applyNaturalLanguageConstraintToDsl } from './shared/dslCompiler.ts';
import type { BackendCapabilities } from './shared/types.ts';
import { dbGetProject, dbInsertLog, getDb } from './server/db.ts';
import {
  PROJECTS_ROOT,
  createProject,
  createProjectZipBuffer,
  deleteProject,
  ensureInitialProjects,
  getProjectFullState,
  listProjectFiles,
  listProjectsSummary,
  readProjectFile,
  resolveProjectRenderSvg,
  runProjectBuild,
  saveProjectDsl,
  toggleProjectPinLock,
} from './server/projectStore.ts';
import { detectKiCadCli } from './server/kicadCliRunner.ts';
import { discoverKiCadLibraryDirs } from './server/kicadLibraryResolver.ts';

function commandExists(cmd: string): boolean {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function venvAtopileExists(): boolean {
  const candidates = [
    path.resolve('.venv', 'bin', 'atopile'),
    path.resolve('.venv', 'Scripts', 'atopile.exe'),
  ];
  return candidates.some((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
}

const kicadStatus = detectKiCadCli();
const kicadLibDirs = discoverKiCadLibraryDirs(kicadStatus.executable);
const capabilities: BackendCapabilities = {
  sqlite: true,
  python3: commandExists('python3'),
  kicadCli: kicadStatus.available,
  kicadVersion: kicadStatus.version,
  kicadReason: kicadStatus.reason,
  kicadSymbolDir: kicadLibDirs.symbolDir,
  kicadFootprintDir: kicadLibDirs.footprintDir,
  atopile: commandExists('atopile') || venvAtopileExists(),
  compiler: 'builtin-ir-v1',
  projectsRoot: 'projects/',
};

function asyncRoute(handler: (req: Request, res: Response) => Promise<void> | void) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(handler(req, res)).catch(next);
  };
}

async function startServer() {
  // Initialize SQLite database & seed default project folders if empty
  getDb();
  ensureInitialProjects();

  const app = express();
  app.use(express.json({ limit: '1mb' }));

  // Honest host capabilities endpoint
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      capabilities,
      projectCount: listProjectsSummary().length,
      timestamp: new Date().toISOString(),
    });
  });

  // List all projects
  app.get(
    '/api/projects',
    asyncRoute((_req, res) => {
      res.json({ projects: listProjectsSummary() });
    })
  );

  // Create new project folder + SQLite row
  app.post(
    '/api/projects',
    asyncRoute((req, res) => {
      const { slug, name, description, targetMcu, template } = req.body ?? {};
      if (!slug || typeof slug !== 'string') {
        res.status(400).json({ error: 'Field "slug" is required.' });
        return;
      }
      const state = createProject({ slug, name, description, targetMcu, template });
      res.status(201).json(state);
    })
  );

  // Load full project state from disk + SQLite
  app.get(
    '/api/projects/:slug',
    asyncRoute((req, res) => {
      const state = getProjectFullState(String(req.params.slug));
      res.json(state);
    })
  );

  // Save DSL code bi-directionally (updates <slug>.py, canvas.blocks.json, SQLite)
  app.put(
    '/api/projects/:slug/dsl',
    asyncRoute((req, res) => {
      const { dslCode, targetMcu, note } = req.body ?? {};
      if (typeof dslCode !== 'string') {
        res.status(400).json({ error: 'Field "dslCode" must be a string.' });
        return;
      }
      const state = saveProjectDsl(String(req.params.slug), dslCode, targetMcu, note);
      res.json(state);
    })
  );

  // Apply deterministic constraint optimizer command directly on persisted project
  app.post(
    '/api/projects/:slug/optimize',
    asyncRoute((req, res) => {
      const slug = String(req.params.slug);
      const { prompt } = req.body ?? {};
      if (typeof prompt !== 'string' || !prompt.trim()) {
        res.status(400).json({ error: 'Field "prompt" is required.' });
        return;
      }
      const current = getProjectFullState(slug);
      const result = applyNaturalLanguageConstraintToDsl(
        prompt,
        current.dslCode,
        slug,
        current.project.targetMcu
      );
      if (result.matched) {
        dbInsertLog(slug, 'terminal', 'success', `[Optimizer] ${result.summary}`);
        const updated = saveProjectDsl(slug, result.nextDsl, undefined, `Optimizer applied: ${prompt}`);
        res.json({ matched: true, summary: result.summary, state: updated });
      } else {
        dbInsertLog(slug, 'terminal', 'warn', `[Optimizer] Unmatched constraint: "${prompt}"`);
        res.json({ matched: false, summary: result.summary, state: getProjectFullState(slug) });
      }
    })
  );

  // Execute real 4-stage compile, placement, routing, DRC & disk artifact generation
  app.post(
    '/api/projects/:slug/build',
    asyncRoute((req, res) => {
      const state = runProjectBuild(String(req.params.slug));
      res.json(state);
    })
  );

  // Toggle pin lock in SQLite
  app.put(
    '/api/projects/:slug/pins/:pin',
    asyncRoute((req, res) => {
      const pin = Number(req.params.pin);
      const locked = Boolean(req.body?.locked);
      const state = toggleProjectPinLock(String(req.params.slug), pin, locked);
      res.json(state);
    })
  );

  // List real directory tree inside projects/<slug>/
  app.get(
    '/api/projects/:slug/files',
    asyncRoute((req, res) => {
      res.json({ files: listProjectFiles(String(req.params.slug)) });
    })
  );

  // Read single file inside projects/<slug>/ with path confinement check
  app.get(
    '/api/projects/:slug/file',
    asyncRoute((req, res) => {
      const filePath = String(req.query.path || '');
      const data = readProjectFile(String(req.params.slug), filePath);
      res.json(data);
    })
  );

  // Serve native kicad-cli rendered SVG when available on host
  app.get(
    '/api/projects/:slug/render/:kind',
    asyncRoute((req, res) => {
      const svgPath = resolveProjectRenderSvg(String(req.params.slug), String(req.params.kind));
      if (!svgPath) {
        res.status(404).json({
          error: capabilities.kicadCli
            ? 'SVG not generated yet. Click Build (Monolithic PCB) first.'
            : capabilities.kicadReason || 'Native kicad-cli is not installed in this environment.',
        });
        return;
      }
      res.setHeader('Content-Type', 'image/svg+xml');
      res.sendFile(svgPath);
    })
  );

  // Stream real .zip generated directly from disk project folder
  app.get(
    '/api/projects/:slug/export.zip',
    asyncRoute(async (req, res) => {
      const slug = String(req.params.slug);
      if (!dbGetProject(slug)) {
        res.status(404).json({ error: `Project "${slug}" not found.` });
        return;
      }
      // Ensure build folder artifacts are fresh before zipping
      runProjectBuild(slug);
      const { filename, buffer } = await createProjectZipBuffer(slug);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(buffer);
    })
  );

  // Delete project folder + SQLite cascade
  app.delete(
    '/api/projects/:slug',
    asyncRoute((req, res) => {
      deleteProject(String(req.params.slug));
      res.json({ ok: true, projects: listProjectsSummary() });
    })
  );

  // Structured API error handler
  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const msg = err instanceof Error ? err.message : 'Internal server error';
    const isClient =
      msg.includes('required') ||
      msg.includes('Invalid') ||
      msg.includes('must be') ||
      msg.includes('already exists') ||
      msg.includes('Access denied') ||
      msg.includes('Cannot delete');
    const isNotFound = msg.includes('not found');
    res.status(isNotFound ? 404 : isClient ? 400 : 500).json({ error: msg });
  });

  // Mount Vite middleware in dev, static dist in production
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const idx = path.join(distDir, 'index.html');
      if (fs.existsSync(idx)) res.sendFile(idx);
      else res.status(404).send('Build output not found. Run npm run build.');
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`PCB Creator Studio backend running on http://0.0.0.0:${port}`);
    console.log(`SQLite DB: data/pcb_studio.db | Projects root: ${PROJECTS_ROOT}`);
    console.log(`Host tools: python3=${capabilities.python3}, kicad-cli=${capabilities.kicadCli}${capabilities.kicadVersion ? ` (v${capabilities.kicadVersion})` : ''}, atopile=${capabilities.atopile}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start PCB Creator Studio server:', err);
  process.exit(1);
});
