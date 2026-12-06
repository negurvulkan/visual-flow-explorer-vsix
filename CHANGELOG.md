# Changelog

All notable changes to **Visual Flow Explorer** will be documented in this file.

## [1.1.0] - 2026-12-06

### Added
- **Frontend SFC & HTTP Client Support**: Line-accurate `<script>` extraction for **Vue (`.vue`)**, **Svelte (`.svelte`)**, and **Astro (`.astro`)** (including CodeLens & context menus), plus **Angular `HttpClient` (`this.http.*`)**, **`ky`**, **`$fetch`**, and **`ofetch`**.
- **Modern Node.js Backends**: **Next.js App Router** (`app/api/**/route.ts`), **NestJS** (`@Controller`, `@Get`/`@Post`/`@Put`/`@Patch`/`@Delete` + constructor dependency injection), **Fastify** (`fastify.register`, `reply.code().send()`), **Hono** (`app.route`, `c.json()`), and **Koa**.
- **ORMs & DB Clients**: **Prisma** (`prisma.<model>.findMany/create/update/delete`), **Supabase** (`supabase.from("...").select/insert/update/delete`), **Drizzle ORM** (`db.select().from(...)`), and **Mongoose / TypeORM**.
- **Additional Reverse Proxies**: **Nginx** (`nginx.conf` / `*.conf` `location` + `proxy_pass`) and **Next.js** (`next.config.*` `rewrites()`).

## [1.0.1] - 2026-12-06

### Added
- Marketplace-ready metadata: MIT `LICENSE`, 256×256 PNG extension icon, gallery banner, repository links, and changelog.
- Three synchronized execution flow views: Function Flowchart (CFG), End-to-End Swimlane Flow, and UML Sequence Diagram.
- 100% local TypeScript Compiler API static analyzer for TS/JS/TSX/JSX (React, Express, Fetch/Axios, Vite Proxy, SQL).
- Interactive Step-Through Branch Simulation, Inline CFG Expansion, Breadcrumb Drill-Down, Detail & Label toggles, CodeLens, Auto-Follow Cursor, Flow Diagnostics, Inspector panel, and SVG/PNG/Mermaid export.
