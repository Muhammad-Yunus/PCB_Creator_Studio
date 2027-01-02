import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createServer as createViteServer } from 'vite';
import { applyNaturalLanguageConstraintToDsl } from './shared/dslCompiler.ts';
import { solveConstraintsFromIR } from './shared/constraintSolver.ts';
import type {
  AgentAppliedAction,
  AgentLoopResponse,
  AgentLoopStepResult,
  AgentResponse,
  BackendCapabilities,
} from './shared/types.ts';
import {
  AiAgentError,
  extractDatasheetToAtoModule,
  isAiAgentConfigured,
  runHardwareAgent,
} from './server/aiAgent.ts';
import { detectAtopileCli } from './server/atopileRunner.ts';
import { dbGetProject, dbInsertLog, getDb } from './server/db.ts';
import {
  PROJECTS_ROOT,
  addAtopilePackage,
  createProject,
  createProjectZipBuffer,
  deleteProject,
  ensureInitialProjects,
  getProjectFullState,
  listProjectFiles,
  listProjectsSummary,
  readProjectFile,
  resyncAtopileFromCanvas,
  resolveProjectRenderSvg,
  runProjectAtoBuild,
  runProjectBuild,
  saveProjectAtoFile,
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

const initialKicadStatus = detectKiCadCli();
const initialKicadLibDirs = discoverKiCadLibraryDirs(initialKicadStatus.executable);
const python3Available = commandExists('python3');

function getCapabilities(): BackendCapabilities {
  const ato = detectAtopileCli();
  return {
    sqlite: true,
    python3: python3Available,
    kicadCli: initialKicadStatus.available,
    kicadVersion: initialKicadStatus.version,
    kicadReason: initialKicadStatus.reason,
    kicadSymbolDir: initialKicadLibDirs.symbolDir,
    kicadFootprintDir: initialKicadLibDirs.footprintDir,
    atopile: ato.available,
    atopileVersion: ato.version,
    atopileExecutable: ato.executable,
    atopileReason: ato.reason,
    aiAgentReady: isAiAgentConfigured(),
    compiler: 'atopile-ir-v1',
    projectsRoot: 'projects/',
  };
}

const capabilities: BackendCapabilities = getCapabilities();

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
      capabilities: getCapabilities(),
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

  // Save a single editable atopile file (ato.yaml, main.ato, or modules/<name>.ato)
  app.put(
    '/api/projects/:slug/ato-file',
    asyncRoute((req, res) => {
      const { path: relPath, content } = req.body ?? {};
      if (typeof relPath !== 'string' || typeof content !== 'string') {
        res.status(400).json({ error: 'Fields "path" and "content" must be strings.' });
        return;
      }
      const result = saveProjectAtoFile(String(req.params.slug), relPath, content);
      res.json(result);
    })
  );

  // Run real host `ato build` inside projects/<slug>/ (honestly reports missing CLI)
  app.post(
    '/api/projects/:slug/ato-build',
    asyncRoute((req, res) => {
      const target = typeof req.body?.target === 'string' ? req.body.target : 'default';
      const result = runProjectAtoBuild(String(req.params.slug), target);
      res.json(result);
    })
  );

  // Explicit force re-sync of ato.yaml/main.ato/modules/*.ato from <slug>.py canvas IR
  app.post(
    '/api/projects/:slug/ato-resync',
    asyncRoute((req, res) => {
      const state = resyncAtopileFromCanvas(String(req.params.slug));
      res.json(state);
    })
  );

  // Built-in Gemini AI Hardware Agent (server-side @google/genai Interactions API)
  app.post(
    '/api/projects/:slug/agent',
    asyncRoute(async (req, res) => {
      const slug = String(req.params.slug);
      const { message, history, autoApply } = req.body ?? {};
      if (typeof message !== 'string' || !message.trim()) {
        res.status(400).json({ error: 'Field "message" is required.' });
        return;
      }

      const current = getProjectFullState(slug);
      const constraintReport = solveConstraintsFromIR(current.compiled, current.pcbLayout);
      const agentOut = await runHardwareAgent({
        slug,
        message,
        history: Array.isArray(history) ? history : [],
        dslCode: current.dslCode,
        compiled: current.compiled,
        pcbLayout: current.pcbLayout,
        atopileFiles: current.atopileFiles,
        atopileStatus: current.atopileStatus,
        kicadStatus: current.kicadStatus,
        constraintReport,
      });

      const appliedActions: AgentAppliedAction[] = [];
      let updatedState = current;
      const shouldApply = Boolean(autoApply);

      if (shouldApply && agentOut.actions.length > 0) {
        for (const act of agentOut.actions) {
          try {
            if (act.type === 'update_ato_file' && act.path && act.content) {
              const saved = saveProjectAtoFile(
                slug,
                act.path,
                act.content,
                `[AI Agent] Updated ${act.path}: ${act.reason}`
              );
              updatedState = saved.state;
              appliedActions.push({
                type: act.type,
                path: act.path,
                applied: true,
                detail: `Saved ${act.path}${
                  saved.issues.length > 0 ? ` (${saved.issues.length} syntax note(s))` : ''
                }`,
              });
            } else if (act.type === 'update_dsl' && act.content) {
              updatedState = saveProjectDsl(
                slug,
                act.content,
                undefined,
                `[AI Agent] Updated ${slug}.py: ${act.reason}`
              );
              appliedActions.push({
                type: act.type,
                path: `${slug}.py`,
                applied: true,
                detail: `Updated ${slug}.py and re-synced .ato project`,
              });
            } else if (act.type === 'run_ato_build') {
              const resAto = runProjectAtoBuild(slug, 'default');
              updatedState = resAto.state;
              appliedActions.push({
                type: act.type,
                applied: resAto.atopileStatus.status !== 'missing_cli',
                detail:
                  resAto.atopileStatus.status === 'missing_cli'
                    ? 'Host `ato` CLI not installed; skipped execution'
                    : `ato build ${resAto.atopileStatus.status.toUpperCase()}`,
              });
            } else if (act.type === 'run_build') {
              updatedState = runProjectBuild(slug);
              appliedActions.push({
                type: act.type,
                applied: true,
                detail:
                  updatedState.kicadStatus.errors.length > 0
                    ? `KiCad build blocked (${updatedState.kicadStatus.errors.length} error(s))`
                    : 'KiCad build completed',
              });
            }
          } catch (actErr) {
            appliedActions.push({
              type: act.type,
              path: act.path,
              applied: false,
              detail: actErr instanceof Error ? actErr.message : 'Action failed',
            });
          }
        }
      }

      dbInsertLog(
        slug,
        'terminal',
        'info',
        `[AI Agent] ${agentOut.summary}${
          appliedActions.length > 0
            ? ` (${appliedActions.filter((a) => a.applied).length}/${appliedActions.length} action(s) applied)`
            : ''
        }`
      );

      const response: AgentResponse = {
        reply: agentOut.reply,
        summary: agentOut.summary,
        proposedActions: agentOut.actions,
        appliedActions,
        state: appliedActions.some((a) => a.applied) ? updatedState : undefined,
        model: agentOut.model,
      };
      res.json(response);
    })
  );

  // Host `ato add <package>` manager route (strict package allowlist, non-shell exec)
  app.post(
    '/api/projects/:slug/ato-add',
    asyncRoute((req, res) => {
      const packageSpec = String(req.body?.packageSpec || '').trim();
      if (!packageSpec) {
        res.status(400).json({ error: 'Field "packageSpec" is required.' });
        return;
      }
      try {
        const out = addAtopilePackage(String(req.params.slug), packageSpec);
        res.json(out);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Invalid atopile package name.';
        res.status(400).json({ error: msg });
      }
    })
  );

  // Multimodal PDF Datasheet Reader (scoped 15MB JSON limit ONLY for this route)
  app.post(
    '/api/projects/:slug/datasheet',
    express.json({ limit: '15mb' }),
    asyncRoute(async (req, res) => {
      const slug = String(req.params.slug);
      if (!dbGetProject(slug)) {
        res.status(404).json({ error: `Project "${slug}" not found.` });
        return;
      }
      const { base64Pdf, filename, note } = req.body ?? {};
      if (typeof base64Pdf !== 'string' || !base64Pdf.trim()) {
        res.status(400).json({ error: 'Field "base64Pdf" is required.' });
        return;
      }
      const extracted = await extractDatasheetToAtoModule({
        base64Pdf,
        filename: typeof filename === 'string' ? filename : 'datasheet.pdf',
        userNote: typeof note === 'string' ? note : undefined,
      });
      dbInsertLog(
        slug,
        'terminal',
        'success',
        `[Datasheet] Extracted ${extracted.partName} (${extracted.pins.length} pins, ${extracted.requiredParts.length} support parts) -> ${extracted.suggestedAtoPath}`
      );
      res.json(extracted);
    })
  );

  // Multi-step Agentic DRC & Constraint Auto-Fix Loop (bounded max 3 steps)
  app.post(
    '/api/projects/:slug/agent-loop',
    asyncRoute(async (req, res) => {
      const slug = String(req.params.slug);
      const goal =
        typeof req.body?.goal === 'string' && req.body.goal.trim()
          ? req.body.goal.trim().slice(0, 600)
          : 'Diagnose and fix the highest-priority constraint, .ato syntax, voltage compatibility, or PCB layout issues.';
      const MAX_STEPS = 3;
      const steps: AgentLoopStepResult[] = [];
      let stoppedReason: AgentLoopResponse['stoppedReason'] = 'max_steps';
      let lastModel = 'gemini-helium';

      const countIssues = (s: ReturnType<typeof getProjectFullState>) => {
        const rep = solveConstraintsFromIR(s.compiled, s.pcbLayout);
        const atoErrs = s.atopileStatus.issues.filter((i) => i.severity === 'error').length;
        return {
          rep,
          errors: rep.failCount + s.kicadStatus.errors.length + atoErrs,
          warnings: rep.warningCount,
        };
      };

      let state = getProjectFullState(slug);

      for (let step = 1; step <= MAX_STEPS; step++) {
        const before = countIssues(state);
        if (before.errors === 0 && step === 1 && before.warnings === 0) {
          stoppedReason = 'clean';
          break;
        }

        const out = await runHardwareAgent({
          slug,
          message: `[AUTO-FIX STEP ${step}/${MAX_STEPS}] Goal: ${goal}\nFocus on fixing the highest-priority remaining errors/warnings with minimal, valid edits. If no automatic edit can safely fix remaining items, return actions: [] and explain honestly.`,
          history: steps.map((st) => ({
            role: 'assistant' as const,
            text: `Step ${st.step}: ${st.summary} (err ${st.errorsBefore}->${st.errorsAfter})`,
          })),
          dslCode: state.dslCode,
          compiled: state.compiled,
          pcbLayout: state.pcbLayout,
          atopileFiles: state.atopileFiles,
          atopileStatus: state.atopileStatus,
          kicadStatus: state.kicadStatus,
          constraintReport: before.rep,
        });
        lastModel = out.model;

        const applied: AgentAppliedAction[] = [];
        for (const act of out.actions) {
          try {
            if (act.type === 'update_ato_file' && act.path && act.content) {
              const saved = saveProjectAtoFile(
                slug,
                act.path,
                act.content,
                `[Auto-Fix #${step}] Updated ${act.path}: ${act.reason}`
              );
              state = saved.state;
              applied.push({
                type: act.type,
                path: act.path,
                applied: true,
                detail: `Saved ${act.path}`,
              });
            } else if (act.type === 'update_dsl' && act.content) {
              state = saveProjectDsl(
                slug,
                act.content,
                undefined,
                `[Auto-Fix #${step}] Updated ${slug}.py: ${act.reason}`
              );
              applied.push({
                type: act.type,
                path: `${slug}.py`,
                applied: true,
                detail: `Updated ${slug}.py & re-synced .ato`,
              });
            } else if (act.type === 'run_ato_build') {
              const r = runProjectAtoBuild(slug, 'default');
              state = r.state;
              applied.push({
                type: act.type,
                applied: r.atopileStatus.status !== 'missing_cli',
                detail:
                  r.atopileStatus.status === 'missing_cli'
                    ? 'Host `ato` CLI missing; skipped'
                    : `ato build ${r.atopileStatus.status.toUpperCase()}`,
              });
            } else if (act.type === 'run_build') {
              state = runProjectBuild(slug);
              applied.push({
                type: act.type,
                applied: true,
                detail: 'KiCad build refreshed',
              });
            }
          } catch (e) {
            applied.push({
              type: act.type,
              path: act.path,
              applied: false,
              detail: e instanceof Error ? e.message : 'Action failed',
            });
          }
        }

        const after = countIssues(state);
        steps.push({
          step,
          errorsBefore: before.errors,
          warningsBefore: before.warnings,
          errorsAfter: after.errors,
          warningsAfter: after.warnings,
          summary: out.summary,
          actions: applied,
        });

        if (applied.filter((a) => a.applied).length === 0) {
          stoppedReason = 'no_actions';
          break;
        }
        if (after.errors === 0) {
          stoppedReason = 'clean';
          break;
        }
      }

      const finalCount = countIssues(state);
      dbInsertLog(
        slug,
        'terminal',
        finalCount.errors === 0 ? 'success' : 'info',
        `[Auto-Fix Loop] Finished (${stoppedReason}) after ${steps.length} step(s): ${finalCount.errors} error(s), ${finalCount.warnings} warning(s).`
      );

      const response: AgentLoopResponse = {
        stoppedReason,
        steps,
        finalErrors: finalCount.errors,
        finalWarnings: finalCount.warnings,
        state,
        model: lastModel,
      };
      res.json(response);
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
    if (err instanceof AiAgentError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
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

  const parseCliFlag = (flag: string): string | undefined => {
    const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
    if (eq) return eq.slice(flag.length + 1);
    const idx = process.argv.indexOf(flag);
    return idx !== -1 ? process.argv[idx + 1] : undefined;
  };
  const cliPort = Number(parseCliFlag('--port'));
  const port =
    Number.isInteger(cliPort) && cliPort > 0 && cliPort <= 65535
      ? cliPort
      : Number(process.env.PORT) || 3001;
  const host = parseCliFlag('--host') || '0.0.0.0';
  app.listen(port, host, () => {
    console.log(`PCB Creator Studio backend running on http://${host}:${port}`);
    console.log(`SQLite DB: data/pcb_studio.db | Projects root: ${PROJECTS_ROOT}`);
    console.log(`Host tools: python3=${capabilities.python3}, kicad-cli=${capabilities.kicadCli}${capabilities.kicadVersion ? ` (v${capabilities.kicadVersion})` : ''}, atopile=${capabilities.atopile}${capabilities.atopileVersion ? ` (v${capabilities.atopileVersion})` : ''}, aiAgent=${isAiAgentConfigured()}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start PCB Creator Studio server:', err);
  process.exit(1);
});
