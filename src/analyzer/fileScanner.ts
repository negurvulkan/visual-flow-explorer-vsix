import * as fs from "node:fs";
import * as path from "node:path";
import type { LayerKind } from "../shared/flowTypes";

export interface ScannedFile {
  absPath: string;
  relPath: string;
  ext: string;
  content: string;
  layer: LayerKind;
}

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".vscode",
  ".idea",
  ".cache",
  "tmp",
]);

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".vue",
  ".svelte",
  ".astro",
  ".py",
  ".go",
  ".java",
  ".conf",
  ".prisma",
]);

export function inferLayerFromPath(relPath: string): LayerKind {
  const lower = relPath.toLowerCase();
  const segs = lower.split("/");

  // Next.js App Router / Pages Router API routes are backend
  if (
    /\/api\/.*\/route\.(ts|js|mjs|cjs)$/.test(lower) ||
    /^api\/.*\/route\.(ts|js|mjs|cjs)$/.test(lower) ||
    lower.includes("pages/api/")
  ) {
    return "backend";
  }

  if (
    segs.includes("frontend") ||
    segs.includes("client") ||
    segs.includes("web") ||
    segs.includes("ui") ||
    segs.includes("components") ||
    segs.includes("pages") ||
    segs.includes("hooks") ||
    lower.endsWith(".tsx") ||
    lower.endsWith(".jsx") ||
    lower.endsWith(".vue") ||
    lower.endsWith(".svelte") ||
    lower.endsWith(".astro")
  ) {
    return "frontend";
  }

  if (lower.endsWith(".conf") || lower.includes("nginx")) {
    return "proxy";
  }

  if (
    segs.includes("db-init") ||
    segs.includes("database") ||
    segs.includes("migrations") ||
    segs.includes("prisma") ||
    lower.endsWith(".sql") ||
    lower.endsWith(".prisma")
  ) {
    return "database";
  }

  if (
    lower.endsWith(".py") ||
    lower.endsWith(".go") ||
    lower.endsWith(".java") ||
    segs.includes("backend") ||
    segs.includes("server") ||
    segs.includes("api") ||
    segs.includes("controllers") ||
    segs.includes("routes") ||
    segs.includes("services") ||
    segs.includes("repositories") ||
    segs.includes("middlewares") ||
    lower.includes(".router.") ||
    lower.includes(".controller.") ||
    lower.includes(".service.") ||
    lower.includes(".repository.")
  ) {
    return "backend";
  }

  return "shared";
}

export function scanCodeFiles(rootPath: string): ScannedFile[] {
  const results: ScannedFile[] = [];

  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".") && entry.name !== ".env") {
        continue;
      }
      const absPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        walk(absPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!CODE_EXTENSIONS.has(ext)) {
          continue;
        }
        if (entry.name.endsWith(".d.ts")) {
          continue;
        }
        try {
          const stat = fs.statSync(absPath);
          if (stat.size > 512 * 1024) {
            continue;
          }
          const content = fs.readFileSync(absPath, "utf8");
          const relPath = path.relative(rootPath, absPath).split(path.sep).join("/");
          results.push({
            absPath,
            relPath,
            ext,
            content,
            layer: inferLayerFromPath(relPath),
          });
        } catch {
          // ignore unreadable files
        }
      }
    }
  };

  walk(rootPath);
  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}
