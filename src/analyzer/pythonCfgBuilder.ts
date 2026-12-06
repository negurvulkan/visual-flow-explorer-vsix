import * as path from "node:path";
import type {
  CfgEdge,
  CfgEdgeKind,
  CfgNode,
  CfgNodeKind,
  FunctionFlow,
  HttpCallRef,
  SqlQueryRef,
} from "../shared/flowTypes";
import type { AnalyzedFunctionRaw, CallReference } from "./cfgBuilder";
import { normalizeHttpPath } from "./cfgBuilder";
import type { ScannedFile } from "./fileScanner";
import { parsePythonModule, type PyStmt } from "./pythonParser";

export interface PyImportSpec {
  kind: "import" | "from";
  modulePath: string; // e.g. "app.services.users" or ".service"
  localName: string;
  importedName: string; // "*" for module import, or specific symbol name
  line: number;
}

export interface PyRouterMount {
  targetLocalName: string; // e.g. "users_router" or "users_bp"
  targetModulePath?: string; // e.g. for Django include("users.urls")
  prefix: string;
  line: number;
}

export interface PyRouteDeclaration {
  method: string;
  localPath: string;
  routerVarName: string; // "app" | "router" | "bp" | "urlpatterns"
  handlerFunctionId?: string;
  handlerRefName?: string; // for Django path("...", views.get_user)
  line: number;
}

export interface AnalyzedPythonFile {
  functions: AnalyzedFunctionRaw[];
  imports: PyImportSpec[];
  routerPrefixes: Map<string, string>; // routerVar -> prefix (from APIRouter(prefix=...) / Blueprint(..., url_prefix=...))
  mounts: PyRouterMount[];
  routes: PyRouteDeclaration[];
}

interface ExitPoint {
  nodeId: string;
  kind: CfgEdgeKind;
  label?: string;
}

interface LoopContext {
  continueTarget: string;
  breakExits: ExitPoint[];
}

interface TryContext {
  groupId: string;
  catchEntryId?: string;
  errorSources: string[];
}

function cleanText(text: string, maxLen = 64): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= maxLen ? single : single.slice(0, maxLen - 1).trimEnd() + "…";
}

/**
 * Normalizes Python route parameters like `/users/{user_id}` (FastAPI) or
 * `/users/<int:user_id>` (Flask/Django) into Express-compatible `/users/:user_id`
 * so cross-language Frontend (fetch/axios) <-> Python Backend matching works seamlessly!
 */
export function normalizePythonRoutePath(raw: string): string {
  let p = raw.trim();
  // FastAPI: {id} or {id:int} -> :id
  p = p.replace(/\{([A-Za-z_][A-Za-z0-9_]*)(?::[^}]+)?\}/g, ":$1");
  // Flask / Django: <int:id> or <id> -> :id
  p = p.replace(/<(?:[A-Za-z_][A-Za-z0-9_]*:)?([A-Za-z_][A-Za-z0-9_]*)>/g, ":$1");
  if (!p.startsWith("/")) {
    p = "/" + p;
  }
  if (p.length > 1 && p.endsWith("/")) {
    p = p.slice(0, -1);
  }
  return p;
}

function detectPyHttpCall(
  text: string,
  line: number
): Omit<HttpCallRef, "nodeId"> | null {
  // requests.get("...") / httpx.post(f"...") / client.get(...) / session.get(...)
  const m = text.match(
    /\b(?:requests|httpx|client|http_client|session|aiohttp)\.(get|post|put|patch|delete|head|options)\s*\(\s*[fFrRuUbB]?["'`]([^"'`]+)["'`]/i
  );
  if (!m) return null;
  const method = m[1].toUpperCase();
  const rawPath = m[2].replace(/\{[^}]+\}/g, ":param");
  return {
    method,
    rawPath,
    normalizedPath: normalizeHttpPath(rawPath),
    line,
    snippet: cleanText(text, 100),
  };
}

const DJANGO_OP_MAP: Record<string, string> = {
  all: "SELECT",
  filter: "SELECT",
  get: "SELECT",
  first: "SELECT",
  count: "SELECT",
  exists: "SELECT",
  values: "SELECT",
  create: "INSERT",
  bulk_create: "INSERT",
  update: "UPDATE",
  update_or_create: "UPSERT",
  get_or_create: "SELECT",
  delete: "DELETE",
};

function detectPySqlQuery(
  text: string,
  line: number
): Omit<SqlQueryRef, "nodeId"> | null {
  const cleaned = text.replace(/\s+/g, " ").trim();

  // 1. Raw SQL inside execute / fetch / fetchrow / fetchval / text(...)
  const selectM = cleaned.match(
    /\bSELECT\b[\s\S]*?\bFROM\s+["'`]?([a-zA-Z_][a-zA-Z0-9_]*)["'`]?/i
  );
  if (selectM) {
    return { op: "SELECT", table: selectM[1].toLowerCase(), line, snippet: cleanText(cleaned, 110) };
  }
  const insertM = cleaned.match(/\bINSERT\s+INTO\s+["'`]?([a-zA-Z_][a-zA-Z0-9_]*)["'`]?/i);
  if (insertM) {
    return { op: "INSERT", table: insertM[1].toLowerCase(), line, snippet: cleanText(cleaned, 110) };
  }
  const updateM = cleaned.match(/\bUPDATE\s+["'`]?([a-zA-Z_][a-zA-Z0-9_]*)["'`]?/i);
  if (updateM) {
    return { op: "UPDATE", table: updateM[1].toLowerCase(), line, snippet: cleanText(cleaned, 110) };
  }
  const deleteM = cleaned.match(/\bDELETE\s+FROM\s+["'`]?([a-zA-Z_][a-zA-Z0-9_]*)["'`]?/i);
  if (deleteM) {
    return { op: "DELETE", table: deleteM[1].toLowerCase(), line, snippet: cleanText(cleaned, 110) };
  }

  // 2. SQLAlchemy / SQLModel: select(User) / db.query(User) / session.get(User, id)
  const sqlaSelect = cleaned.match(
    /\b(?:select|query)\s*\(\s*([A-Z][A-Za-z0-9_]*)\b/
  );
  if (sqlaSelect) {
    return {
      op: "SELECT",
      table: sqlaSelect[1].toLowerCase(),
      line,
      snippet: cleanText(cleaned, 110),
    };
  }
  const sqlaGet = cleaned.match(
    /\b(?:db|session|sess)\.(get|add|delete|merge)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)/
  );
  if (sqlaGet) {
    const method = sqlaGet[1];
    const target = sqlaGet[2];
    const op =
      method === "get"
        ? "SELECT"
        : method === "add"
          ? "INSERT"
          : method === "merge"
            ? "UPDATE"
            : "DELETE";
    return { op, table: target.toLowerCase(), line, snippet: cleanText(cleaned, 110) };
  }

  // 3. Django ORM: User.objects.filter(...) / Country.objects.all()
  const djangoM = cleaned.match(
    /\b([A-Z][A-Za-z0-9_]*)\.objects\.([a-z_]+)\s*\(/
  );
  if (djangoM && djangoM[2] in DJANGO_OP_MAP) {
    return {
      op: DJANGO_OP_MAP[djangoM[2]],
      table: djangoM[1].toLowerCase(),
      line,
      snippet: cleanText(cleaned, 110),
    };
  }

  return null;
}

function detectPyHttpResponse(
  text: string
): { badge: string; label: string } | null {
  const httpExc = text.match(/HTTPException\s*\([\s\S]*?status_code\s*=\s*(\d{3})/);
  if (httpExc) {
    return { badge: `HTTP ${httpExc[1]}`, label: `Raise HTTP ${httpExc[1]}` };
  }
  const abortM = text.match(/\babort\s*\(\s*(\d{3})/);
  if (abortM) {
    return { badge: `HTTP ${abortM[1]}`, label: `Flask abort(${abortM[1]})` };
  }
  if (/\b(?:JSONResponse|JsonResponse|jsonify)\s*\(/.test(text)) {
    const codeM = text.match(/status(?:_code)?\s*=\s*(\d{3})/);
    const code = codeM ? codeM[1] : "200";
    return { badge: `RES ${code}`, label: `Return JSON (${code})` };
  }
  return null;
}

const PY_BUILTINS = new Set([
  "print",
  "len",
  "str",
  "int",
  "float",
  "bool",
  "list",
  "dict",
  "set",
  "tuple",
  "range",
  "enumerate",
  "zip",
  "map",
  "filter",
  "sorted",
  "sum",
  "min",
  "max",
  "any",
  "all",
  "isinstance",
  "issubclass",
  "type",
  "super",
  "open",
  "hasattr",
  "getattr",
  "setattr",
  "ValueError",
  "TypeError",
  "KeyError",
  "RuntimeError",
  "Exception",
  "HTTPException",
  "JSONResponse",
  "JsonResponse",
  "jsonify",
  "select",
  "text",
  "Depends",
]);

function extractPyPrimaryCall(
  text: string
): { calleeName: string; objectName?: string; memberName?: string; isAsync: boolean } | null {
  const isAsync = /\bawait\b/.test(text);
  // Check member calls first: service.get_user(...) or self.repo.find_all(...)
  const selfMember = text.match(
    /\bself\.([a-zA-Z_][a-zA-Z0-9_]*)\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/
  );
  if (
    selfMember &&
    !["db", "session", "client", "logger", "log"].includes(selfMember[1])
  ) {
    return {
      calleeName: `${selfMember[1]}.${selfMember[2]}`,
      objectName: selfMember[1],
      memberName: selfMember[2],
      isAsync,
    };
  }

  const memberRe = /\b([a-zA-Z_][a-zA-Z0-9_]*)\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = memberRe.exec(text)) !== null) {
    const obj = m[1];
    const mem = m[2];
    if (
      [
        "self",
        "cls",
        "os",
        "sys",
        "json",
        "math",
        "re",
        "datetime",
        "logging",
        "logger",
        "db",
        "session",
        "cursor",
        "conn",
        "requests",
        "httpx",
        "app",
        "router",
        "bp",
      ].includes(obj) ||
      [
        "append",
        "extend",
        "get",
        "items",
        "keys",
        "values",
        "split",
        "strip",
        "join",
        "lower",
        "upper",
        "format",
        "json",
        "scalars",
        "all",
        "first",
        "one_or_none",
        "fetchall",
        "fetchone",
        "commit",
        "refresh",
      ].includes(mem)
    ) {
      continue;
    }
    return {
      calleeName: `${obj}.${mem}`,
      objectName: obj,
      memberName: mem,
      isAsync,
    };
  }

  // Direct function call: get_country(id)
  const fnRe = /(?<![.\w])([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g;
  while ((m = fnRe.exec(text)) !== null) {
    const name = m[1];
    if (PY_BUILTINS.has(name)) continue;
    return { calleeName: name, isAsync };
  }

  return null;
}

function computePyComplexity(stmts: PyStmt[]): number {
  let cc = 1;
  const walk = (list: PyStmt[]) => {
    for (const s of list) {
      if (s.kind === "def" || s.kind === "class") continue;
      if (
        s.kind === "if" ||
        s.kind === "elif" ||
        s.kind === "for" ||
        s.kind === "while" ||
        s.kind === "case" ||
        s.kind === "except"
      ) {
        cc++;
      }
      if (s.headerExpr) {
        const boolOps = s.headerExpr.match(/\b(?:and|or)\b/g);
        if (boolOps) cc += boolOps.length;
      }
      if (s.body.length > 0) walk(s.body);
    }
  };
  walk(stmts);
  return cc;
}

function isDocstringStmt(stmt: PyStmt): boolean {
  return (
    stmt.kind === "stmt" &&
    (/^"""[\s\S]*"""$/.test(stmt.text) || /^'''[\s\S]*'''$/.test(stmt.text))
  );
}

class PythonCfgBuilder {
  private readonly fnId: string;
  private readonly nodes: CfgNode[] = [];
  private readonly edges: CfgEdge[] = [];
  private readonly calls: CallReference[] = [];
  private readonly httpCalls: HttpCallRef[] = [];
  private readonly sqlQueries: SqlQueryRef[] = [];
  private readonly unprotectedAwaitNodes: AnalyzedFunctionRaw["unprotectedAwaitNodes"] = [];
  private readonly switchesWithoutDefault: AnalyzedFunctionRaw["switchesWithoutDefault"] = [];
  private readonly unreachableNodes: AnalyzedFunctionRaw["unreachableNodes"] = [];

  private nodeCounter = 0;
  private edgeCounter = 0;
  private tryGroupCounter = 0;
  private readonly loopStack: LoopContext[] = [];
  private readonly tryStack: TryContext[] = [];
  private readonly endNodeId: string;

  constructor(fnId: string) {
    this.fnId = fnId;
    this.endNodeId = `${fnId}::end`;
  }

  private nextNodeId(prefix: string): string {
    this.nodeCounter++;
    return `${this.fnId}::${prefix}_${this.nodeCounter}`;
  }

  private addNode(node: Omit<CfgNode, "id">, idOverride?: string): CfgNode {
    const id = idOverride ?? this.nextNodeId(node.kind);
    const activeTry = this.tryStack[this.tryStack.length - 1];
    const full: CfgNode = {
      id,
      ...node,
      tryGroupId: node.tryGroupId ?? activeTry?.groupId,
    };
    this.nodes.push(full);
    return full;
  }

  private addEdge(
    source: string,
    target: string,
    kind: CfgEdgeKind = "normal",
    label?: string
  ): void {
    if (!source || !target) return;
    if (
      this.edges.some(
        (e) =>
          e.source === source &&
          e.target === target &&
          e.kind === kind &&
          e.label === label
      )
    ) {
      return;
    }
    this.edgeCounter++;
    this.edges.push({
      id: `${this.fnId}::e_${this.edgeCounter}`,
      source,
      target,
      kind,
      label,
    });
  }

  private connectExits(exits: ExitPoint[], targetId: string): void {
    for (const ex of exits) {
      this.addEdge(ex.nodeId, targetId, ex.kind, ex.label);
    }
  }

  public build(fnStmt: PyStmt, displayName: string): {
    nodes: CfgNode[];
    edges: CfgEdge[];
    calls: CallReference[];
    httpCalls: HttpCallRef[];
    sqlQueries: SqlQueryRef[];
    unprotectedAwaitNodes: AnalyzedFunctionRaw["unprotectedAwaitNodes"];
    switchesWithoutDefault: AnalyzedFunctionRaw["switchesWithoutDefault"];
    unreachableNodes: AnalyzedFunctionRaw["unreachableNodes"];
  } {
    const params = fnStmt.params ?? [];
    const isAsync = Boolean(fnStmt.isAsync);

    const startNode = this.addNode(
      {
        kind: "start",
        badge: isAsync ? "ASYNC START" : "START",
        semanticLabel: `${displayName}(${params.join(", ")})`,
        codeLabel: `${isAsync ? "async " : ""}def ${displayName}(${params.join(", ")})`,
        fullCode: fnStmt.raw,
        line: fnStmt.line,
        endLine: fnStmt.line,
        isAsync,
      },
      `${this.fnId}::start`
    );

    const bodyStmts = fnStmt.body.filter((s, idx) => !(idx === 0 && isDocstringStmt(s)));
    const finalExits = this.processBlock(bodyStmts, [
      { nodeId: startNode.id, kind: "normal" },
    ]);

    this.addNode(
      {
        kind: "end",
        badge: "END",
        semanticLabel: "End",
        codeLabel: "end",
        fullCode: `# End of ${displayName}`,
        line: fnStmt.endLine,
        endLine: fnStmt.endLine,
      },
      this.endNodeId
    );
    this.connectExits(finalExits, this.endNodeId);

    return {
      nodes: this.nodes,
      edges: this.edges,
      calls: this.calls,
      httpCalls: this.httpCalls,
      sqlQueries: this.sqlQueries,
      unprotectedAwaitNodes: this.unprotectedAwaitNodes,
      switchesWithoutDefault: this.switchesWithoutDefault,
      unreachableNodes: this.unreachableNodes,
    };
  }

  private processBlock(stmts: PyStmt[], incoming: ExitPoint[]): ExitPoint[] {
    let currentExits = incoming;
    let i = 0;

    while (i < stmts.length) {
      const stmt = stmts[i];

      if (stmt.kind === "def" || stmt.kind === "class" || stmt.kind === "pass") {
        i++;
        continue;
      }

      if (currentExits.length === 0) {
        const snippet = cleanText(stmt.text, 56);
        const dead = this.addNode({
          kind: "process",
          badge: "UNREACHABLE",
          semanticLabel: `Unreachable: ${snippet}`,
          codeLabel: snippet,
          fullCode: stmt.raw,
          line: stmt.line,
          endLine: stmt.endLine,
          isUnreachable: true,
          hasWarning: true,
          warningMessage: "Unreachable code after return/raise/break/continue",
        });
        this.unreachableNodes.push({
          nodeId: dead.id,
          line: stmt.line,
          endLine: stmt.endLine,
          snippet,
        });
        i++;
        continue;
      }

      // Group if / elif* / else?
      if (stmt.kind === "if") {
        const chain: PyStmt[] = [stmt];
        let j = i + 1;
        while (j < stmts.length && (stmts[j].kind === "elif" || stmts[j].kind === "else")) {
          chain.push(stmts[j]);
          const isElse = stmts[j].kind === "else";
          j++;
          if (isElse) break;
        }
        currentExits = this.processIfChain(chain, currentExits);
        i = j;
        continue;
      }

      // Group try / except* / else? / finally?
      if (stmt.kind === "try") {
        const excepts: PyStmt[] = [];
        let elseClause: PyStmt | undefined;
        let finallyClause: PyStmt | undefined;
        let j = i + 1;
        while (
          j < stmts.length &&
          (stmts[j].kind === "except" ||
            stmts[j].kind === "else" ||
            stmts[j].kind === "finally")
        ) {
          if (stmts[j].kind === "except") excepts.push(stmts[j]);
          else if (stmts[j].kind === "else") elseClause = stmts[j];
          else if (stmts[j].kind === "finally") {
            finallyClause = stmts[j];
            j++;
            break;
          }
          j++;
        }
        currentExits = this.processTry(
          stmt,
          excepts,
          elseClause,
          finallyClause,
          currentExits
        );
        i = j;
        continue;
      }

      if (stmt.kind === "for" || stmt.kind === "while") {
        currentExits = this.processLoop(stmt, currentExits);
        i++;
        continue;
      }

      if (stmt.kind === "match") {
        currentExits = this.processMatch(stmt, currentExits);
        i++;
        continue;
      }

      if (stmt.kind === "with") {
        const withNode = this.addNode({
          kind: stmt.isAsync ? "async" : "process",
          badge: stmt.isAsync ? "ASYNC WITH" : "WITH",
          semanticLabel: cleanText(stmt.headerExpr ?? stmt.text, 52),
          codeLabel: cleanText(stmt.text, 56),
          fullCode: stmt.raw,
          line: stmt.line,
          endLine: stmt.line,
          isAsync: stmt.isAsync,
        });
        this.connectExits(currentExits, withNode.id);
        currentExits = this.processBlock(stmt.body, [
          { nodeId: withNode.id, kind: "normal" },
        ]);
        i++;
        continue;
      }

      if (stmt.kind === "return") {
        currentExits = this.processReturn(stmt, currentExits);
        i++;
        continue;
      }

      if (stmt.kind === "raise") {
        currentExits = this.processRaise(stmt, currentExits);
        i++;
        continue;
      }

      if (stmt.kind === "break") {
        const node = this.addNode({
          kind: "process",
          badge: "BREAK",
          semanticLabel: "Break loop",
          codeLabel: "break",
          fullCode: "break",
          line: stmt.line,
          endLine: stmt.line,
        });
        this.connectExits(currentExits, node.id);
        const topLoop = this.loopStack[this.loopStack.length - 1];
        if (topLoop) {
          topLoop.breakExits.push({
            nodeId: node.id,
            kind: "loop-exit",
            label: "Break",
          });
        }
        currentExits = [];
        i++;
        continue;
      }

      if (stmt.kind === "continue") {
        const node = this.addNode({
          kind: "process",
          badge: "CONTINUE",
          semanticLabel: "Continue loop",
          codeLabel: "continue",
          fullCode: "continue",
          line: stmt.line,
          endLine: stmt.line,
        });
        this.connectExits(currentExits, node.id);
        const topLoop = this.loopStack[this.loopStack.length - 1];
        if (topLoop) {
          this.addEdge(node.id, topLoop.continueTarget, "loop-back", "Continue");
        }
        currentExits = [];
        i++;
        continue;
      }

      currentExits = this.processSimpleStatement(stmt, currentExits);
      i++;
    }

    return currentExits;
  }

  private processIfChain(chain: PyStmt[], incoming: ExitPoint[]): ExitPoint[] {
    const allExits: ExitPoint[] = [];
    let falseExits: ExitPoint[] = incoming;

    for (const part of chain) {
      if (part.kind === "else") {
        const elseOut = this.processBlock(part.body, falseExits);
        allExits.push(...elseOut);
        return allExits;
      }

      const cond = cleanText(part.headerExpr ?? part.text, 50);
      const dec = this.addNode({
        kind: "decision",
        badge: part.kind === "elif" ? "ELIF" : "IF",
        semanticLabel: `${cond}?`,
        codeLabel: `${part.kind} ${cond}:`,
        fullCode: part.raw,
        line: part.line,
        endLine: part.line,
      });
      this.connectExits(falseExits, dec.id);

      const trueOut = this.processBlock(part.body, [
        { nodeId: dec.id, kind: "true", label: "True" },
      ]);
      allExits.push(...trueOut);
      falseExits = [{ nodeId: dec.id, kind: "false", label: "False" }];
    }

    allExits.push(...falseExits);
    return allExits;
  }

  private processLoop(stmt: PyStmt, incoming: ExitPoint[]): ExitPoint[] {
    const header = cleanText(stmt.headerExpr ?? stmt.text, 48);
    const badge = stmt.kind === "while" ? "WHILE" : stmt.isAsync ? "ASYNC FOR" : "FOR";

    const loopNode = this.addNode({
      kind: "loop",
      badge,
      semanticLabel: header,
      codeLabel: `${stmt.kind} ${header}:`,
      fullCode: stmt.raw,
      line: stmt.line,
      endLine: stmt.line,
      isAsync: stmt.isAsync,
    });
    this.connectExits(incoming, loopNode.id);

    const ctx: LoopContext = { continueTarget: loopNode.id, breakExits: [] };
    this.loopStack.push(ctx);
    const bodyExits = this.processBlock(stmt.body, [
      { nodeId: loopNode.id, kind: "loop-body", label: "Loop" },
    ]);
    for (const ex of bodyExits) {
      this.addEdge(ex.nodeId, loopNode.id, "loop-back", "Repeat");
    }
    this.loopStack.pop();

    return [
      { nodeId: loopNode.id, kind: "loop-exit", label: "Done" },
      ...ctx.breakExits,
    ];
  }

  private processMatch(stmt: PyStmt, incoming: ExitPoint[]): ExitPoint[] {
    const expr = cleanText(stmt.headerExpr ?? "", 46);
    const matchNode = this.addNode({
      kind: "decision",
      badge: "MATCH",
      semanticLabel: `match ${expr}`,
      codeLabel: `match ${expr}:`,
      fullCode: stmt.raw,
      line: stmt.line,
      endLine: stmt.line,
    });
    this.connectExits(incoming, matchNode.id);

    const exits: ExitPoint[] = [];
    let hasWildcard = false;

    for (const c of stmt.body) {
      if (c.kind !== "case") continue;
      const pat = (c.headerExpr ?? "").trim();
      if (pat === "_") hasWildcard = true;
      const caseOut = this.processBlock(c.body, [
        { nodeId: matchNode.id, kind: "case", label: `case ${cleanText(pat, 24)}` },
      ]);
      exits.push(...caseOut);
    }

    if (!hasWildcard) {
      this.switchesWithoutDefault.push({
        nodeId: matchNode.id,
        line: stmt.line,
        endLine: stmt.line,
        expr,
      });
      exits.push({ nodeId: matchNode.id, kind: "false", label: "No Match" });
    }

    return exits;
  }

  private processTry(
    tryStmt: PyStmt,
    excepts: PyStmt[],
    elseClause: PyStmt | undefined,
    finallyClause: PyStmt | undefined,
    incoming: ExitPoint[]
  ): ExitPoint[] {
    this.tryGroupCounter++;
    const groupId = `${this.fnId}::try_${this.tryGroupCounter}`;

    const tryNode = this.addNode({
      kind: "try",
      badge: "TRY",
      semanticLabel: "Try block",
      codeLabel: "try:",
      fullCode: tryStmt.raw,
      line: tryStmt.line,
      endLine: tryStmt.line,
      tryGroupId: groupId,
    });
    this.connectExits(incoming, tryNode.id);

    const catchId = excepts.length > 0 ? this.nextNodeId("catch") : undefined;
    const tryCtx: TryContext = {
      groupId,
      catchEntryId: catchId,
      errorSources: [],
    };
    this.tryStack.push(tryCtx);
    let tryExits = this.processBlock(tryStmt.body, [
      { nodeId: tryNode.id, kind: "normal" },
    ]);
    this.tryStack.pop();

    if (elseClause) {
      tryExits = this.processBlock(elseClause.body, tryExits);
    }

    const catchExits: ExitPoint[] = [];
    if (excepts.length > 0 && catchId) {
      const firstEx = excepts[0];
      const exLabel = excepts
        .map((e) => e.headerExpr || "Exception")
        .join(" | ");
      const catchNode = this.addNode(
        {
          kind: "catch",
          badge: "EXCEPT",
          semanticLabel: `Except (${cleanText(exLabel, 36)})`,
          codeLabel: `except ${cleanText(exLabel, 40)}:`,
          fullCode: firstEx.raw,
          line: firstEx.line,
          endLine: firstEx.line,
          tryGroupId: groupId,
        },
        catchId
      );

      if (tryCtx.errorSources.length > 0) {
        for (const src of [...new Set(tryCtx.errorSources)].slice(0, 2)) {
          this.addEdge(src, catchNode.id, "error", "On Error");
        }
      } else {
        this.addEdge(tryNode.id, catchNode.id, "error", "On Error");
      }

      for (const ex of excepts) {
        const out = this.processBlock(ex.body, [
          { nodeId: catchNode.id, kind: "normal" },
        ]);
        catchExits.push(...out);
      }
    }

    const combined = [...tryExits, ...catchExits];
    if (finallyClause) {
      const finNode = this.addNode({
        kind: "finally",
        badge: "FINALLY",
        semanticLabel: "Finally (always)",
        codeLabel: "finally:",
        fullCode: finallyClause.raw,
        line: finallyClause.line,
        endLine: finallyClause.line,
        tryGroupId: groupId,
      });
      for (const ex of combined) {
        this.addEdge(ex.nodeId, finNode.id, "finally", ex.label);
      }
      return this.processBlock(finallyClause.body, [
        { nodeId: finNode.id, kind: "normal" },
      ]);
    }

    return combined;
  }

  private processReturn(stmt: PyStmt, incoming: ExitPoint[]): ExitPoint[] {
    const expr = stmt.headerExpr ?? "";
    const isAsync = /\bawait\b/.test(expr);
    const httpCall = detectPyHttpCall(expr, stmt.line);
    const sqlQuery = detectPySqlQuery(expr, stmt.line);
    const resInfo = detectPyHttpResponse(expr);
    const primaryCall = extractPyPrimaryCall(expr);

    let kind: CfgNodeKind = "return";
    let badge = "RETURN";
    let semanticLabel = expr ? `Return ${cleanText(expr, 44)}` : "Return";

    if (resInfo) {
      kind = "http";
      badge = resInfo.badge;
      semanticLabel = resInfo.label;
    } else if (httpCall) {
      kind = "http";
      badge = `HTTP ${httpCall.method}`;
      semanticLabel = `Return ${httpCall.method} ${httpCall.normalizedPath}`;
    } else if (sqlQuery) {
      kind = "sql";
      badge = `SQL ${sqlQuery.op}`;
      semanticLabel = `Return ${sqlQuery.op} · ${sqlQuery.table}`;
    } else if (primaryCall) {
      kind = "call";
      badge = isAsync ? "AWAIT RETURN" : "RETURN CALL";
      semanticLabel = `Return ${primaryCall.calleeName}(…)`;
    }

    const node = this.addNode({
      kind,
      badge,
      semanticLabel,
      codeLabel: cleanText(stmt.text, 56),
      fullCode: stmt.raw,
      line: stmt.line,
      endLine: stmt.endLine,
      isAsync,
      httpMethod: httpCall?.method,
      httpPath: httpCall?.normalizedPath,
      sqlOp: sqlQuery?.op,
      sqlTable: sqlQuery?.table,
    });

    if (httpCall) this.httpCalls.push({ ...httpCall, nodeId: node.id });
    if (sqlQuery) this.sqlQueries.push({ ...sqlQuery, nodeId: node.id });
    if (primaryCall) this.calls.push({ ...primaryCall, nodeId: node.id, line: stmt.line });

    this.connectExits(incoming, node.id);
    this.addEdge(node.id, this.endNodeId, "normal");
    return [];
  }

  private processRaise(stmt: PyStmt, incoming: ExitPoint[]): ExitPoint[] {
    const expr = stmt.headerExpr ?? "Exception";
    const resInfo = detectPyHttpResponse(expr);
    const node = this.addNode({
      kind: "throw",
      badge: resInfo ? resInfo.badge : "RAISE",
      semanticLabel: resInfo ? resInfo.label : `Raise ${cleanText(expr, 44)}`,
      codeLabel: cleanText(stmt.text, 56),
      fullCode: stmt.raw,
      line: stmt.line,
      endLine: stmt.endLine,
    });
    this.connectExits(incoming, node.id);

    const activeTry = this.tryStack[this.tryStack.length - 1];
    if (activeTry?.catchEntryId) {
      this.addEdge(node.id, activeTry.catchEntryId, "error", "Raise");
    } else {
      this.addEdge(node.id, this.endNodeId, "error", "HTTP / Error");
    }
    return [];
  }

  private processSimpleStatement(
    stmt: PyStmt,
    incoming: ExitPoint[]
  ): ExitPoint[] {
    const raw = cleanText(stmt.text, 58);
    const isAsync = /\bawait\b/.test(stmt.text);
    const httpCall = detectPyHttpCall(stmt.text, stmt.line);
    const sqlQuery = detectPySqlQuery(stmt.text, stmt.line);
    const resInfo = detectPyHttpResponse(stmt.text);
    const primaryCall = extractPyPrimaryCall(stmt.text);

    let kind: CfgNodeKind = "process";
    let badge = "STEP";
    let semanticLabel = raw;
    let isSimpleStatement = false;

    if (sqlQuery) {
      kind = "sql";
      badge = `SQL ${sqlQuery.op}`;
      semanticLabel = `${sqlQuery.op} · ${sqlQuery.table}`;
    } else if (httpCall) {
      kind = "http";
      badge = `HTTP ${httpCall.method}`;
      semanticLabel = `${httpCall.method} ${httpCall.normalizedPath}`;
    } else if (resInfo) {
      kind = "http";
      badge = resInfo.badge;
      semanticLabel = resInfo.label;
    } else if (primaryCall) {
      kind = "call";
      badge = isAsync ? "AWAIT CALL" : "CALL";
      const assignM = raw.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*(?::[^=]+)?=/);
      semanticLabel = assignM
        ? `${assignM[1]} ← ${primaryCall.calleeName}(…)`
        : `${primaryCall.calleeName}(…)`;
    } else if (isAsync) {
      kind = "async";
      badge = "AWAIT";
      semanticLabel = raw;
    } else {
      badge = /^[a-zA-Z_][a-zA-Z0-9_]*\s*(?::[^=]+)?=/.test(raw) ? "VAR" : "STEP";
      isSimpleStatement = true;
    }

    const node = this.addNode({
      kind,
      badge,
      semanticLabel,
      codeLabel: raw,
      fullCode: stmt.raw,
      line: stmt.line,
      endLine: stmt.endLine,
      isAsync,
      isSimpleStatement,
      httpMethod: httpCall?.method,
      httpPath: httpCall?.normalizedPath,
      sqlOp: sqlQuery?.op,
      sqlTable: sqlQuery?.table,
    });

    if (httpCall) this.httpCalls.push({ ...httpCall, nodeId: node.id });
    if (sqlQuery) this.sqlQueries.push({ ...sqlQuery, nodeId: node.id });
    if (primaryCall) this.calls.push({ ...primaryCall, nodeId: node.id, line: stmt.line });

    const activeTry = this.tryStack[this.tryStack.length - 1];
    if (activeTry) {
      if (isAsync || kind === "http" || kind === "sql" || kind === "call") {
        activeTry.errorSources.push(node.id);
      }
    } else if (isAsync) {
      this.unprotectedAwaitNodes.push({
        nodeId: node.id,
        line: stmt.line,
        endLine: stmt.endLine,
        snippet: raw,
      });
    }

    this.connectExits(incoming, node.id);
    return [{ nodeId: node.id, kind: "normal" }];
  }
}

function parsePyImports(stmts: PyStmt[]): PyImportSpec[] {
  const imports: PyImportSpec[] = [];

  for (const s of stmts) {
    if (s.kind !== "import") continue;

    // `from pkg.mod import a, b as c`
    const fromM = s.text.match(/^from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z0-9_.]+)\s+import\s+\(?([\s\S]+?)\)?$/);
    if (fromM) {
      const mod = fromM[1].trim();
      const items = fromM[2].split(",").map((x) => x.trim()).filter(Boolean);
      for (const item of items) {
        if (item === "*") continue;
        const asM = item.match(/^([A-Za-z_][A-Za-z0-9_]*)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/);
        if (asM) {
          imports.push({
            kind: "from",
            modulePath: mod,
            importedName: asM[1],
            localName: asM[2],
            line: s.line,
          });
        } else {
          imports.push({
            kind: "from",
            modulePath: mod,
            importedName: item,
            localName: item,
            line: s.line,
          });
        }
      }
      continue;
    }

    // `import a.b as c, d`
    const impM = s.text.match(/^import\s+([\s\S]+)$/);
    if (impM) {
      const items = impM[1].split(",").map((x) => x.trim()).filter(Boolean);
      for (const item of items) {
        const asM = item.match(/^([A-Za-z0-9_.]+)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/);
        if (asM) {
          imports.push({
            kind: "import",
            modulePath: asM[1],
            importedName: "*",
            localName: asM[2],
            line: s.line,
          });
        } else {
          imports.push({
            kind: "import",
            modulePath: item,
            importedName: "*",
            localName: item.split(".").pop() ?? item,
            line: s.line,
          });
        }
      }
    }
  }

  return imports;
}

function parseDecoratorRoutes(
  decorators: Array<{ text: string; line: number }>
): Array<{ method: string; localPath: string; routerVarName: string; line: number }> {
  const routes: Array<{
    method: string;
    localPath: string;
    routerVarName: string;
    line: number;
  }> = [];

  for (const dec of decorators) {
    // FastAPI / Flask shorthand: @app.get("/users/{id}") / @router.post("/") / @bp.delete(...)
    const methodM = dec.text.match(
      /^@([A-Za-z_][A-Za-z0-9_]*)\.(get|post|put|patch|delete|head|options)\s*\(\s*["']([^"']*)["']/i
    );
    if (methodM) {
      routes.push({
        routerVarName: methodM[1],
        method: methodM[2].toUpperCase(),
        localPath: normalizePythonRoutePath(methodM[3] || "/"),
        line: dec.line,
      });
      continue;
    }

    // Flask @app.route("/users/<int:id>", methods=["GET", "POST"])
    const flaskRouteM = dec.text.match(
      /^@([A-Za-z_][A-Za-z0-9_]*)\.route\s*\(\s*["']([^"']+)["']([\s\S]*)\)/
    );
    if (flaskRouteM) {
      const routerVarName = flaskRouteM[1];
      const localPath = normalizePythonRoutePath(flaskRouteM[2]);
      const rest = flaskRouteM[3] ?? "";
      const methodsM = rest.match(/methods\s*=\s*\[([^\]]+)\]/);
      const methods = methodsM
        ? methodsM[1]
            .split(",")
            .map((s) => s.replace(/['"\s]/g, "").toUpperCase())
            .filter(Boolean)
        : ["GET"];
      for (const method of methods) {
        routes.push({ routerVarName, method, localPath, line: dec.line });
      }
    }
  }

  return routes;
}

export function extractPythonFile(file: ScannedFile): AnalyzedPythonFile {
  const stmts = parsePythonModule(file.content);
  const imports = parsePyImports(stmts);
  const functions: AnalyzedFunctionRaw[] = [];
  const routerPrefixes = new Map<string, string>();
  const mounts: PyRouterMount[] = [];
  const routes: PyRouteDeclaration[] = [];
  const usedIds = new Set<string>();

  const makeUniqueId = (base: string): string => {
    let cand = base;
    let i = 2;
    while (usedIds.has(cand)) cand = `${base}#${i++}`;
    usedIds.add(cand);
    return cand;
  };

  const buildDef = (
    stmt: PyStmt,
    className?: string
  ): FunctionFlow => {
    const name = stmt.name ?? "anonymous";
    const qualifiedName = className ? `${className}.${name}` : name;
    const fnId = makeUniqueId(`fn::${file.relPath}::${qualifiedName}`);
    const decRoutes = parseDecoratorRoutes(stmt.decorators);
    const kind: FunctionFlow["kind"] =
      decRoutes.length > 0
        ? "route-handler"
        : className
          ? "method"
          : "function";

    const builder = new PythonCfgBuilder(fnId);
    const built = builder.build(stmt, name);

    const isStub =
      stmt.body.length === 0 ||
      (stmt.body.length === 1 && stmt.body[0].kind === "pass") ||
      /\b(?:FAKE|MOCK|DUMMY|STUB)_[A-Z0-9_]+/.test(stmt.raw) ||
      /\bNotImplementedError\b/.test(stmt.raw);

    const flow: FunctionFlow = {
      id: fnId,
      name,
      qualifiedName,
      kind,
      isAsync: Boolean(stmt.isAsync),
      isExported: !name.startsWith("_"),
      layer: file.layer,
      filePath: file.absPath,
      relativePath: file.relPath,
      startLine: stmt.line,
      endLine: stmt.endLine,
      params: stmt.params ?? [],
      returnType: stmt.returnType,
      signature: `${stmt.isAsync ? "async " : ""}def ${name}(${(stmt.params ?? []).join(", ")})${
        stmt.returnType ? ` -> ${stmt.returnType}` : ""
      }`,
      cyclomaticComplexity: computePyComplexity(stmt.body),
      nodes: built.nodes,
      edges: built.edges,
      calleeIds: [],
      callerIds: [],
      httpCalls: built.httpCalls,
      sqlQueries: built.sqlQueries,
      isStub: isStub || undefined,
      stubReason: isStub ? "Placeholder / pass / NotImplementedError implementation" : undefined,
    };

    functions.push({
      flow,
      calls: built.calls,
      unprotectedAwaitNodes: built.unprotectedAwaitNodes,
      switchesWithoutDefault: built.switchesWithoutDefault,
      unreachableNodes: built.unreachableNodes,
    });

    for (const dr of decRoutes) {
      routes.push({
        method: dr.method,
        localPath: dr.localPath,
        routerVarName: dr.routerVarName,
        handlerFunctionId: fnId,
        line: dr.line,
      });
    }

    return flow;
  };

  for (const s of stmts) {
    if (s.kind === "def") {
      buildDef(s);
      continue;
    }

    if (s.kind === "class" && s.name) {
      for (const member of s.body) {
        if (member.kind === "def") {
          buildDef(member, s.name);
        }
      }
      continue;
    }

    if (s.kind === "stmt") {
      // FastAPI: router = APIRouter(prefix="/users")
      const apiRouterM = s.text.match(
        /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*APIRouter\s*\([\s\S]*?prefix\s*=\s*["']([^"']+)["']/
      );
      if (apiRouterM) {
        routerPrefixes.set(apiRouterM[1], normalizePythonRoutePath(apiRouterM[2]));
      }

      // Flask: bp = Blueprint("users", __name__, url_prefix="/users")
      const bpM = s.text.match(
        /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*Blueprint\s*\([\s\S]*?url_prefix\s*=\s*["']([^"']+)["']/
      );
      if (bpM) {
        routerPrefixes.set(bpM[1], normalizePythonRoutePath(bpM[2]));
      }

      // FastAPI: app.include_router(users_router, prefix="/api")
      const incRouterM = s.text.match(
        /\.include_router\s*\(\s*([A-Za-z_][A-Za-z0-9_.]*)(?:[\s\S]*?prefix\s*=\s*["']([^"']+)["'])?/
      );
      if (incRouterM) {
        mounts.push({
          targetLocalName: incRouterM[1].split(".")[0],
          prefix: incRouterM[2] ? normalizePythonRoutePath(incRouterM[2]) : "",
          line: s.line,
        });
      }

      // Flask: app.register_blueprint(users_bp, url_prefix="/api")
      const regBpM = s.text.match(
        /\.register_blueprint\s*\(\s*([A-Za-z_][A-Za-z0-9_.]*)(?:[\s\S]*?url_prefix\s*=\s*["']([^"']+)["'])?/
      );
      if (regBpM) {
        mounts.push({
          targetLocalName: regBpM[1].split(".")[0],
          prefix: regBpM[2] ? normalizePythonRoutePath(regBpM[2]) : "",
          line: s.line,
        });
      }

      // Django urls.py: urlpatterns = [ path("api/users/<int:id>/", views.get_user), path("api/", include("users.urls")) ]
      if (s.text.includes("urlpatterns") || /\bpath\s*\(/.test(s.text)) {
        const incRe = /path\s*\(\s*["']([^"']*)["']\s*,\s*include\s*\(\s*["']([^"']+)["']\s*\)/g;
        let im: RegExpExecArray | null;
        while ((im = incRe.exec(s.text)) !== null) {
          mounts.push({
            targetLocalName: "",
            targetModulePath: im[2],
            prefix: im[1] ? normalizePythonRoutePath(im[1]) : "",
            line: s.line,
          });
        }

        const pathRe = /path\s*\(\s*["']([^"']*)["']\s*,\s*([A-Za-z_][A-Za-z0-9_.]*)/g;
        let pm: RegExpExecArray | null;
        while ((pm = pathRe.exec(s.text)) !== null) {
          if (pm[2] === "include") continue;
          routes.push({
            method: "GET",
            localPath: normalizePythonRoutePath(pm[1] || "/"),
            routerVarName: "urlpatterns",
            handlerRefName: pm[2],
            line: s.line,
          });
        }
      }
    }
  }

  return {
    functions,
    imports,
    routerPrefixes,
    mounts,
    routes,
  };
}
