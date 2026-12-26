<div align="center">

# PCB Creator Studio

**Declarative module-to-monolithic PCB compiler layered on atopile & KiCad.**

Connect electronic modules visually, sync bi-directionally with declarative Python & `.ato` source code, verify electrical constraints in real time, and export production-ready KiCad projects.

[![React](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=111827)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-7.0-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Vite](https://img.shields.io/badge/Vite-8.3-646CFF?style=flat-square&logo=vite&logoColor=white)](https://vitejs.dev/)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-4.3-06B6D4?style=flat-square&logo=tailwindcss&logoColor=white)](https://tailwindcss.com/)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![SQLite](https://img.shields.io/badge/SQLite-node%3Asqlite-003B57?style=flat-square&logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html)
[![atopile](https://img.shields.io/badge/atopile-%5E0.16.0-111827?style=flat-square)](https://github.com/atopile/atopile)
[![KiCad](https://img.shields.io/badge/KiCad-9%20%7C%2010-314CB0?style=flat-square&logo=kicad&logoColor=white)](https://www.kicad.org/)
[![Gemini API](https://img.shields.io/badge/Gemini_SDK-%40google%2Fgenai-4285F4?style=flat-square&logo=google&logoColor=white)](https://ai.google.dev/)

</div>

---

## Overview

**PCB Creator Studio** brings a PSoC Creator–inspired modular block-design workflow directly on top of **atopile (`^0.16.0`)** and **KiCad 9/10**:

- **Block Design Canvas** — Drag electronic modules (`STM32F103`, `W5500`, `MAX485E`, `BME280`, `TJA1050`, `24V→3.3V` power supply, and more), wire ports interactively or auto-wire to the MCU, and cross-probe signals bi-directionally.
- **Bi-Directional DSL & `.ato` Sync** — Every visual edit syncs to `<slug>.py` and valid atopile `.ato` files (`import ... from "modules/..."`, typed bus interfaces, `assert ... within ...` tolerances). Manual, AI, and datasheet `.ato` edits are protected via `.ato_overrides.json`.
- **Constraint Solver & ERC** — Real-time checks for voltage domains, bus completeness, passives, crystals, PCB metrics, and contention diagnostics (`SPI_CS_CONFLICT`, `UART_RX_CONTENTION`).
- **Real KiCad Integration** — Resolves real `.kicad_sym` and `.pretty/*.kicad_mod` libraries, generates `.kicad_sch` and `.kicad_pcb`, renders verified SVGs via `kicad-cli`, and exports complete KiCad project archives (strict zero-silent-fallback policy).
- **Agentic Hardware Loop** — Server-side Gemini integration for datasheet PDF pin/constraint extraction, `ato add` package workflows, and a bounded 3-step automated fix loop.

---

## Screenshots

### Workspace — Block Design & Live KiCad Schematic
![PCB Creator Studio Workspace](docs/app-workspace.png)

### Verified KiCad Schematic Render
![KiCad Schematic SVG Render](docs/kicad-schematic.png)

### Monolithic PCB Layout & Copper Routing Verification
| Full Board (`kicad-cli` SVG) | Trace & Via Inspection (301% Zoom) |
| :---: | :---: |
| ![KiCad PCB Full Board](docs/kicad-pcb-board.png) | ![KiCad PCB Copper Routing Zoom](docs/kicad-pcb-routing.png) |

---

## System Architecture

```mermaid
flowchart LR
    subgraph UI["Frontend (React 19 + Vite + Tailwind v4)"]
        Canvas["Block Design Canvas\n& Pin Planner"]
        Editor["Declarative Code Editor\n(<slug>.py & .ato)"]
        Viewer["KiCad SVG Viewer\n(Schematic / PCB)"]
        Console["Bottom Console\n(Constraints / Parts / Terminal)"]
        AgentUI["Atopile Agent Panel\n(PDF Datasheet & Auto-Fix)"]
    end

    subgraph Core["Shared Compiler Core (shared/)"]
        DSL["dslCompiler.ts\n& atopileEmitter.ts"]
        Solver["constraintSolver.ts\n& pcbSolver.ts"]
        Export["kicadSexpr.ts\n& kicadExporter.ts"]
    end

    subgraph Server["Backend (Express + server.ts)"]
        API["REST API (/api/projects/*)"]
        Store["projectStore.ts\n+ .ato_overrides.json"]
        DB["db.ts\n(node:sqlite)"]
        Lib["kicadLibraryResolver.ts\n& realPcbEngine.ts"]
        Ato["atopileRunner.ts\n(ato CLI)"]
        KiCad["kicadCliRunner.ts\n(kicad-cli)"]
        AI["aiAgent.ts\n(@google/genai)"]
    end

    subgraph Disk["Project Workspace & Toolchains"]
        Files["projects/<slug>/\n(*.py, *.ato, *.kicad_*)"]
        HostTools["Host KiCad 9/10 Libraries\n& atopile ^0.16.0"]
    end

    Canvas <--> DSL
    Editor <--> DSL
    DSL --> Solver
    Solver --> Console
    Canvas & Editor & Console & AgentUI --> API
    API --> Store
    Store <--> DB
    Store <--> Files
    API --> Export --> Lib --> KiCad
    API --> Ato
    API --> AI
    KiCad <--> HostTools
    Ato <--> HostTools
    KiCad --> Viewer
```

**Data Flow Summary**
1. Visual wiring on **Block Design Canvas** or edits in **Declarative Code Editor** compile into a normalized intermediate representation (`CompiledIR`).
2. `atopileEmitter.ts` emits modular `.ato` schematics while respecting user/AI overrides recorded in `.ato_overrides.json`.
3. `constraintSolver.ts` evaluates electrical rules, bus integrity, and pin contention in real time.
4. `realPcbEngine.ts` + `kicadLibraryResolver.ts` resolve official host KiCad symbols/footprints and invoke `kicad-cli` to render verified schematic/PCB SVGs and export full ZIP bundles.
5. `aiAgent.ts` handles server-side PDF datasheet extraction and bounded auto-fix iterations using `@google/genai`.

---

## Project Structure

```text
.
├── docs/                           # Documentation screenshots & media
│   ├── app-workspace.png
│   ├── kicad-schematic.png
│   ├── kicad-pcb-board.png
│   └── kicad-pcb-routing.png
├── scripts/                        # Host dependency audit & installers
│   ├── install.sh                  # Linux (Debian/Ubuntu/Mint)
│   ├── install.ps1                 # Windows (PowerShell)
│   ├── install.bat                 # Windows launcher
│   └── README.md                   # Installer guide & log troubleshooting
├── server/                         # Express backend services
│   ├── aiAgent.ts                  # Gemini PDF datasheet extraction & 3-step loop
│   ├── atopileRunner.ts            # Host atopile CLI runner (ato add / build / resync)
│   ├── db.ts                       # Built-in Node 22 SQLite persistence
│   ├── kicadCliRunner.ts           # Native kicad-cli SVG/export execution
│   ├── kicadLibraryResolver.ts     # Strict .kicad_sym & .kicad_mod resolver
│   ├── projectStore.ts             # Folder-based project storage & override locks
│   └── realPcbEngine.ts            # Monolithic schematic & PCB generation pipeline
├── shared/                         # Isomorphic compiler, solver & KiCad emitters
│   ├── atopileEmitter.ts           # atopile ^0.16.0 module & interface emitter
│   ├── canvasRouter.ts             # Orthogonal canvas bus router
│   ├── componentLibrary.ts         # Modular electronics library definitions
│   ├── constraintSolver.ts         # Real-time constraint & ERC verification engine
│   ├── dslCompiler.ts              # Bidirectional DSL parser & normalizer
│   ├── kicadExporter.ts            # KiCad project & archive exporter
│   ├── kicadSexpr.ts               # S-expression builder utilities
│   ├── moduleCircuits.ts           # Internal sub-circuit blueprints per module
│   ├── pcbSolver.ts                # Deterministic 2D/3D PCB placement & routing solver
│   └── types.ts                    # Shared TypeScript contracts
├── src/                            # React 19 frontend
│   ├── api/client.ts               # Typed API client
│   ├── components/
│   │   ├── AtopileAgentPanel.tsx   # Datasheet upload, ato add & Auto-Fix UI
│   │   ├── BlockDesignCanvas.tsx   # Interactive modular wiring canvas
│   │   ├── BottomConsole.tsx       # Constraints, Parts, Diagnostics & Terminal
│   │   ├── DeclarativeCodeEditor.tsx
│   │   ├── ErrorBoundary.tsx
│   │   ├── ExportModal.tsx
│   │   ├── KiCadSvgViewport.tsx
│   │   ├── LivePcbViewer.tsx
│   │   ├── NewProjectModal.tsx
│   │   ├── PinPlannerView.tsx
│   │   ├── SchematicViewer.tsx
│   │   └── TopNavBar.tsx
│   ├── App.tsx
│   ├── index.css
│   └── main.tsx
├── projects/                       # Generated/saved folder-based PCB projects
├── data/                           # Local SQLite database directory
├── server.ts                       # Full-stack Express + Vite entry point (port 3000)
├── metadata.json                   # App metadata & capabilities
├── .env.example                    # Environment variable template
├── .gitignore
├── package.json
├── tsconfig.json
└── vite.config.ts
```

---

## Tech Stack

| Layer | Technology |
| :--- | :--- |
| **Frontend** | React `19`, TypeScript `7.0`, Vite `8.3`, Tailwind CSS `4.3` (`@tailwindcss/vite`), Lucide React |
| **Backend** | Express `4.21`, Node.js `>= 22`, built-in `node:sqlite`, `dotenv`, `jszip`, `tsx` |
| **EDA & Compiler** | `atopile ^0.16.0` (`ato` CLI), KiCad `9` / `10` (`kicad-cli`, real `.kicad_sym` / `.kicad_mod`) |
| **AI Integration** | `@google/genai ^2.4.0` (server-side only — datasheet extraction & auto-fix loop) |
| **Tooling** | `tsc --noEmit`, `esbuild`, automated Bash / PowerShell host installers |

---

## How to Build & Run Locally

### Prerequisites
- **Node.js `>= 22`** (required for built-in `node:sqlite`) and `npm`
- **KiCad 9 or 10** with official `symbols` and `footprints` libraries (for strict SVG rendering and export)
- **atopile `^0.16.0`** (`ato` CLI via `uv`, `pipx`, or `.venv`) — optional for pure browser editing, required for native `ato` builds
- **Gemini API Key** (optional, required only for AI datasheet extraction and the 3-step auto-fix loop)

### 1. Clone & Configure Environment

```bash
git clone <your-repo-url>
cd <repo-dir>
cp .env.example .env
```

Edit `.env` with your local configuration:

| Variable | Required | Description |
| :--- | :---: | :--- |
| `GEMINI_API_KEY` | For AI features | Server-side key for `@google/genai` datasheet & auto-fix routes |
| `APP_URL` | Optional | Public URL where the app is hosted |
| `KICAD_CLI_PATH` | Optional | Path to `kicad-cli` (auto-filled by installer scripts) |
| `KICAD_SYMBOL_DIR` | Optional | Override for KiCad `.kicad_sym` directory |
| `KICAD_FOOTPRINT_DIR` | Optional | Override for KiCad `.pretty` footprints directory |
| `ATO_CLI_PATH` | Optional | Path to host `ato` / `atopile` binary (auto-filled by installer scripts) |

### 2. Install Host Dependencies (KiCad + atopile + npm)

Use the interactive installer scripts (they audit first and log every step to `logs/install_*.log`):

**Linux (Debian / Ubuntu / Linux Mint)**
```bash
# Audit only (no system changes)
bash scripts/install.sh --check-only

# Interactive install (asks before installing KiCad / atopile)
bash scripts/install.sh
```

**Windows (PowerShell / Double-click)**
```powershell
# Audit only
.\scripts\install.ps1 -CheckOnly

# Interactive install (or double-click scripts\install.bat)
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

Or install Node packages manually:
```bash
npm install
```

### 3. Type-Check, Build, and Run

```bash
# Type-check with TypeScript
npm run lint

# Run full-stack development server (Express + Vite middleware on port 3000)
npm run dev

# Build production frontend bundle (outputs dist/)
npm run build

# Start production server on port 3000
npm start
```

Open `http://localhost:3000` in your browser.

---

## How to Deploy

Because `server.ts` serves both the API routes and the built static frontend on port **`3000`**, you can deploy PCB Creator Studio to any Node.js `>= 22` host (VPS, Docker container, or Cloud Run):

1. **Build the client bundle:**
   ```bash
   npm ci
   npm run build
   ```
2. **Set runtime environment variables:**
   - `NODE_ENV=production`
   - `PORT=3000` (defaults to `3000`, binds to `0.0.0.0`)
   - `GEMINI_API_KEY` (server-side secret — never expose to client)
   - `APP_URL`
   - `KICAD_CLI_PATH`, `KICAD_SYMBOL_DIR`, `KICAD_FOOTPRINT_DIR`, `ATO_CLI_PATH` (if installed in the runtime image/host)
3. **Start the server:**
   ```bash
   npm start
   ```
   > **Note:** `"start": "node server.ts"` runs directly with Node 22+ TypeScript stripping. For strict KiCad SVG rendering and native `ato` builds in production, deploy on a Linux container/host that includes **KiCad 9/10 (`kicad-cli` + official libraries)** and **atopile (`^0.16.0`)**.
4. **Persist user data:** Mount persistent volumes for:
   - `data/` (SQLite database)
   - `projects/` (generated `.py`, `.ato`, `.kicad_sch`, `.kicad_pcb`, and `.ato_overrides.json` files)

---

## Removing `public/assets/aistudio/` from Git Remote

`public/assets/aistudio/` is now ignored in `.gitignore`. If it was previously pushed to your remote repository, run these commands in your local Git clone to untrack it from the remote without deleting your local files:

```bash
git rm -r --cached public/assets/aistudio
git commit -m "chore: untrack public/assets/aistudio"
git push
```

---

<div align="center">
  <sub>Built with React 19, atopile <code>^0.16.0</code>, and KiCad 9/10.</sub>
</div>
