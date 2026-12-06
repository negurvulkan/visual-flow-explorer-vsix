# Visual Flow Explorer — VS Code Execution Flow & Flowchart Extension

By **Hanjo Winter**

Interactive code execution flow visualizer for **TypeScript, JavaScript, Python, Go & Java** projects (**React, Vue, Svelte, Astro, Angular, Next.js, Express, Fastify, Hono, Koa, NestJS, Python FastAPI, Flask, Django, Go Gin/Echo/Fiber/Chi, Java Spring Boot, Prisma, Drizzle, Supabase, SQLAlchemy, GORM, JPA, PostgreSQL/SQL, Vite & Nginx**). Companion extension to **Visual Code Explorer**, focusing on **control flow, call sequences, and step-through execution**.

## Features

- **Three Synchronized Diagram Views**:
  - **Function Flowchart (CFG)**: Classic deterministic flowchart for any function, method, arrow function, React component, nested handler, or Express route (`Start`/`End` pills, `IF`/`SWITCH` decision diamonds, `FOR`/`WHILE` loop hexagons with back-edges, `TRY`/`CATCH`/`FINALLY`, `AWAIT`, `HTTP`, `SQL`, `RETURN`, `THROW`).
  - **End-to-End Swimlane Flow**: Traces execution across architectural tiers (**Frontend / UI → API Proxy → Backend / API → Database**) with clickable cards, inline CFG expansion (`+`), and drill-down (`↗`).
  - **UML Sequence Diagram**: Chronological numbered lifelines across files, Vite proxy, Express router, controller, service, repository, and database tables.
- **Smart Detail Control & Readable Labels**:
  - Toggle between **Compact**, **Smart** (merges consecutive simple statements), and **Lines** (every statement).
  - Switch between **Semantic Badges** (`HTTP GET`, `SQL SELECT`, `RES 404`, `IF`, `LOOP`) and **Raw Code**, plus **Top-Down (`TD`)** and **Left-Right (`LR`)** layouts.
- **Interactive Step-Through Branch Simulation**:
  - Step forward/backward through any Function Flowchart (`Space` / `→` / `←`), interactively pick `True` / `False` / `Loop` / `On Error` branches directly from the toolbar or by clicking edges, and watch the active line highlight live in VS Code.
- **Inline Expand & Breadcrumb Drill-Down**:
  - Click `+` on any function call node or swimlane card to unfold its internal control flow inline, or double-click / click `↗` to drill down with Breadcrumb navigation.
- **Bidirectional VS Code Sync & CodeLens**:
  - Activity Bar sidebar lists **HTTP Routes**, **UI Handlers & Effects**, **API Client Calls**, **Functions by File**, and **Flow Diagnostics**.
  - Optional CodeLens (`Show Flow` / `Trace E2E`) above functions and routes, plus live **Auto-Follow Cursor** mode that tracks your cursor in real time.
- **Flow Diagnostics & Complexity Metrics**:
  - Flags **Unreachable / Dead Code**, **Unprotected `await`**, **High Cyclomatic Complexity (McCabe)**, **Switch without `default`**, **Stub / Fake Functions**, and **Unmatched HTTP Calls**.
- **Export**: Save any view as **SVG**, **PNG**, or **Mermaid** (`flowchart TD/LR` or `sequenceDiagram`).

## Quick Start

```bash
npm install
npm run build
npm test
```

### Run in VS Code Extension Development Host
1. Open the `Flow Explorer` folder in VS Code.
2. Press **F5** (builds and launches an Extension Development Host opened on the sample project).
3. Click the **Visual Flow Explorer** icon in the Activity Bar, click a **Show Flow** CodeLens above any function, or run `Visual Flow Explorer: Open Visual Flow Explorer` from the Command Palette.

### Package as `.vsix`
```bash
npm run package
```
Then install via `code --install-extension visual-flow-explorer-1.3.0.vsix`.
