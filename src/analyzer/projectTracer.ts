import * as path from "node:path";
import * as ts from "typescript";
import type {
  EndToEndFlow,
  EntryPoint,
  FunctionFlow,
  LayerKind,
  RouteInfo,
  SequenceMessage,
  SequenceParticipant,
  SwimlaneEdge,
  SwimlaneStep,
} from "../shared/flowTypes";
import type { AnalyzedFunctionRaw } from "./cfgBuilder";
import type { ScannedFile } from "./fileScanner";
import type { AnalyzedGoJavaFile } from "./goJavaCfgBuilder";
import type { AnalyzedPythonFile } from "./pythonCfgBuilder";

export interface ProxyRule {
  prefix: string;
  target: string;
  stripPrefix: boolean;
  filePath: string;
  relativePath: string;
  line: number;
}

export interface ExpressRouteBinding {
  id: string;
  method: string;
  mountPath: string;
  routePath: string;
  fullPath: string;
  routerFilePath: string;
  routerRelativePath: string;
  routerLine: number;
  handlerFunctionId?: string;
  middlewares: string[];
}

export interface UnmatchedHttpCall {
  functionId: string;
  nodeId?: string;
  method: string;
  rawPath: string;
  normalizedPath: string;
  filePath: string;
  relativePath: string;
  line: number;
}

interface ImportBinding {
  localName: string;
  importedName: string; // "*" for namespace, "default" for default, or named
  targetAbsPath: string;
}

const LANE_TITLES: Record<LayerKind, string> = {
  frontend: "Frontend / UI",
  proxy: "API Proxy",
  backend: "Backend / API",
  database: "Database",
  shared: "Shared / Utils",
};

function resolveRelativeImport(
  fromAbsPath: string,
  specifier: string,
  filesByAbs: Map<string, ScannedFile>
): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const dir = path.dirname(fromAbsPath);
  const rawTarget = path.resolve(dir, specifier);

  // Direct match (handles `.ts` imports like `./countries.service.ts`)
  if (filesByAbs.has(rawTarget)) {
    return rawTarget;
  }

  // Strip .js/.jsx/.mjs and try .ts/.tsx/.vue/.svelte/.astro
  const withoutExt = rawTarget.replace(/\.(js|jsx|mjs|cjs|ts|tsx)$/i, "");
  const candidates = [
    `${rawTarget}.ts`,
    `${rawTarget}.tsx`,
    `${rawTarget}.js`,
    `${rawTarget}.jsx`,
    `${rawTarget}.vue`,
    `${rawTarget}.svelte`,
    `${rawTarget}.astro`,
    `${withoutExt}.ts`,
    `${withoutExt}.tsx`,
    `${withoutExt}.js`,
    `${withoutExt}.jsx`,
    path.join(rawTarget, "index.ts"),
    path.join(rawTarget, "index.tsx"),
    path.join(rawTarget, "index.js"),
    path.join(rawTarget, "index.jsx"),
  ];
  for (const c of candidates) {
    if (filesByAbs.has(c)) {
      return c;
    }
  }
  return null;
}

function parseImports(
  sf: ts.SourceFile,
  fileAbsPath: string,
  filesByAbs: Map<string, ScannedFile>
): ImportBinding[] {
  const bindings: ImportBinding[] = [];

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const targetAbs = resolveRelativeImport(
      fileAbsPath,
      stmt.moduleSpecifier.text,
      filesByAbs
    );
    if (!targetAbs || !stmt.importClause) continue;

    if (stmt.importClause.name) {
      bindings.push({
        localName: stmt.importClause.name.text,
        importedName: "default",
        targetAbsPath: targetAbs,
      });
    }
    const named = stmt.importClause.namedBindings;
    if (named) {
      if (ts.isNamespaceImport(named)) {
        bindings.push({
          localName: named.name.text,
          importedName: "*",
          targetAbsPath: targetAbs,
        });
      } else if (ts.isNamedImports(named)) {
        for (const el of named.elements) {
          bindings.push({
            localName: el.name.text,
            importedName: el.propertyName ? el.propertyName.text : el.name.text,
            targetAbsPath: targetAbs,
          });
        }
      }
    }
  }

  return bindings;
}

function parseProxyRules(files: ScannedFile[]): ProxyRule[] {
  const rules: ProxyRule[] = [];
  for (const file of files) {
    const base = path.basename(file.relPath).toLowerCase();

    // 1. Vite proxy rules (vite.config.*)
    if (base.startsWith("vite.config.")) {
      if (/proxy\s*:\s*\{/.test(file.content)) {
        const lines = file.content.split(/\r?\n/);
        const ruleRegex = /["'](\/[^"']+)["']\s*:\s*\{([^{}]*)\}/g;
        let m: RegExpExecArray | null;
        while ((m = ruleRegex.exec(file.content)) !== null) {
          const prefix = m[1];
          const body = m[2];
          const targetMatch = body.match(/target\s*:\s*["']([^"']+)["']/);
          const target = targetMatch ? targetMatch[1] : "http://localhost:3000";
          const stripPrefix =
            /rewrite\s*:/.test(body) && body.includes(prefix.replace("/", ""));
          const lineIdx = lines.findIndex(
            (l) => l.includes(`"${prefix}"`) || l.includes(`'${prefix}'`)
          );
          rules.push({
            prefix,
            target,
            stripPrefix,
            filePath: file.absPath,
            relativePath: file.relPath,
            line: lineIdx >= 0 ? lineIdx + 1 : 1,
          });
        }
      }
      continue;
    }

    // 2. Next.js rewrites (next.config.*)
    if (base.startsWith("next.config.")) {
      const rewriteRe =
        /source\s*:\s*["'](\/[^"']+)["'][\s\S]*?destination\s*:\s*["']([^"']+)["']/g;
      let m: RegExpExecArray | null;
      while ((m = rewriteRe.exec(file.content)) !== null) {
        const rawSource = m[1].replace(/\/:path\*?$/, "").replace(/\/\*$/, "") || "/";
        const dest = m[2];
        const line = file.content.slice(0, m.index).split("\n").length;
        const destPath = dest.replace(/^https?:\/\/[^/]+/i, "").replace(/\/:path\*?$/, "");
        const stripPrefix =
          rawSource !== "/" && !destPath.startsWith(rawSource);
        rules.push({
          prefix: rawSource,
          target: dest,
          stripPrefix,
          filePath: file.absPath,
          relativePath: file.relPath,
          line,
        });
      }
      continue;
    }

    // 3. Nginx reverse proxy (nginx.conf / *.conf)
    if (file.ext === ".conf" || base.includes("nginx")) {
      const locRe =
        /location\s+(?:~\*?\s+|=\s+|\^~\s+)?(\/[^\s{]+)\s*\{([\s\S]*?)\}/g;
      let m: RegExpExecArray | null;
      while ((m = locRe.exec(file.content)) !== null) {
        const rawLoc = m[1].replace(/\/+$/, "") || "/";
        const body = m[2];
        const passMatch = body.match(/proxy_pass\s+(https?:\/\/[^\s;]+)\s*;/i);
        if (!passMatch) continue;
        const target = passMatch[1];
        const line = file.content.slice(0, m.index).split("\n").length;
        // In Nginx, `location /api/ { proxy_pass http://backend:3000/; }` strips `/api`
        const hasTargetPath = /^https?:\/\/[^/]+\//i.test(target);
        const stripPrefix =
          rawLoc !== "/" &&
          (hasTargetPath || /\brewrite\s+\^?\/?/.test(body));
        rules.push({
          prefix: rawLoc,
          target,
          stripPrefix,
          filePath: file.absPath,
          relativePath: file.relPath,
          line,
        });
      }
    }
  }
  return rules;
}

function inferNextJsRoutePath(relPath: string): string | null {
  const normalized = relPath.replace(/\\/g, "/");
  const m = normalized.match(/(?:^|\/)(?:src\/)?app(\/api(?:\/.*)?)\/route\.(?:ts|js|mjs|cjs)$/i);
  if (!m) return null;
  const raw = m[1];
  const segments = raw
    .split("/")
    .filter(Boolean)
    // Strip Next.js route groups like (admin)
    .filter((seg) => !(seg.startsWith("(") && seg.endsWith(")")))
    // Convert [id] / [...slug] / [[...slug]] -> :id / :slug
    .map((seg) => {
      const dyn = seg.match(/^\[(?:\[\.{3}|\.{3})?([^\]]+?)\]\]?$/);
      return dyn ? `:${dyn[1]}` : seg;
    });
  return "/" + segments.join("/");
}

function getDecoratorStringArg(
  node: ts.Node,
  decoratorNames: Set<string>,
  sf: ts.SourceFile
): { name: string; arg: string } | null {
  if (!ts.canHaveDecorators(node)) return null;
  const decorators = ts.getDecorators(node);
  if (!decorators) return null;

  for (const dec of decorators) {
    if (ts.isCallExpression(dec.expression) && ts.isIdentifier(dec.expression.expression)) {
      const name = dec.expression.expression.text;
      if (decoratorNames.has(name)) {
        const a0 = dec.expression.arguments[0];
        const arg =
          a0 && (ts.isStringLiteral(a0) || ts.isNoSubstitutionTemplateLiteral(a0))
            ? a0.text
            : "";
        return { name, arg };
      }
    }
  }
  void sf;
  return null;
}

function joinPaths(a: string, b: string): string {
  const pa = a === "/" ? "" : a.replace(/\/+$/, "");
  const pb = b === "/" ? "" : b.startsWith("/") ? b : "/" + b;
  const joined = pa + pb;
  return joined || "/";
}

function matchHttpPathToRoute(
  callNormalizedPath: string,
  routeFullPath: string,
  proxyRules: ProxyRule[]
): { matched: boolean; score: number; proxyRule?: ProxyRule } {
  const candidatePaths: Array<{ path: string; proxyRule?: ProxyRule }> = [
    { path: callNormalizedPath },
  ];

  for (const rule of proxyRules) {
    if (
      callNormalizedPath === rule.prefix ||
      callNormalizedPath.startsWith(rule.prefix + "/")
    ) {
      const rewritten = rule.stripPrefix
        ? callNormalizedPath.slice(rule.prefix.length) || "/"
        : callNormalizedPath;
      candidatePaths.push({ path: rewritten, proxyRule: rule });
    }
  }

  let bestScore = -1;
  let bestRule: ProxyRule | undefined;

  for (const cand of candidatePaths) {
    const score = scorePathMatch(cand.path, routeFullPath);
    if (score > bestScore) {
      bestScore = score;
      bestRule = cand.proxyRule;
    }
  }
  return bestScore >= 0
    ? { matched: true, score: bestScore, proxyRule: bestRule }
    : { matched: false, score: -1 };
}

function scorePathMatch(callPath: string, routePath: string): number {
  const cSegs = callPath.split("/").filter(Boolean);
  const rSegs = routePath.split("/").filter(Boolean);
  if (cSegs.length !== rSegs.length) {
    return -1;
  }
  let score = 0;
  for (let i = 0; i < cSegs.length; i++) {
    const c = cSegs[i];
    const r = rSegs[i];
    if (c === r) {
      score += 100; // Exact literal match
    } else if (c === ":param" && r.startsWith(":")) {
      score += 80; // Dynamic call param matches Express route param
    } else if (c !== ":param" && r.startsWith(":")) {
      score += 20; // Concrete call literal matches Express param route
    } else {
      return -1; // Dynamic :param should NOT steal a static literal route like /random
    }
  }
  return score;
}

export interface ProjectTraceResult {
  entryPoints: EntryPoint[];
  endToEndFlows: Record<string, EndToEndFlow>;
  proxyRules: ProxyRule[];
  routes: ExpressRouteBinding[];
  unmatchedHttpCalls: UnmatchedHttpCall[];
}

function resolvePythonModule(
  fromAbsPath: string,
  modulePath: string,
  importedName: string,
  pyFiles: ScannedFile[]
): { targetAbsPath: string; resolvedSymbol: string } | null {
  const pyByAbs = new Map(pyFiles.map((f) => [f.absPath, f]));

  // Relative import: `.service`, `..repo`, `.`
  if (modulePath.startsWith(".")) {
    let dots = 0;
    while (dots < modulePath.length && modulePath[dots] === ".") dots++;
    let baseDir = path.dirname(fromAbsPath);
    for (let i = 1; i < dots; i++) {
      baseDir = path.dirname(baseDir);
    }
    const rest = modulePath.slice(dots).replace(/\./g, path.sep);
    const baseTarget = rest ? path.join(baseDir, rest) : baseDir;

    // Case 1: `from . import service` -> baseTarget/service.py
    if (importedName !== "*") {
      const subMod = path.join(baseTarget, `${importedName}.py`);
      if (pyByAbs.has(subMod)) {
        return { targetAbsPath: subMod, resolvedSymbol: "*" };
      }
      const subPkg = path.join(baseTarget, importedName, "__init__.py");
      if (pyByAbs.has(subPkg)) {
        return { targetAbsPath: subPkg, resolvedSymbol: "*" };
      }
    }

    // Case 2: `from .service import get_user` -> baseTarget.py
    if (pyByAbs.has(`${baseTarget}.py`)) {
      return { targetAbsPath: `${baseTarget}.py`, resolvedSymbol: importedName };
    }
    const pkgInit = path.join(baseTarget, "__init__.py");
    if (pyByAbs.has(pkgInit)) {
      return { targetAbsPath: pkgInit, resolvedSymbol: importedName };
    }
    return null;
  }

  // Absolute project import: `from app.services.users import get_user` or `from services import user_service`
  const modSlashes = modulePath.replace(/\./g, "/");
  if (importedName !== "*") {
    const withSym = `${modSlashes}/${importedName}`;
    const subHit = pyFiles.find(
      (f) =>
        f.relPath.endsWith(`/${withSym}.py`) ||
        f.relPath === `${withSym}.py` ||
        f.relPath.endsWith(`/${withSym}/__init__.py`) ||
        f.relPath === `${withSym}/__init__.py`
    );
    if (subHit) {
      return { targetAbsPath: subHit.absPath, resolvedSymbol: "*" };
    }
  }

  const directHit = pyFiles.find(
    (f) =>
      f.relPath.endsWith(`/${modSlashes}.py`) ||
      f.relPath === `${modSlashes}.py` ||
      f.relPath.endsWith(`/${modSlashes}/__init__.py`) ||
      f.relPath === `${modSlashes}/__init__.py`
  );
  if (directHit) {
    return { targetAbsPath: directHit.absPath, resolvedSymbol: importedName };
  }
  return null;
}

function resolveGoPackageFiles(
  importPath: string,
  goFiles: ScannedFile[]
): ScannedFile[] {
  const segs = importPath.split("/").filter(Boolean);
  if (segs.length === 0) return [];
  // Try progressively shorter suffixes of the Go module import path against workspace dirs
  for (let start = 0; start < segs.length; start++) {
    const suffix = segs.slice(start).join("/");
    const matches = goFiles.filter((f) => {
      const dir = path.dirname(f.relPath).replace(/\\/g, "/");
      return dir === suffix || dir.endsWith("/" + suffix);
    });
    if (matches.length > 0) return matches;
  }
  return [];
}

function resolveJavaClassFile(
  importPathOrClass: string,
  javaFiles: ScannedFile[],
  goJavaFiles: Map<string, AnalyzedGoJavaFile>
): ScannedFile | undefined {
  const simpleName = importPathOrClass.split(".").pop() ?? importPathOrClass;
  const fqnSlashes = importPathOrClass.replace(/\./g, "/");
  const exact = javaFiles.find(
    (f) => f.relPath.endsWith(`/${fqnSlashes}.java`) || f.relPath === `${fqnSlashes}.java`
  );
  if (exact) return exact;
  return javaFiles.find((f) => {
    const gj = goJavaFiles.get(f.absPath);
    return gj?.classNames.includes(simpleName) || path.basename(f.relPath, ".java") === simpleName;
  });
}

export function traceProjectFlows(
  files: ScannedFile[],
  sourceFiles: Map<string, ts.SourceFile>,
  analyzedRaw: AnalyzedFunctionRaw[],
  pythonFiles: Map<string, AnalyzedPythonFile> = new Map(),
  goJavaFiles: Map<string, AnalyzedGoJavaFile> = new Map()
): ProjectTraceResult {
  const filesByAbs = new Map(files.map((f) => [f.absPath, f]));
  const pyScannedFiles = files.filter((f) => f.ext === ".py");
  const goScannedFiles = files.filter((f) => f.ext === ".go");
  const javaScannedFiles = files.filter((f) => f.ext === ".java");
  const functionsById = new Map<string, FunctionFlow>();
  const functionsByFile = new Map<string, FunctionFlow[]>();
  const importsByFile = new Map<string, ImportBinding[]>();

  for (const item of analyzedRaw) {
    functionsById.set(item.flow.id, item.flow);
    const list = functionsByFile.get(item.flow.filePath) ?? [];
    list.push(item.flow);
    functionsByFile.set(item.flow.filePath, list);
  }

  for (const file of files) {
    const py = pythonFiles.get(file.absPath);
    if (py) {
      const pyBindings: ImportBinding[] = [];
      for (const imp of py.imports) {
        const res = resolvePythonModule(
          file.absPath,
          imp.modulePath,
          imp.importedName,
          pyScannedFiles
        );
        if (res) {
          pyBindings.push({
            localName: imp.localName,
            importedName: res.resolvedSymbol,
            targetAbsPath: res.targetAbsPath,
          });
        }
      }
      importsByFile.set(file.absPath, pyBindings);
      continue;
    }

    const gj = goJavaFiles.get(file.absPath);
    if (gj) {
      const gjBindings: ImportBinding[] = [];
      if (gj.lang === "go") {
        // 1. Go package imports -> bind pkgAlias to every .go file in that package dir
        for (const imp of gj.imports) {
          const targets = resolveGoPackageFiles(imp.importPath, goScannedFiles);
          for (const t of targets) {
            gjBindings.push({
              localName: imp.localName,
              importedName: "*",
              targetAbsPath: t.absPath,
            });
          }
        }
        // 2. Sibling .go files in same directory (same Go package)
        const myDir = path.dirname(file.absPath);
        for (const sib of goScannedFiles) {
          if (sib.absPath !== file.absPath && path.dirname(sib.absPath) === myDir) {
            for (const fn of functionsByFile.get(sib.absPath) ?? []) {
              gjBindings.push({
                localName: fn.name,
                importedName: fn.name,
                targetAbsPath: sib.absPath,
              });
            }
          }
        }
        // 3. Go struct fields (`h.service.GetUser` -> field `service` of type `service.UserService` or `UserService`)
        for (const fb of gj.fieldBindings) {
          const parts = fb.typeName.split(".");
          if (parts.length === 2) {
            const pkgMatches = gjBindings.filter((b) => b.localName === parts[0]);
            for (const pm of pkgMatches) {
              gjBindings.push({
                localName: fb.fieldName,
                importedName: "*",
                targetAbsPath: pm.targetAbsPath,
              });
            }
          } else {
            const owner = goScannedFiles.find((f) =>
              goJavaFiles.get(f.absPath)?.classNames.includes(fb.typeName)
            );
            if (owner) {
              gjBindings.push({
                localName: fb.fieldName,
                importedName: "*",
                targetAbsPath: owner.absPath,
              });
            }
          }
        }
      } else {
        // Java: imports + same-package classes + Spring DI fields
        for (const imp of gj.imports) {
          const target = resolveJavaClassFile(imp.importPath, javaScannedFiles, goJavaFiles);
          if (target) {
            gjBindings.push({
              localName: imp.localName,
              importedName: "*",
              targetAbsPath: target.absPath,
            });
          }
        }
        for (const fb of gj.fieldBindings) {
          const target =
            gjBindings.find((b) => b.localName === fb.typeName)?.targetAbsPath ??
            resolveJavaClassFile(fb.typeName, javaScannedFiles, goJavaFiles)?.absPath;
          if (target) {
            gjBindings.push({
              localName: fb.fieldName,
              importedName: "*",
              targetAbsPath: target,
            });
          }
        }
      }
      importsByFile.set(file.absPath, gjBindings);
      continue;
    }

    const sf = sourceFiles.get(file.absPath);
    if (sf) {
      const imps = parseImports(sf, file.absPath, filesByAbs);
      // Also map constructor-injected NestJS/Angular class fields:
      // constructor(private readonly usersService: UsersService) -> localName "usersService" resolves to UsersService's file
      for (const stmt of sf.statements) {
        if (!ts.isClassDeclaration(stmt)) continue;
        for (const member of stmt.members) {
          if (!ts.isConstructorDeclaration(member)) continue;
          for (const param of member.parameters) {
            if (
              ts.isIdentifier(param.name) &&
              param.type &&
              ts.isTypeReferenceNode(param.type) &&
              ts.isIdentifier(param.type.typeName)
            ) {
              const typeName = param.type.typeName.text;
              const matchedImp = imps.find((b) => b.localName === typeName);
              if (matchedImp) {
                imps.push({
                  localName: param.name.text,
                  importedName: "*",
                  targetAbsPath: matchedImp.targetAbsPath,
                });
              }
            }
          }
        }
      }
      importsByFile.set(file.absPath, imps);
    }
  }

  // 1. Resolve function-to-function calls across files & within same file
  const resolveCallee = (
    fromFileAbs: string,
    calleeName: string,
    objectName?: string,
    memberName?: string
  ): FunctionFlow | undefined => {
    const localFns = functionsByFile.get(fromFileAbs) ?? [];

    if (!objectName) {
      // Check same-file functions first
      const localMatch = localFns.find((f) => f.name === calleeName);
      if (localMatch) return localMatch;

      // Check named/default imports
      const imports = importsByFile.get(fromFileAbs) ?? [];
      const imp = imports.find((b) => b.localName === calleeName);
      if (imp) {
        const targetFns = functionsByFile.get(imp.targetAbsPath) ?? [];
        if (imp.importedName === "default") {
          return targetFns.find((f) => f.isExported) ?? targetFns[0];
        }
        return targetFns.find((f) => f.name === imp.importedName);
      }
      return undefined;
    }

    // Member call: e.g. service.getAllCountries(...) — check ALL matching bindings (important for multi-file Go packages!)
    const imports = importsByFile.get(fromFileAbs) ?? [];
    if (memberName) {
      for (const nsImp of imports) {
        if (nsImp.localName !== objectName) continue;
        const targetFns = functionsByFile.get(nsImp.targetAbsPath) ?? [];
        const match = targetFns.find((f) => f.name === memberName);
        if (match) return match;
      }
      // Fallback: same-file receiver/class method (e.g. Go `h.GetUser` in same file)
      const localMem = localFns.find((f) => f.name === memberName);
      if (localMem) return localMem;
    }
    return undefined;
  };

  for (const raw of analyzedRaw) {
    const fn = raw.flow;
    const nodeMap = new Map(fn.nodes.map((n) => [n.id, n]));

    for (const call of raw.calls) {
      const target = resolveCallee(
        fn.filePath,
        call.calleeName,
        call.objectName,
        call.memberName
      );
      if (target && target.id !== fn.id) {
        const node = nodeMap.get(call.nodeId);
        if (node) {
          node.targetFunctionId = target.id;
          node.targetFunctionName = target.qualifiedName;
          if (node.kind === "process" || node.kind === "async") {
            node.kind = "call";
          }
        }
        if (!fn.calleeIds.includes(target.id)) {
          fn.calleeIds.push(target.id);
        }
        if (!target.callerIds.includes(fn.id)) {
          target.callerIds.push(fn.id);
        }
      }
    }
  }

  // 2. Parse proxy rules (Vite, Next.js, Nginx) & mounts/routes (Express, Fastify, Hono, Koa, Next.js App Router, NestJS)
  const proxyRules = parseProxyRules(files);
  const routerMounts = new Map<string, string[]>(); // routerFileAbs -> mountPaths[]

  for (const file of files) {
    const sf = sourceFiles.get(file.absPath);
    if (!sf) continue;
    const imports = importsByFile.get(file.absPath) ?? [];

    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression)
      ) {
        const propName = node.expression.name.text;
        // Express app.use("/prefix", router) & Hono app.route("/prefix", subApp)
        if (propName === "use" || propName === "route") {
          const arg0 = node.arguments[0];
          const arg1 = node.arguments[1];
          if (
            arg0 &&
            (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) &&
            arg1 &&
            ts.isIdentifier(arg1)
          ) {
            const imp = imports.find((b) => b.localName === arg1.text);
            if (imp) {
              const list = routerMounts.get(imp.targetAbsPath) ?? [];
              list.push(arg0.text);
              routerMounts.set(imp.targetAbsPath, list);
            }
          }
        }

        // Fastify: fastify.register(routesPlugin, { prefix: "/countries" })
        if (propName === "register" && node.arguments.length >= 2) {
          const arg0 = node.arguments[0];
          const arg1 = node.arguments[1];
          if (ts.isIdentifier(arg0) && ts.isObjectLiteralExpression(arg1)) {
            const imp = imports.find((b) => b.localName === arg0.text);
            if (imp) {
              for (const p of arg1.properties) {
                if (
                  ts.isPropertyAssignment(p) &&
                  ts.isIdentifier(p.name) &&
                  p.name.text === "prefix" &&
                  (ts.isStringLiteral(p.initializer) ||
                    ts.isNoSubstitutionTemplateLiteral(p.initializer))
                ) {
                  const list = routerMounts.get(imp.targetAbsPath) ?? [];
                  list.push(p.initializer.text);
                  routerMounts.set(imp.targetAbsPath, list);
                }
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  const routes: ExpressRouteBinding[] = [];
  let routeCounter = 0;

  const registerRouteBinding = (binding: ExpressRouteBinding, handlerFn?: FunctionFlow) => {
    routes.push(binding);
    if (handlerFn && !handlerFn.routeInfo) {
      const info: RouteInfo = {
        method: binding.method,
        mountPath: binding.mountPath,
        routePath: binding.routePath,
        fullPath: binding.fullPath,
        routerFilePath: binding.routerFilePath,
        routerLine: binding.routerLine,
        middlewares: binding.middlewares,
      };
      handlerFn.routeInfo = info;
    }
  };

  const NEST_HTTP_DECORATORS = new Set(["Get", "Post", "Put", "Patch", "Delete", "Head", "Options"]);
  const NEXT_HTTP_EXPORTS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

  for (const file of files) {
    const sf = sourceFiles.get(file.absPath);
    if (!sf) continue;
    const mountPaths = routerMounts.get(file.absPath) ?? [""];

    // 2a. Next.js App Router: app/api/**/route.ts exporting GET / POST / ...
    const nextRoutePath = inferNextJsRoutePath(file.relPath);
    if (nextRoutePath) {
      const fileFns = functionsByFile.get(file.absPath) ?? [];
      for (const fn of fileFns) {
        if (fn.isExported && NEXT_HTTP_EXPORTS.has(fn.name)) {
          routeCounter++;
          registerRouteBinding(
            {
              id: `route::${routeCounter}::${fn.name}::${nextRoutePath}`,
              method: fn.name,
              mountPath: "",
              routePath: nextRoutePath,
              fullPath: nextRoutePath,
              routerFilePath: file.absPath,
              routerRelativePath: file.relPath,
              routerLine: fn.startLine,
              handlerFunctionId: fn.id,
              middlewares: [],
            },
            fn
          );
        }
      }
    }

    // 2b. NestJS Decorators: @Controller("countries") + @Get(":id")
    for (const stmt of sf.statements) {
      if (!ts.isClassDeclaration(stmt) || !stmt.name) continue;
      const ctrlDec = getDecoratorStringArg(stmt, new Set(["Controller"]), sf);
      if (!ctrlDec) continue;
      const clsName = stmt.name.text;
      const ctrlPrefix = ctrlDec.arg ? joinPaths("", ctrlDec.arg) : "";
      const fileFns = functionsByFile.get(file.absPath) ?? [];

      for (const member of stmt.members) {
        if (!ts.isMethodDeclaration(member) || !member.name) continue;
        const httpDec = getDecoratorStringArg(member, NEST_HTTP_DECORATORS, sf);
        if (!httpDec) continue;
        const method = httpDec.name.toUpperCase();
        const localPath = httpDec.arg ? joinPaths("", httpDec.arg) : "/";
        const fullPath = joinPaths(ctrlPrefix, localPath);
        const mName = member.name.getText(sf);
        const handlerFn = fileFns.find(
          (f) => f.qualifiedName === `${clsName}.${mName}` || f.name === mName
        );
        const line = sf.getLineAndCharacterOfPosition(member.getStart(sf)).line + 1;
        routeCounter++;
        registerRouteBinding(
          {
            id: `route::${routeCounter}::${method}::${fullPath}`,
            method,
            mountPath: ctrlPrefix,
            routePath: localPath,
            fullPath,
            routerFilePath: file.absPath,
            routerRelativePath: file.relPath,
            routerLine: line,
            handlerFunctionId: handlerFn?.id,
            middlewares: [],
          },
          handlerFn
        );
      }
    }

    // 2c. Express / Fastify / Hono / Koa call-based routes
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression)
      ) {
        const objText = node.expression.expression.getText(sf);
        const method = node.expression.name.text.toLowerCase();
        if (
          ["get", "post", "put", "patch", "delete"].includes(method) &&
          (objText === "router" ||
            objText === "app" ||
            objText === "fastify" ||
            objText === "server" ||
            objText === "hono" ||
            objText === "api" ||
            objText.endsWith("Router") ||
            objText.endsWith("App"))
        ) {
          const arg0 = node.arguments[0];
          if (
            arg0 &&
            (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0))
          ) {
            const routePath = arg0.text;
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            const handlerArgs = node.arguments.slice(1);
            const middlewares: string[] = [];
            let handlerFn: FunctionFlow | undefined;

            for (let i = 0; i < handlerArgs.length; i++) {
              const arg = handlerArgs[i];
              const isLast = i === handlerArgs.length - 1;
              if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
                const inlineName = `${method.toUpperCase()} ${routePath}`;
                handlerFn = (functionsByFile.get(file.absPath) ?? []).find(
                  (f) => f.name === inlineName
                );
              } else if (ts.isPropertyAccessExpression(arg) && ts.isIdentifier(arg.expression)) {
                const resolved = resolveCallee(
                  file.absPath,
                  arg.getText(sf),
                  arg.expression.text,
                  arg.name.text
                );
                if (isLast) {
                  handlerFn = resolved;
                } else {
                  middlewares.push(arg.getText(sf));
                }
              } else if (ts.isIdentifier(arg)) {
                const resolved = resolveCallee(file.absPath, arg.text);
                if (isLast && resolved) {
                  handlerFn = resolved;
                } else {
                  middlewares.push(arg.text);
                }
              }
            }

            for (const mountPath of mountPaths) {
              const fullPath = joinPaths(mountPath, routePath);
              routeCounter++;
              registerRouteBinding(
                {
                  id: `route::${routeCounter}::${method.toUpperCase()}::${fullPath}`,
                  method: method.toUpperCase(),
                  mountPath,
                  routePath,
                  fullPath,
                  routerFilePath: file.absPath,
                  routerRelativePath: file.relPath,
                  routerLine: line,
                  handlerFunctionId: handlerFn?.id,
                  middlewares,
                },
                handlerFn
              );
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

    // 2d. Python FastAPI / Flask / Django router mounts & routes
    const pyMountMap = new Map<string, string[]>();
    for (const pyFile of pyScannedFiles) {
      const py = pythonFiles.get(pyFile.absPath);
      if (!py) continue;
      const pyImps = importsByFile.get(pyFile.absPath) ?? [];
      for (const m of py.mounts) {
        if (m.targetModulePath) {
          const resolved = resolvePythonModule(
            pyFile.absPath,
            m.targetModulePath,
            "*",
            pyScannedFiles
          );
          if (resolved) {
            const list = pyMountMap.get(resolved.targetAbsPath) ?? [];
            list.push(m.prefix);
            pyMountMap.set(resolved.targetAbsPath, list);
          }
        } else if (m.targetLocalName) {
          const imp = pyImps.find((b) => b.localName === m.targetLocalName);
          if (imp) {
            const list = pyMountMap.get(imp.targetAbsPath) ?? [];
            list.push(m.prefix);
            pyMountMap.set(imp.targetAbsPath, list);
          }
        }
      }
    }

    for (const pyFile of pyScannedFiles) {
      const py = pythonFiles.get(pyFile.absPath);
      if (!py) continue;
      const mountedPrefixes = pyMountMap.get(pyFile.absPath) ?? [""];

      for (const r of py.routes) {
        const localRouterPrefix = py.routerPrefixes.get(r.routerVarName) ?? "";
        let handlerFn = r.handlerFunctionId
          ? functionsById.get(r.handlerFunctionId)
          : undefined;

        if (!handlerFn && r.handlerRefName) {
          const parts = r.handlerRefName.split(".");
          handlerFn =
            parts.length === 2
              ? resolveCallee(pyFile.absPath, r.handlerRefName, parts[0], parts[1])
              : resolveCallee(pyFile.absPath, r.handlerRefName);
        }

        for (const mp of mountedPrefixes) {
          const combinedPrefix = joinPaths(mp, localRouterPrefix);
          const fullPath = joinPaths(combinedPrefix, r.localPath);
          routeCounter++;
          registerRouteBinding(
            {
              id: `route::${routeCounter}::${r.method}::${fullPath}`,
              method: r.method,
              mountPath: combinedPrefix,
              routePath: r.localPath,
              fullPath,
              routerFilePath: pyFile.absPath,
              routerRelativePath: pyFile.relPath,
              routerLine: r.line,
              handlerFunctionId: handlerFn?.id,
              middlewares: [],
            },
            handlerFn
          );
        }
      }
    }

    // 2e. Go (Gin/Echo/Fiber/Chi/net-http) & Java (Spring Boot) routes
    for (const gjFile of [...goScannedFiles, ...javaScannedFiles]) {
      const gj = goJavaFiles.get(gjFile.absPath);
      if (!gj) continue;

      for (const r of gj.routes) {
        let handlerFn = r.handlerFunctionId
          ? functionsById.get(r.handlerFunctionId)
          : undefined;

        if (!handlerFn && r.handlerRefName) {
          const parts = r.handlerRefName.split(".");
          handlerFn =
            parts.length === 2
              ? resolveCallee(gjFile.absPath, r.handlerRefName, parts[0], parts[1])
              : resolveCallee(gjFile.absPath, r.handlerRefName);
          // Fallback: search Go handlers across project by method name if receiver var name differs (e.g. `userHandler.GetUser`)
          if (!handlerFn && parts.length === 2) {
            const meth = parts[1];
            handlerFn = [...functionsById.values()].find(
              (f) => f.filePath.endsWith(".go") && f.name === meth
            );
          }
        }

        routeCounter++;
        registerRouteBinding(
          {
            id: `route::${routeCounter}::${r.method}::${r.fullPath}`,
            method: r.method,
            mountPath: "",
            routePath: r.fullPath,
            fullPath: r.fullPath,
            routerFilePath: gjFile.absPath,
            routerRelativePath: gjFile.relPath,
            routerLine: r.line,
            handlerFunctionId: handlerFn?.id,
            middlewares: [],
          },
          handlerFn
        );
      }
    }

  // 3. Match HTTP calls to backend routes (pick highest match score!)
  const httpCallMatches = new Map<
    string,
    { route: ExpressRouteBinding; proxyRule?: ProxyRule }
  >();
  const unmatchedHttpCalls: UnmatchedHttpCall[] = [];

  for (const fn of functionsById.values()) {
    for (const httpCall of fn.httpCalls) {
      let matched:
        | { route: ExpressRouteBinding; proxyRule?: ProxyRule; score: number }
        | undefined;
      for (const route of routes) {
        if (route.method !== httpCall.method) continue;
        const res = matchHttpPathToRoute(
          httpCall.normalizedPath,
          route.fullPath,
          proxyRules
        );
        if (res.matched && (!matched || res.score > matched.score)) {
          matched = { route, proxyRule: res.proxyRule, score: res.score };
        }
      }
      const key = `${fn.id}::${httpCall.nodeId ?? httpCall.line}`;
      if (matched) {
        httpCallMatches.set(key, {
          route: matched.route,
          proxyRule: matched.proxyRule,
        });
      } else if (routes.length > 0) {
        unmatchedHttpCalls.push({
          functionId: fn.id,
          nodeId: httpCall.nodeId,
          method: httpCall.method,
          rawPath: httpCall.rawPath,
          normalizedPath: httpCall.normalizedPath,
          filePath: fn.filePath,
          relativePath: fn.relativePath,
          line: httpCall.line,
        });
      }
    }
  }

  // 4. Build End-to-End Flows (Swimlane + Sequence Diagram) from key entry points
  const endToEndFlows: Record<string, EndToEndFlow> = {};
  const entryPoints: EntryPoint[] = [];

  const summarizeBranches = (fn: FunctionFlow): string | undefined => {
    const decisions = fn.nodes.filter((n) => n.kind === "decision").length;
    const loops = fn.nodes.filter((n) => n.kind === "loop").length;
    const parts: string[] = [];
    if (decisions > 0) parts.push(`${decisions} branch${decisions > 1 ? "es" : ""}`);
    if (loops > 0) parts.push(`${loops} loop${loops > 1 ? "s" : ""}`);
    if (fn.isStub) parts.push("stub/fake");
    return parts.length > 0 ? parts.join(" · ") : undefined;
  };

  const buildE2EFlow = (
    flowId: string,
    title: string,
    subtitle: string,
    entryPointId: string,
    entryKind: EntryPoint["kind"],
    startFn?: FunctionFlow,
    startRoute?: ExpressRouteBinding
  ): EndToEndFlow => {
    const steps: SwimlaneStep[] = [];
    const edges: SwimlaneEdge[] = [];
    const participantsMap = new Map<string, SequenceParticipant>();
    const messages: SequenceMessage[] = [];
    const visitedFns = new Set<string>();
    const tracedStepByFnId = new Map<string, string>();
    let stepSeq = 0;
    let edgeSeq = 0;
    let msgSeq = 0;

    const ensureParticipant = (
      id: string,
      label: string,
      sublabel: string,
      layer: LayerKind,
      filePath?: string
    ): string => {
      if (!participantsMap.has(id)) {
        participantsMap.set(id, { id, label, sublabel, layer, filePath });
      }
      return id;
    };

    const addEdge = (
      source: string,
      target: string,
      kind: SwimlaneEdge["kind"],
      label?: string
    ) => {
      if (edges.some((e) => e.source === source && e.target === target && e.label === label)) {
        return;
      }
      edgeSeq++;
      edges.push({ id: `${flowId}::se_${edgeSeq}`, source, target, kind, label });
    };

    const addSeqMessage = (msg: Omit<SequenceMessage, "id" | "order">) => {
      msgSeq++;
      messages.push({ id: `${flowId}::sm_${msgSeq}`, order: msgSeq, ...msg });
    };

    const fnParticipantId = (fn: FunctionFlow): string => {
      const base = path.basename(fn.relativePath);
      return ensureParticipant(
        `p::file::${fn.relativePath}`,
        base,
        fn.relativePath,
        fn.layer,
        fn.filePath
      );
    };

    const traceFunction = (
      fn: FunctionFlow,
      callerStepId?: string,
      callerParticipantId?: string,
      edgeLabel?: string,
      edgeKind: SwimlaneEdge["kind"] = "call",
      depth = 0
    ): string => {
      const existingStepId = tracedStepByFnId.get(fn.id);
      if (existingStepId) {
        if (callerStepId) {
          addEdge(callerStepId, existingStepId, edgeKind, edgeLabel);
        }
        return existingStepId;
      }

      stepSeq++;
      const stepId = `${flowId}::step_${stepSeq}`;
      tracedStepByFnId.set(fn.id, stepId);
      const modLabel = path.basename(fn.relativePath);
      const myParticipant = fnParticipantId(fn);

      steps.push({
        id: stepId,
        layer: fn.layer,
        laneTitle: LANE_TITLES[fn.layer],
        moduleLabel: modLabel,
        title: fn.qualifiedName,
        badge: fn.isStub
          ? "STUB"
          : fn.routeInfo
          ? `${fn.routeInfo.method} HANDLER`
          : fn.kind === "handler"
          ? "UI HANDLER"
          : fn.isAsync
          ? "ASYNC FN"
          : "FUNCTION",
        codeLabel: fn.signature,
        fullCode: `${fn.relativePath}:${fn.startLine}\n${fn.signature}`,
        nodeKind: fn.isStub ? "process" : fn.isAsync ? "async" : "call",
        functionId: fn.id,
        filePath: fn.filePath,
        relativePath: fn.relativePath,
        line: fn.startLine,
        endLine: fn.endLine,
        isAsync: fn.isAsync,
        isStub: fn.isStub,
        branchSummary: summarizeBranches(fn),
        complexity: fn.cyclomaticComplexity,
      });

      if (callerStepId) {
        addEdge(callerStepId, stepId, edgeKind, edgeLabel);
      }
      if (callerParticipantId) {
        addSeqMessage({
          from: callerParticipantId,
          to: myParticipant,
          label: edgeLabel ? `${edgeLabel}` : `${fn.name}()`,
          badge: fn.isAsync ? "await" : undefined,
          kind: fn.isAsync ? "async" : "sync",
          functionId: fn.id,
          filePath: fn.filePath,
          line: fn.startLine,
        });
      }

      if (visitedFns.has(fn.id) || depth > 8) {
        return stepId;
      }
      visitedFns.add(fn.id);

      // Follow outgoing project calls in order of appearance in CFG
      for (const node of fn.nodes) {
        if (node.targetFunctionId) {
          const targetFn = functionsById.get(node.targetFunctionId);
          if (targetFn) {
            traceFunction(
              targetFn,
              stepId,
              myParticipant,
              `${targetFn.name}()`,
              "call",
              depth + 1
            );
          }
        }
      }

      // Follow outgoing HTTP calls -> Proxy -> Express Route -> Controller...
      for (const httpCall of fn.httpCalls) {
        const key = `${fn.id}::${httpCall.nodeId ?? httpCall.line}`;
        const match = httpCallMatches.get(key);

        if (match) {
          let prevStepId = stepId;
          let prevPart = myParticipant;

          if (match.proxyRule) {
            stepSeq++;
            const proxyStepId = `${flowId}::step_${stepSeq}`;
            const proxyPart = ensureParticipant(
              `p::proxy::${match.proxyRule.prefix}`,
              `Proxy ${match.proxyRule.prefix}`,
              match.proxyRule.relativePath,
              "proxy",
              match.proxyRule.filePath
            );
            const proxyBase = path.basename(match.proxyRule.relativePath).toLowerCase();
            const proxyBadge =
              proxyBase.endsWith(".conf") || proxyBase.includes("nginx")
                ? "NGINX PROXY"
                : proxyBase.startsWith("next.config.")
                  ? "NEXT REWRITE"
                  : "VITE PROXY";
            steps.push({
              id: proxyStepId,
              layer: "proxy",
              laneTitle: LANE_TITLES.proxy,
              moduleLabel: path.basename(match.proxyRule.relativePath),
              title: `${match.proxyRule.prefix} → ${match.route.fullPath}`,
              badge: proxyBadge,
              codeLabel: `rewrite ${httpCall.normalizedPath} → ${match.route.fullPath}`,
              fullCode: `Target: ${match.proxyRule.target}\nPrefix: ${match.proxyRule.prefix}`,
              nodeKind: "http",
              filePath: match.proxyRule.filePath,
              relativePath: match.proxyRule.relativePath,
              line: match.proxyRule.line,
              httpMethod: httpCall.method,
              httpPath: httpCall.normalizedPath,
            });
            addEdge(prevStepId, proxyStepId, "http", `${httpCall.method} ${httpCall.normalizedPath}`);
            addSeqMessage({
              from: prevPart,
              to: proxyPart,
              label: `${httpCall.method} ${httpCall.normalizedPath}`,
              badge: "HTTP",
              kind: "http",
              filePath: fn.filePath,
              line: httpCall.line,
            });
            prevStepId = proxyStepId;
            prevPart = proxyPart;
          }

          // Express Route step
          stepSeq++;
          const routeStepId = `${flowId}::step_${stepSeq}`;
          const routerPart = ensureParticipant(
            `p::file::${match.route.routerRelativePath}`,
            path.basename(match.route.routerRelativePath),
            match.route.routerRelativePath,
            "backend",
            match.route.routerFilePath
          );
          steps.push({
            id: routeStepId,
            layer: "backend",
            laneTitle: LANE_TITLES.backend,
            moduleLabel: path.basename(match.route.routerRelativePath),
            title: `${match.route.method} ${match.route.fullPath}`,
            badge: `ROUTE ${match.route.method}`,
            codeLabel: `router.${match.route.method.toLowerCase()}("${match.route.routePath}")`,
            fullCode: `${match.route.routerRelativePath}:${match.route.routerLine}\n${match.route.method} ${match.route.fullPath}`,
            nodeKind: "http",
            functionId: match.route.handlerFunctionId,
            filePath: match.route.routerFilePath,
            relativePath: match.route.routerRelativePath,
            line: match.route.routerLine,
            httpMethod: match.route.method,
            httpPath: match.route.fullPath,
          });
          addEdge(
            prevStepId,
            routeStepId,
            match.proxyRule ? "proxy" : "http",
            `${match.route.method} ${match.route.fullPath}`
          );
          addSeqMessage({
            from: prevPart,
            to: routerPart,
            label: `${match.route.method} ${match.route.fullPath}`,
            badge: match.proxyRule ? "PROXY" : "HTTP",
            kind: match.proxyRule ? "proxy" : "http",
            functionId: match.route.handlerFunctionId,
            filePath: match.route.routerFilePath,
            line: match.route.routerLine,
          });

          if (match.route.handlerFunctionId) {
            const handler = functionsById.get(match.route.handlerFunctionId);
            if (handler) {
              traceFunction(
                handler,
                routeStepId,
                routerPart,
                `${handler.name}(req, res)`,
                "route",
                depth + 1
              );
            }
          }

          // Return response back to caller in Sequence Diagram
          addSeqMessage({
            from: routerPart,
            to: myParticipant,
            label: `JSON Response`,
            badge: "200 / ERR",
            kind: "return",
            filePath: fn.filePath,
            line: httpCall.line,
          });
        } else {
          // Unmatched external or broken HTTP call
          stepSeq++;
          const extStepId = `${flowId}::step_${stepSeq}`;
          const extPart = ensureParticipant(
            `p::http::${httpCall.normalizedPath}`,
            `HTTP ${httpCall.normalizedPath}`,
            "Unmatched endpoint",
            "proxy"
          );
          steps.push({
            id: extStepId,
            layer: "proxy",
            laneTitle: LANE_TITLES.proxy,
            moduleLabel: "External / Unmatched",
            title: `${httpCall.method} ${httpCall.normalizedPath}`,
            badge: `HTTP ${httpCall.method}`,
            codeLabel: httpCall.snippet,
            fullCode: httpCall.snippet,
            nodeKind: "http",
            filePath: fn.filePath,
            relativePath: fn.relativePath,
            line: httpCall.line,
            httpMethod: httpCall.method,
            httpPath: httpCall.normalizedPath,
          });
          addEdge(stepId, extStepId, "http", `${httpCall.method} ${httpCall.normalizedPath}`);
          addSeqMessage({
            from: myParticipant,
            to: extPart,
            label: `${httpCall.method} ${httpCall.normalizedPath}`,
            badge: "HTTP",
            kind: "http",
            filePath: fn.filePath,
            line: httpCall.line,
          });
        }
      }

      // Follow SQL Queries -> Database Table
      for (const q of fn.sqlQueries) {
        stepSeq++;
        const dbStepId = `${flowId}::step_${stepSeq}`;
        const dbPart = ensureParticipant(
          `p::db::${q.table}`,
          `DB: ${q.table}`,
          "PostgreSQL Table",
          "database"
        );
        steps.push({
          id: dbStepId,
          layer: "database",
          laneTitle: LANE_TITLES.database,
          moduleLabel: `Table: ${q.table}`,
          title: `${q.op} ${q.table}`,
          badge: `SQL ${q.op}`,
          codeLabel: q.snippet,
          fullCode: q.snippet,
          nodeKind: "sql",
          filePath: fn.filePath,
          relativePath: fn.relativePath,
          line: q.line,
          sqlOp: q.op,
          sqlTable: q.table,
          isAsync: true,
        });
        addEdge(stepId, dbStepId, "sql", `SQL ${q.op}`);
        addSeqMessage({
          from: myParticipant,
          to: dbPart,
          label: `${q.op} FROM ${q.table}`,
          badge: "SQL",
          kind: "sql",
          filePath: fn.filePath,
          line: q.line,
          detail: q.snippet,
        });
        addSeqMessage({
          from: dbPart,
          to: myParticipant,
          label: `rows[]`,
          kind: "return",
          filePath: fn.filePath,
          line: q.line,
        });
      }

      if (callerParticipantId && callerParticipantId !== myParticipant) {
        addSeqMessage({
          from: myParticipant,
          to: callerParticipantId,
          label: fn.returnType ? `return ${fn.returnType}` : `return`,
          kind: "return",
          filePath: fn.filePath,
          line: fn.endLine,
        });
      }

      return stepId;
    };

    if (startRoute) {
      const clientPart = ensureParticipant(
        "p::client",
        "HTTP Client",
        "Incoming Request",
        "frontend"
      );
      const routerPart = ensureParticipant(
        `p::file::${startRoute.routerRelativePath}`,
        path.basename(startRoute.routerRelativePath),
        startRoute.routerRelativePath,
        "backend",
        startRoute.routerFilePath
      );

      stepSeq++;
      const reqStepId = `${flowId}::step_${stepSeq}`;
      steps.push({
        id: reqStepId,
        layer: "frontend",
        laneTitle: LANE_TITLES.frontend,
        moduleLabel: "Client Request",
        title: `${startRoute.method} ${startRoute.fullPath}`,
        badge: `HTTP ${startRoute.method}`,
        codeLabel: `${startRoute.method} ${startRoute.fullPath}`,
        fullCode: `Incoming HTTP ${startRoute.method} request to ${startRoute.fullPath}`,
        nodeKind: "http",
        httpMethod: startRoute.method,
        httpPath: startRoute.fullPath,
      });

      stepSeq++;
      const routeStepId = `${flowId}::step_${stepSeq}`;
      steps.push({
        id: routeStepId,
        layer: "backend",
        laneTitle: LANE_TITLES.backend,
        moduleLabel: path.basename(startRoute.routerRelativePath),
        title: `${startRoute.method} ${startRoute.fullPath}`,
        badge: "ROUTER",
        codeLabel: `router.${startRoute.method.toLowerCase()}("${startRoute.routePath}")`,
        fullCode: `${startRoute.routerRelativePath}:${startRoute.routerLine}`,
        nodeKind: "http",
        functionId: startRoute.handlerFunctionId,
        filePath: startRoute.routerFilePath,
        relativePath: startRoute.routerRelativePath,
        line: startRoute.routerLine,
        httpMethod: startRoute.method,
        httpPath: startRoute.fullPath,
      });
      addEdge(reqStepId, routeStepId, "http", `${startRoute.method} ${startRoute.fullPath}`);
      addSeqMessage({
        from: clientPart,
        to: routerPart,
        label: `${startRoute.method} ${startRoute.fullPath}`,
        badge: "HTTP",
        kind: "http",
        filePath: startRoute.routerFilePath,
        line: startRoute.routerLine,
      });

      if (startRoute.handlerFunctionId) {
        const handler = functionsById.get(startRoute.handlerFunctionId);
        if (handler) {
          traceFunction(
            handler,
            routeStepId,
            routerPart,
            `${handler.name}(req, res)`,
            "route",
            0
          );
        }
      }

      addSeqMessage({
        from: routerPart,
        to: clientPart,
        label: "HTTP JSON Response",
        badge: "RES",
        kind: "return",
        filePath: startRoute.routerFilePath,
        line: startRoute.routerLine,
      });
    } else if (startFn) {
      traceFunction(startFn);
    }

    const layerOrder: LayerKind[] = [
      "frontend",
      "proxy",
      "backend",
      "database",
      "shared",
    ];
    const usedLayers = layerOrder.filter((l) => steps.some((s) => s.layer === l));

    return {
      id: flowId,
      title,
      subtitle,
      entryPointId,
      entryKind,
      startFunctionId: startFn?.id ?? startRoute?.handlerFunctionId,
      layers: usedLayers,
      steps,
      edges,
      sequence: {
        participants: [...participantsMap.values()],
        messages,
      },
    };
  };

  // A) Backend HTTP Route Entry Points
  for (const route of routes) {
    const epId = `ep::route::${route.id}`;
    const flowId = `e2e::route::${route.id}`;
    const handler = route.handlerFunctionId
      ? functionsById.get(route.handlerFunctionId)
      : undefined;
    const flow = buildE2EFlow(
      flowId,
      `${route.method} ${route.fullPath}`,
      handler
        ? `${path.basename(route.routerRelativePath)} → ${handler.qualifiedName}`
        : route.routerRelativePath,
      epId,
      "http-route",
      undefined,
      route
    );
    endToEndFlows[flowId] = flow;
    entryPoints.push({
      id: epId,
      kind: "http-route",
      label: `${route.method} ${route.fullPath}`,
      sublabel: handler ? handler.qualifiedName : path.basename(route.routerRelativePath),
      layer: "backend",
      functionId: handler?.id,
      endToEndFlowId: flowId,
      filePath: route.routerFilePath,
      relativePath: route.routerRelativePath,
      line: route.routerLine,
      httpMethod: route.method,
      httpPath: route.fullPath,
      complexity: handler?.cyclomaticComplexity,
      isStub: handler?.isStub,
    });
  }

  // B) Frontend UI Handlers, Effects & API Client functions
  for (const fn of functionsById.values()) {
    const isEffect = fn.name.startsWith("useEffect#");
    const isUiHandler = fn.kind === "handler" && !isEffect;
    const isApiClient =
      fn.layer === "frontend" &&
      (fn.httpCalls.length > 0 || fn.relativePath.toLowerCase().includes("api."));

    if (isUiHandler || isEffect || isApiClient) {
      const kind: EntryPoint["kind"] = isUiHandler
        ? "ui-handler"
        : isEffect
        ? "react-effect"
        : "api-client";
      const epId = `ep::fn::${fn.id}`;
      const flowId = `e2e::fn::${fn.id}`;
      const flow = buildE2EFlow(
        flowId,
        fn.qualifiedName,
        `${fn.relativePath}:${fn.startLine}`,
        epId,
        kind,
        fn
      );
      endToEndFlows[flowId] = flow;
      entryPoints.push({
        id: epId,
        kind,
        label: fn.qualifiedName,
        sublabel: path.basename(fn.relativePath),
        layer: fn.layer,
        functionId: fn.id,
        endToEndFlowId: flowId,
        filePath: fn.filePath,
        relativePath: fn.relativePath,
        line: fn.startLine,
        complexity: fn.cyclomaticComplexity,
        isStub: fn.isStub,
      });
    } else if (fn.isExported || fn.calleeIds.length > 0 || fn.cyclomaticComplexity > 1) {
      const epId = `ep::fn::${fn.id}`;
      const flowId = `e2e::fn::${fn.id}`;
      const flow = buildE2EFlow(
        flowId,
        fn.qualifiedName,
        `${fn.relativePath}:${fn.startLine}`,
        epId,
        fn.isExported ? "exported-fn" : "function",
        fn
      );
      endToEndFlows[flowId] = flow;
      entryPoints.push({
        id: epId,
        kind: fn.isExported ? "exported-fn" : "function",
        label: fn.qualifiedName,
        sublabel: path.basename(fn.relativePath),
        layer: fn.layer,
        functionId: fn.id,
        endToEndFlowId: flowId,
        filePath: fn.filePath,
        relativePath: fn.relativePath,
        line: fn.startLine,
        complexity: fn.cyclomaticComplexity,
        isStub: fn.isStub,
      });
    }
  }

  return {
    entryPoints,
    endToEndFlows,
    proxyRules,
    routes,
    unmatchedHttpCalls,
  };
}
