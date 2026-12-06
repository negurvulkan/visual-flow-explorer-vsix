import * as path from "node:path";
import * as ts from "typescript";
import type {
  CfgEdge,
  CfgEdgeKind,
  CfgNode,
  CfgNodeKind,
  FunctionFlow,
  HttpCallRef,
  LayerKind,
  SqlQueryRef,
} from "../shared/flowTypes";
import type { ScannedFile } from "./fileScanner";
import { extractScriptFromFile } from "./sfcExtractor";

export interface CallReference {
  nodeId: string;
  calleeName: string; // e.g. "getCountries" or "service.getAllCountries"
  objectName?: string; // e.g. "service"
  memberName?: string; // e.g. "getAllCountries"
  line: number;
  isAsync: boolean;
}

export interface AnalyzedFunctionRaw {
  flow: FunctionFlow;
  calls: CallReference[];
  unprotectedAwaitNodes: Array<{ nodeId: string; line: number; endLine: number; snippet: string }>;
  switchesWithoutDefault: Array<{ nodeId: string; line: number; endLine: number; expr: string }>;
  unreachableNodes: Array<{ nodeId: string; line: number; endLine: number; snippet: string }>;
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

interface SwitchContext {
  breakExits: ExitPoint[];
}

interface TryContext {
  groupId: string;
  catchEntryId?: string;
  errorSources: string[];
}

function getLine(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function getEndLine(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
}

function cleanText(text: string, maxLen = 68): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) {
    return single;
  }
  return single.slice(0, maxLen - 1).trimEnd() + "…";
}

function fullSnippet(sf: ts.SourceFile, node: ts.Node, maxLen = 1200): string {
  const txt = node.getText(sf).trim();
  return txt.length > maxLen ? txt.slice(0, maxLen) + "\n// …" : txt;
}

export function normalizeHttpPath(raw: string): string {
  let p = raw.trim();
  p = p.replace(/^https?:\/\/[^/]+/i, "");
  const qIdx = p.indexOf("?");
  if (qIdx >= 0) {
    p = p.slice(0, qIdx);
  }
  p = p.replace(/\$\{[^}]+\}/g, ":param");
  if (!p.startsWith("/")) {
    p = "/" + p;
  }
  if (p.length > 1 && p.endsWith("/")) {
    p = p.slice(0, -1);
  }
  return p;
}

function extractStringTemplate(node: ts.Expression, sf: ts.SourceFile): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      out += "${" + span.expression.getText(sf) + "}" + span.literal.text;
    }
    return out;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = extractStringTemplate(node.left, sf);
    const right = extractStringTemplate(node.right, sf);
    if (left !== null && right !== null) {
      return left + right;
    }
    if (left !== null) {
      return left + "${expr}";
    }
  }
  return null;
}

function extractSqlFromExpression(
  expr: ts.Expression,
  sf: ts.SourceFile
): { op: string; table: string; snippet: string } | null {
  const sqlText = extractStringTemplate(expr, sf);
  if (!sqlText) {
    return null;
  }
  const normalized = sqlText.replace(/\s+/g, " ").trim();
  const selectMatch = normalized.match(/\b(SELECT)\b[\s\S]*?\bFROM\s+["`]?([a-zA-Z0-9_]+)["`]?/i);
  if (selectMatch) {
    return { op: "SELECT", table: selectMatch[2], snippet: cleanText(normalized, 120) };
  }
  const insertMatch = normalized.match(/\b(INSERT)\s+INTO\s+["`]?([a-zA-Z0-9_]+)["`]?/i);
  if (insertMatch) {
    return { op: "INSERT", table: insertMatch[2], snippet: cleanText(normalized, 120) };
  }
  const updateMatch = normalized.match(/\b(UPDATE)\s+["`]?([a-zA-Z0-9_]+)["`]?/i);
  if (updateMatch) {
    return { op: "UPDATE", table: updateMatch[2], snippet: cleanText(normalized, 120) };
  }
  const deleteMatch = normalized.match(/\b(DELETE)\s+FROM\s+["`]?([a-zA-Z0-9_]+)["`]?/i);
  if (deleteMatch) {
    return { op: "DELETE", table: deleteMatch[2], snippet: cleanText(normalized, 120) };
  }
  return null;
}

function containsJsx(node: ts.Node): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (
      ts.isJsxElement(n) ||
      ts.isJsxSelfClosingElement(n) ||
      ts.isJsxFragment(n)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function detectHttpCallInNode(
  node: ts.Node,
  sf: ts.SourceFile
): Omit<HttpCallRef, "nodeId"> | null {
  let found: Omit<HttpCallRef, "nodeId"> | null = null;

  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isCallExpression(n)) {
      const exprText = n.expression.getText(sf);
      // fetch(url, opts?) / $fetch(url, opts?) / ofetch(url, opts?)
      if (
        exprText === "fetch" ||
        exprText === "$fetch" ||
        exprText === "ofetch" ||
        exprText.endsWith(".fetch")
      ) {
        const arg0 = n.arguments[0];
        if (arg0) {
          const rawPath = extractStringTemplate(arg0, sf) ?? arg0.getText(sf);
          let method = "GET";
          const arg1 = n.arguments[1];
          if (arg1 && ts.isObjectLiteralExpression(arg1)) {
            for (const prop of arg1.properties) {
              if (
                ts.isPropertyAssignment(prop) &&
                prop.name.getText(sf).replace(/['"]/g, "") === "method" &&
                ts.isStringLiteral(prop.initializer)
              ) {
                method = prop.initializer.text.toUpperCase();
              }
            }
          }
          found = {
            method,
            rawPath,
            normalizedPath: normalizeHttpPath(rawPath),
            line: getLine(sf, n.getStart(sf)),
            snippet: cleanText(n.getText(sf), 100),
          };
          return;
        }
      }

      // axios / ky / Angular this.http / httpClient / apiClient
      const httpClientMatch = exprText.match(
        /^(?:this\.)?(?:axios|ky|http|httpClient|apiClient)\.(get|post|put|patch|delete|head|options|request)$/i
      );
      if (httpClientMatch && n.arguments[0]) {
        const rawPath = extractStringTemplate(n.arguments[0], sf) ?? n.arguments[0].getText(sf);
        found = {
          method: httpClientMatch[1].toUpperCase(),
          rawPath,
          normalizedPath: normalizeHttpPath(rawPath),
          line: getLine(sf, n.getStart(sf)),
          snippet: cleanText(n.getText(sf), 100),
        };
        return;
      }
    }
    ts.forEachChild(n, visit);
  };

  visit(node);
  return found;
}

const PRISMA_OP_MAP: Record<string, string> = {
  findMany: "SELECT",
  findUnique: "SELECT",
  findUniqueOrThrow: "SELECT",
  findFirst: "SELECT",
  findFirstOrThrow: "SELECT",
  count: "SELECT",
  aggregate: "SELECT",
  groupBy: "SELECT",
  create: "INSERT",
  createMany: "INSERT",
  createManyAndReturn: "INSERT",
  update: "UPDATE",
  updateMany: "UPDATE",
  upsert: "UPSERT",
  delete: "DELETE",
  deleteMany: "DELETE",
};

const SUPABASE_OP_MAP: Record<string, string> = {
  select: "SELECT",
  insert: "INSERT",
  update: "UPDATE",
  upsert: "UPSERT",
  delete: "DELETE",
};

const MONGOOSE_OP_MAP: Record<string, string> = {
  find: "SELECT",
  findOne: "SELECT",
  findById: "SELECT",
  countDocuments: "SELECT",
  create: "INSERT",
  insertMany: "INSERT",
  updateOne: "UPDATE",
  updateMany: "UPDATE",
  findByIdAndUpdate: "UPDATE",
  findOneAndUpdate: "UPDATE",
  deleteOne: "DELETE",
  deleteMany: "DELETE",
  findByIdAndDelete: "DELETE",
};

function detectSqlQueryInNode(
  node: ts.Node,
  sf: ts.SourceFile
): Omit<SqlQueryRef, "nodeId"> | null {
  let found: Omit<SqlQueryRef, "nodeId"> | null = null;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const prop = n.expression.name.text;
      const line = getLine(sf, n.getStart(sf));
      const snippet = cleanText(n.getText(sf), 110);

      // 1. Raw SQL: pool.query / db.execute / prisma.$queryRaw
      if (
        prop === "query" ||
        prop === "execute" ||
        prop === "raw" ||
        prop === "$queryRaw" ||
        prop === "$executeRaw"
      ) {
        const arg0 = n.arguments[0];
        if (arg0) {
          const parsed = extractSqlFromExpression(arg0, sf);
          if (parsed) {
            found = {
              op: parsed.op,
              table: parsed.table,
              line,
              snippet: parsed.snippet,
            };
            return;
          }
        }
      }

      // 2. Prisma: prisma.<model>.findMany(...) or this.prisma.<model>.create(...)
      if (
        prop in PRISMA_OP_MAP &&
        ts.isPropertyAccessExpression(n.expression.expression)
      ) {
        const modelName = n.expression.expression.name.text;
        const rootText = n.expression.expression.expression.getText(sf);
        if (/(?:^|\.)(?:prisma|tx|prismaClient)$/i.test(rootText)) {
          found = {
            op: PRISMA_OP_MAP[prop],
            table: modelName.toLowerCase(),
            line,
            snippet,
          };
          return;
        }
      }

      // 3. Supabase: supabase.from("table").select(...) / .insert(...) / .update(...) / .delete(...)
      if (prop in SUPABASE_OP_MAP) {
        const chainText = n.expression.expression.getText(sf);
        const fromMatch = chainText.match(
          /\b(?:supabase|supabaseClient|sb)\s*\.\s*from\s*\(\s*["'`]([a-zA-Z0-9_]+)["'`]\s*\)/i
        );
        if (fromMatch) {
          found = {
            op: SUPABASE_OP_MAP[prop],
            table: fromMatch[1].toLowerCase(),
            line,
            snippet,
          };
          return;
        }
      }

      // 4. Drizzle ORM: db.select().from(countries) | db.insert(countries) | db.update(countries) | db.delete(countries)
      if (prop === "from" && n.arguments[0]) {
        const chainText = n.expression.expression.getText(sf);
        if (/\bdb\s*\.\s*select\b/i.test(chainText)) {
          const tbl = n.arguments[0].getText(sf).replace(/['"`]/g, "").split(".").pop() ?? "";
          if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tbl)) {
            found = { op: "SELECT", table: tbl.toLowerCase(), line, snippet };
            return;
          }
        }
      }
      if (
        (prop === "insert" || prop === "update" || prop === "delete") &&
        n.arguments[0] &&
        ts.isIdentifier(n.expression.expression) &&
        /^(?:db|drizzle|tx)$/i.test(n.expression.expression.text)
      ) {
        const tbl = n.arguments[0].getText(sf).replace(/['"`]/g, "").split(".").pop() ?? "";
        if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tbl)) {
          found = {
            op: prop.toUpperCase(),
            table: tbl.toLowerCase(),
            line,
            snippet,
          };
          return;
        }
      }

      // 5. Mongoose / TypeORM: UserModel.find(...) / userRepo.findOne(...)
      if (prop in MONGOOSE_OP_MAP && ts.isIdentifier(n.expression.expression)) {
        const targetObj = n.expression.expression.text;
        if (
          /Model$/.test(targetObj) ||
          /Repo(?:sitory)?$/i.test(targetObj)
        ) {
          const cleanedTable = targetObj
            .replace(/(?:Model|Repository|Repo)$/i, "")
            .toLowerCase();
          if (cleanedTable) {
            found = {
              op: MONGOOSE_OP_MAP[prop],
              table: cleanedTable,
              line,
              snippet,
            };
            return;
          }
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function detectExpressResponse(
  node: ts.Node,
  sf: ts.SourceFile
): { status?: number; label: string; badge: string } | null {
  const txt = node.getText(sf);
  // Express: res.status(404).json(...)
  const statusJson = txt.match(/\bres\.status\((\d{3})\)\.(json|send|end)\s*\(/);
  if (statusJson) {
    const code = Number(statusJson[1]);
    return {
      status: code,
      badge: `RES ${code}`,
      label: `Respond HTTP ${code} (${statusJson[2]})`,
    };
  }
  const directRes = txt.match(/\bres\.(json|send|sendStatus)\s*\(/);
  if (directRes) {
    return {
      status: 200,
      badge: "RES 200",
      label: `Send HTTP response (${directRes[1]})`,
    };
  }
  // Fastify: reply.code(404).send(...) / reply.status(200).send(...) / reply.send(...)
  const fastifyStatus = txt.match(/\breply\.(?:code|status)\((\d{3})\)\.send\s*\(/);
  if (fastifyStatus) {
    const code = Number(fastifyStatus[1]);
    return {
      status: code,
      badge: `RES ${code}`,
      label: `Fastify reply ${code}`,
    };
  }
  if (/\breply\.send\s*\(/.test(txt)) {
    return { status: 200, badge: "RES 200", label: "Fastify reply.send()" };
  }
  // Hono: c.json(data, 201?) / c.text(...)
  const honoMatch = txt.match(/\bc\.(json|text|html)\s*\([^,)]*(?:,\s*(\d{3}))?/);
  if (honoMatch) {
    const code = honoMatch[2] ? Number(honoMatch[2]) : 200;
    return {
      status: code,
      badge: `RES ${code}`,
      label: `Hono c.${honoMatch[1]}() (${code})`,
    };
  }
  // Next.js: NextResponse.json(data, { status: 404 }) / Response.json(...)
  const nextResMatch = txt.match(
    /\b(?:NextResponse|Response)\.json\s*\([\s\S]*?(?:status\s*:\s*(\d{3}))?/
  );
  if (nextResMatch) {
    const code = nextResMatch[1] ? Number(nextResMatch[1]) : 200;
    return {
      status: code,
      badge: `RES ${code}`,
      label: `NextResponse JSON (${code})`,
    };
  }
  const helperRes = txt.match(/\bsendSuccess\s*\(\s*res\s*,\s*([^)]+)\)/);
  if (helperRes) {
    return {
      status: 200,
      badge: "RES 200",
      label: `Send success (${cleanText(helperRes[1], 32)})`,
    };
  }
  return null;
}

function extractPrimaryCall(
  node: ts.Node,
  sf: ts.SourceFile
): { calleeName: string; objectName?: string; memberName?: string; isAsync: boolean } | null {
  let best: { calleeName: string; objectName?: string; memberName?: string; isAsync: boolean } | null = null;
  let insideAwait = false;

  const visit = (n: ts.Node, awaiting: boolean) => {
    if (ts.isFunctionLike(n)) {
      return;
    }
    if (ts.isAwaitExpression(n)) {
      visit(n.expression, true);
      return;
    }
    if (ts.isCallExpression(n)) {
      const expr = n.expression;
      if (ts.isIdentifier(expr)) {
        const name = expr.text;
        if (
          ![
            "fetch",
            "parseInt",
            "parseFloat",
            "Number",
            "String",
            "Boolean",
            "isNaN",
            "Array",
            "Object",
            "Error",
            "URLSearchParams",
            "useState",
            "useEffect",
            "useMemo",
            "useCallback",
            "useRef",
          ].includes(name)
        ) {
          if (!best || (awaiting && !best.isAsync)) {
            best = { calleeName: name, isAsync: awaiting };
          }
        }
      } else if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
        const obj = expr.expression.text;
        const mem = expr.name.text;
        if (
          ![
            "console",
            "Math",
            "JSON",
            "Object",
            "Array",
            "Number",
            "String",
            "Promise",
            "Date",
            "res",
            "req",
            "reply",
            "c",
            "NextResponse",
            "Response",
            "e",
            "event",
            "params",
            "pool",
            "prisma",
            "supabase",
            "db",
          ].includes(obj) &&
          !["map", "filter", "forEach", "slice", "sort", "push", "trim", "toLowerCase", "toUpperCase", "then", "catch", "finally", "json", "text"].includes(mem)
        ) {
          if (!best || (awaiting && !best.isAsync)) {
            best = {
              calleeName: `${obj}.${mem}`,
              objectName: obj,
              memberName: mem,
              isAsync: awaiting,
            };
          }
        }
      } else if (
        ts.isPropertyAccessExpression(expr) &&
        ts.isPropertyAccessExpression(expr.expression) &&
        expr.expression.expression.kind === ts.SyntaxKind.ThisKeyword
      ) {
        const obj = expr.expression.name.text;
        const mem = expr.name.text;
        if (!["http", "httpClient", "prisma", "supabase", "db"].includes(obj)) {
          if (!best || (awaiting && !best.isAsync)) {
            best = {
              calleeName: `${obj}.${mem}`,
              objectName: obj,
              memberName: mem,
              isAsync: awaiting,
            };
          }
        }
      }
    }
    ts.forEachChild(n, (child) => visit(child, awaiting || insideAwait));
  };

  visit(node, false);
  return best;
}

function hasAwaitExpression(node: ts.Node): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found || ts.isFunctionLike(n)) return;
    if (ts.isAwaitExpression(n)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function detectStubFunction(
  fnNode: ts.FunctionLikeDeclaration,
  sf: ts.SourceFile
): { isStub: boolean; reason?: string } {
  const text = fnNode.getText(sf);
  if (/\b(FAKE|MOCK|DUMMY|STUB)_[A-Z0-9_]+/.test(text)) {
    return {
      isStub: true,
      reason: "Returns hardcoded fake/mock data instead of live implementation",
    };
  }
  const fullStart = fnNode.getFullStart();
  const leading = sf.text.slice(fullStart, fnNode.getStart(sf));
  if (/TODO\s*:\s*.*(fake|ersetzen|mock|stub|implement)/i.test(leading)) {
    return {
      isStub: true,
      reason: "Marked with TODO comment indicating placeholder/fake implementation",
    };
  }
  if (
    fnNode.body &&
    ts.isBlock(fnNode.body) &&
    fnNode.body.statements.length === 0
  ) {
    return {
      isStub: true,
      reason: "Empty function body",
    };
  }
  return { isStub: false };
}

function computeCyclomaticComplexity(fnNode: ts.FunctionLikeDeclaration): number {
  let complexity = 1;
  const visit = (n: ts.Node) => {
    if (n !== fnNode && ts.isFunctionLike(n)) {
      // Do not inflate parent complexity with nested function declarations
      return;
    }
    if (
      ts.isIfStatement(n) ||
      ts.isConditionalExpression(n) ||
      ts.isForStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n) ||
      ts.isCatchClause(n)
    ) {
      complexity++;
    } else if (ts.isCaseClause(n)) {
      complexity++;
    } else if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.kind;
      if (
        op === ts.SyntaxKind.AmpersandAmpersandToken ||
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken
      ) {
        complexity++;
      }
    }
    ts.forEachChild(n, visit);
  };
  if (fnNode.body) {
    visit(fnNode.body);
  }
  return complexity;
}

class FunctionCfgBuilder {
  private readonly sf: ts.SourceFile;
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
  private readonly switchStack: SwitchContext[] = [];
  private readonly tryStack: TryContext[] = [];
  private readonly endNodeId: string;

  constructor(sf: ts.SourceFile, fnId: string) {
    this.sf = sf;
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
    const fullNode: CfgNode = {
      id,
      ...node,
      tryGroupId: node.tryGroupId ?? activeTry?.groupId,
    };
    this.nodes.push(fullNode);
    return fullNode;
  }

  private addEdge(
    source: string,
    target: string,
    kind: CfgEdgeKind = "normal",
    label?: string
  ): void {
    if (!source || !target) return;
    // Prevent exact duplicate edges
    const dup = this.edges.find(
      (e) =>
        e.source === source &&
        e.target === target &&
        e.kind === kind &&
        e.label === label
    );
    if (dup) return;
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

  public build(
    fnNode: ts.FunctionLikeDeclaration,
    displayName: string,
    params: string[],
    isAsync: boolean
  ): {
    nodes: CfgNode[];
    edges: CfgEdge[];
    calls: CallReference[];
    httpCalls: HttpCallRef[];
    sqlQueries: SqlQueryRef[];
    unprotectedAwaitNodes: AnalyzedFunctionRaw["unprotectedAwaitNodes"];
    switchesWithoutDefault: AnalyzedFunctionRaw["switchesWithoutDefault"];
    unreachableNodes: AnalyzedFunctionRaw["unreachableNodes"];
  } {
    const startLine = getLine(this.sf, fnNode.getStart(this.sf));
    const endLine = getEndLine(this.sf, fnNode);

    const startNode = this.addNode(
      {
        kind: "start",
        badge: isAsync ? "ASYNC START" : "START",
        semanticLabel: `${displayName}(${params.join(", ")})`,
        codeLabel: `${isAsync ? "async " : ""}${displayName}(${params.join(", ")})`,
        fullCode: cleanText(fnNode.getText(this.sf).split("{")[0] ?? displayName, 240),
        line: startLine,
        endLine: startLine,
        isAsync,
      },
      `${this.fnId}::start`
    );

    const initialExits: ExitPoint[] = [{ nodeId: startNode.id, kind: "normal" }];
    let finalExits: ExitPoint[] = initialExits;

    if (fnNode.body) {
      if (ts.isBlock(fnNode.body)) {
        finalExits = this.processStatements(fnNode.body.statements, initialExits);
      } else {
        // Concise arrow function body: () => expr
        const exprNode = this.createExpressionReturnNode(fnNode.body);
        this.connectExits(initialExits, exprNode.id);
        this.addEdge(exprNode.id, this.endNodeId, "normal");
        finalExits = [];
      }
    }

    // Create end node and connect any remaining fallthrough exits
    this.addNode(
      {
        kind: "end",
        badge: "END",
        semanticLabel: "End",
        codeLabel: "end",
        fullCode: `// End of ${displayName}`,
        line: endLine,
        endLine,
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

  private createExpressionReturnNode(expr: ts.Expression): CfgNode {
    const line = getLine(this.sf, expr.getStart(this.sf));
    const endLine = getEndLine(this.sf, expr);
    const isJsx = containsJsx(expr);
    const httpCall = detectHttpCallInNode(expr, this.sf);
    const sqlQuery = detectSqlQueryInNode(expr, this.sf);
    const primaryCall = extractPrimaryCall(expr, this.sf);

    const kind: CfgNodeKind = isJsx
      ? "jsx-render"
      : httpCall
      ? "http"
      : sqlQuery
      ? "sql"
      : "return";
    const badge = isJsx
      ? "RENDER JSX"
      : httpCall
      ? `HTTP ${httpCall.method}`
      : sqlQuery
      ? `SQL ${sqlQuery.op}`
      : "RETURN";

    const node = this.addNode({
      kind,
      badge,
      semanticLabel: isJsx
        ? "Render JSX UI"
        : httpCall
        ? `${httpCall.method} ${httpCall.normalizedPath}`
        : sqlQuery
        ? `${sqlQuery.op} · ${sqlQuery.table}`
        : `Return ${cleanText(expr.getText(this.sf), 42)}`,
      codeLabel: `return ${cleanText(expr.getText(this.sf), 48)}`,
      fullCode: fullSnippet(this.sf, expr),
      line,
      endLine,
      httpMethod: httpCall?.method,
      httpPath: httpCall?.normalizedPath,
      sqlOp: sqlQuery?.op,
      sqlTable: sqlQuery?.table,
    });

    if (httpCall) {
      this.httpCalls.push({ ...httpCall, nodeId: node.id });
    }
    if (sqlQuery) {
      this.sqlQueries.push({ ...sqlQuery, nodeId: node.id });
    }
    if (primaryCall) {
      this.calls.push({ ...primaryCall, nodeId: node.id, line });
    }
    return node;
  }

  private processStatements(
    statements: ts.NodeArray<ts.Statement> | ts.Statement[],
    incoming: ExitPoint[]
  ): ExitPoint[] {
    let currentExits = incoming;

    for (const stmt of statements) {
      // Skip nested function declarations inside a component body (they are extracted as separate FunctionFlows)
      if (ts.isFunctionDeclaration(stmt)) {
        continue;
      }

      if (currentExits.length === 0) {
        // Dead / unreachable statement!
        const line = getLine(this.sf, stmt.getStart(this.sf));
        const endLine = getEndLine(this.sf, stmt);
        const snippet = cleanText(stmt.getText(this.sf), 56);
        const deadNode = this.addNode({
          kind: "process",
          badge: "UNREACHABLE",
          semanticLabel: `Unreachable: ${snippet}`,
          codeLabel: snippet,
          fullCode: fullSnippet(this.sf, stmt),
          line,
          endLine,
          isUnreachable: true,
          hasWarning: true,
          warningMessage: "Unreachable code after return/throw/break/continue",
        });
        this.unreachableNodes.push({
          nodeId: deadNode.id,
          line,
          endLine,
          snippet,
        });
        continue;
      }

      currentExits = this.processStatement(stmt, currentExits);
    }

    return currentExits;
  }

  private processStatement(stmt: ts.Statement, incoming: ExitPoint[]): ExitPoint[] {
    if (ts.isBlock(stmt)) {
      return this.processStatements(stmt.statements, incoming);
    }

    if (ts.isEmptyStatement(stmt)) {
      return incoming;
    }

    if (ts.isIfStatement(stmt)) {
      return this.processIf(stmt, incoming);
    }

    if (ts.isSwitchStatement(stmt)) {
      return this.processSwitch(stmt, incoming);
    }

    if (
      ts.isForStatement(stmt) ||
      ts.isForOfStatement(stmt) ||
      ts.isForInStatement(stmt) ||
      ts.isWhileStatement(stmt)
    ) {
      return this.processLoop(stmt, incoming);
    }

    if (ts.isDoStatement(stmt)) {
      return this.processDoWhile(stmt, incoming);
    }

    if (ts.isTryStatement(stmt)) {
      return this.processTry(stmt, incoming);
    }

    if (ts.isReturnStatement(stmt)) {
      return this.processReturn(stmt, incoming);
    }

    if (ts.isThrowStatement(stmt)) {
      return this.processThrow(stmt, incoming);
    }

    if (ts.isBreakStatement(stmt)) {
      const line = getLine(this.sf, stmt.getStart(this.sf));
      const breakNode = this.addNode({
        kind: "process",
        badge: "BREAK",
        semanticLabel: "Break",
        codeLabel: "break;",
        fullCode: stmt.getText(this.sf),
        line,
        endLine: line,
      });
      this.connectExits(incoming, breakNode.id);
      const topSwitch = this.switchStack[this.switchStack.length - 1];
      const topLoop = this.loopStack[this.loopStack.length - 1];
      if (topSwitch) {
        topSwitch.breakExits.push({ nodeId: breakNode.id, kind: "normal" });
      } else if (topLoop) {
        topLoop.breakExits.push({ nodeId: breakNode.id, kind: "loop-exit", label: "Break" });
      }
      return [];
    }

    if (ts.isContinueStatement(stmt)) {
      const line = getLine(this.sf, stmt.getStart(this.sf));
      const contNode = this.addNode({
        kind: "process",
        badge: "CONTINUE",
        semanticLabel: "Continue loop",
        codeLabel: "continue;",
        fullCode: stmt.getText(this.sf),
        line,
        endLine: line,
      });
      this.connectExits(incoming, contNode.id);
      const topLoop = this.loopStack[this.loopStack.length - 1];
      if (topLoop) {
        this.addEdge(contNode.id, topLoop.continueTarget, "loop-back", "Continue");
      }
      return [];
    }

    // Check for variable declaration with top-level ternary expression (e.g. `const data = cond ? await a() : await b()`)
    if (ts.isVariableStatement(stmt) && stmt.declarationList.declarations.length === 1) {
      const decl = stmt.declarationList.declarations[0];
      if (decl.initializer && ts.isConditionalExpression(decl.initializer)) {
        return this.processTernaryAssignment(stmt, decl, decl.initializer, incoming);
      }
    }

    // Regular statement (variable decl, expression statement, etc.)
    return this.processSimpleOrSideEffectStatement(stmt, incoming);
  }

  private processTernaryAssignment(
    stmt: ts.VariableStatement,
    decl: ts.VariableDeclaration,
    cond: ts.ConditionalExpression,
    incoming: ExitPoint[]
  ): ExitPoint[] {
    const varName = decl.name.getText(this.sf);
    const condText = cleanText(cond.condition.getText(this.sf), 50);
    const line = getLine(this.sf, stmt.getStart(this.sf));
    const endLine = getEndLine(this.sf, stmt);

    const decisionNode = this.addNode({
      kind: "decision",
      badge: "IF ?",
      semanticLabel: `${condText}?`,
      codeLabel: `${condText} ? … : …`,
      fullCode: fullSnippet(this.sf, stmt),
      line,
      endLine: getEndLine(this.sf, cond.condition),
    });
    this.connectExits(incoming, decisionNode.id);

    const trueNode = this.createBranchExprNode(varName, cond.whenTrue);
    const falseNode = this.createBranchExprNode(varName, cond.whenFalse);

    this.addEdge(decisionNode.id, trueNode.id, "true", "True");
    this.addEdge(decisionNode.id, falseNode.id, "false", "False");

    const activeTry = this.tryStack[this.tryStack.length - 1];
    if (activeTry) {
      if (trueNode.isAsync || trueNode.kind === "call" || trueNode.kind === "http") {
        activeTry.errorSources.push(trueNode.id);
      }
      if (falseNode.isAsync || falseNode.kind === "call" || falseNode.kind === "http") {
        activeTry.errorSources.push(falseNode.id);
      }
    }

    return [
      { nodeId: trueNode.id, kind: "normal" },
      { nodeId: falseNode.id, kind: "normal" },
    ];
  }

  private createBranchExprNode(varName: string, expr: ts.Expression): CfgNode {
    const line = getLine(this.sf, expr.getStart(this.sf));
    const endLine = getEndLine(this.sf, expr);
    const isAsync = hasAwaitExpression(expr);
    const httpCall = detectHttpCallInNode(expr, this.sf);
    const sqlQuery = detectSqlQueryInNode(expr, this.sf);
    const primaryCall = extractPrimaryCall(expr, this.sf);
    const raw = cleanText(expr.getText(this.sf), 48);

    const kind: CfgNodeKind = httpCall
      ? "http"
      : sqlQuery
      ? "sql"
      : primaryCall
      ? "call"
      : isAsync
      ? "async"
      : "process";

    const badge = httpCall
      ? `HTTP ${httpCall.method}`
      : sqlQuery
      ? `SQL ${sqlQuery.op}`
      : primaryCall
      ? isAsync
        ? "AWAIT CALL"
        : "CALL"
      : isAsync
      ? "AWAIT"
      : "SET";

    const node = this.addNode({
      kind,
      badge,
      semanticLabel: `${varName} = ${primaryCall ? primaryCall.calleeName + "(…)" : raw}`,
      codeLabel: `${varName} = ${raw}`,
      fullCode: `${varName} = ${fullSnippet(this.sf, expr)}`,
      line,
      endLine,
      isAsync,
      httpMethod: httpCall?.method,
      httpPath: httpCall?.normalizedPath,
      sqlOp: sqlQuery?.op,
      sqlTable: sqlQuery?.table,
    });

    if (httpCall) this.httpCalls.push({ ...httpCall, nodeId: node.id });
    if (sqlQuery) this.sqlQueries.push({ ...sqlQuery, nodeId: node.id });
    if (primaryCall) this.calls.push({ ...primaryCall, nodeId: node.id, line });
    return node;
  }

  private processIf(stmt: ts.IfStatement, incoming: ExitPoint[]): ExitPoint[] {
    const condText = cleanText(stmt.expression.getText(this.sf), 54);
    const line = getLine(this.sf, stmt.getStart(this.sf));
    const condEndLine = getEndLine(this.sf, stmt.expression);

    const decisionNode = this.addNode({
      kind: "decision",
      badge: "IF",
      semanticLabel: `${condText}?`,
      codeLabel: `if (${condText})`,
      fullCode: fullSnippet(this.sf, stmt.expression),
      line,
      endLine: condEndLine,
    });
    this.connectExits(incoming, decisionNode.id);

    const thenExits = this.processStatement(stmt.thenStatement, [
      { nodeId: decisionNode.id, kind: "true", label: "True" },
    ]);

    let elseExits: ExitPoint[];
    if (stmt.elseStatement) {
      elseExits = this.processStatement(stmt.elseStatement, [
        { nodeId: decisionNode.id, kind: "false", label: "False" },
      ]);
    } else {
      elseExits = [{ nodeId: decisionNode.id, kind: "false", label: "False" }];
    }

    return [...thenExits, ...elseExits];
  }

  private processSwitch(stmt: ts.SwitchStatement, incoming: ExitPoint[]): ExitPoint[] {
    const exprText = cleanText(stmt.expression.getText(this.sf), 48);
    const line = getLine(this.sf, stmt.getStart(this.sf));
    const endLine = getEndLine(this.sf, stmt.expression);

    const switchNode = this.addNode({
      kind: "decision",
      badge: "SWITCH",
      semanticLabel: `switch (${exprText})`,
      codeLabel: `switch (${exprText})`,
      fullCode: fullSnippet(this.sf, stmt.expression),
      line,
      endLine,
    });
    this.connectExits(incoming, switchNode.id);

    const switchCtx: SwitchContext = { breakExits: [] };
    this.switchStack.push(switchCtx);

    let hasDefault = false;
    let fallthroughExits: ExitPoint[] = [];

    for (const clause of stmt.caseBlock.clauses) {
      const label = ts.isDefaultClause(clause)
        ? "default"
        : `case ${cleanText(clause.expression.getText(this.sf), 26)}`;
      if (ts.isDefaultClause(clause)) {
        hasDefault = true;
      }

      const entryExits: ExitPoint[] = [
        ...fallthroughExits,
        { nodeId: switchNode.id, kind: "case", label },
      ];

      if (clause.statements.length === 0) {
        fallthroughExits = entryExits;
      } else {
        fallthroughExits = this.processStatements(clause.statements, entryExits);
      }
    }

    this.switchStack.pop();

    const allExits: ExitPoint[] = [...switchCtx.breakExits, ...fallthroughExits];
    if (!hasDefault) {
      this.switchesWithoutDefault.push({
        nodeId: switchNode.id,
        line,
        endLine,
        expr: exprText,
      });
      allExits.push({
        nodeId: switchNode.id,
        kind: "false",
        label: "No Match",
      });
    }

    return allExits;
  }

  private processLoop(
    stmt:
      | ts.ForStatement
      | ts.ForOfStatement
      | ts.ForInStatement
      | ts.WhileStatement,
    incoming: ExitPoint[]
  ): ExitPoint[] {
    const line = getLine(this.sf, stmt.getStart(this.sf));
    let badge = "LOOP";
    let headerText = "";
    let endLine = line;

    if (ts.isWhileStatement(stmt)) {
      badge = "WHILE";
      headerText = cleanText(stmt.expression.getText(this.sf), 48);
      endLine = getEndLine(this.sf, stmt.expression);
    } else if (ts.isForOfStatement(stmt)) {
      badge = "FOR..OF";
      headerText = `${cleanText(stmt.initializer.getText(this.sf), 24)} of ${cleanText(stmt.expression.getText(this.sf), 28)}`;
      endLine = getEndLine(this.sf, stmt.expression);
    } else if (ts.isForInStatement(stmt)) {
      badge = "FOR..IN";
      headerText = `${cleanText(stmt.initializer.getText(this.sf), 24)} in ${cleanText(stmt.expression.getText(this.sf), 28)}`;
      endLine = getEndLine(this.sf, stmt.expression);
    } else {
      badge = "FOR";
      const cond = stmt.condition ? cleanText(stmt.condition.getText(this.sf), 40) : "forever";
      headerText = cond;
      endLine = stmt.incrementor
        ? getEndLine(this.sf, stmt.incrementor)
        : stmt.condition
        ? getEndLine(this.sf, stmt.condition)
        : line;
    }

    const loopNode = this.addNode({
      kind: "loop",
      badge,
      semanticLabel: headerText,
      codeLabel: `${badge.toLowerCase()} (${headerText})`,
      fullCode: cleanText(stmt.getText(this.sf).split("{")[0] ?? headerText, 240),
      line,
      endLine,
    });
    this.connectExits(incoming, loopNode.id);

    const loopCtx: LoopContext = {
      continueTarget: loopNode.id,
      breakExits: [],
    };
    this.loopStack.push(loopCtx);

    const bodyExits = this.processStatement(stmt.statement, [
      { nodeId: loopNode.id, kind: "loop-body", label: "Loop" },
    ]);
    for (const ex of bodyExits) {
      this.addEdge(ex.nodeId, loopNode.id, "loop-back", "Repeat");
    }

    this.loopStack.pop();

    return [
      { nodeId: loopNode.id, kind: "loop-exit", label: "Done" },
      ...loopCtx.breakExits,
    ];
  }

  private processDoWhile(stmt: ts.DoStatement, incoming: ExitPoint[]): ExitPoint[] {
    const condText = cleanText(stmt.expression.getText(this.sf), 46);
    const line = getLine(this.sf, stmt.getStart(this.sf));
    const condLine = getLine(this.sf, stmt.expression.getStart(this.sf));

    const doStart = this.addNode({
      kind: "loop",
      badge: "DO",
      semanticLabel: "Do loop body",
      codeLabel: "do { … }",
      fullCode: "do { … }",
      line,
      endLine: line,
    });
    this.connectExits(incoming, doStart.id);

    const condNodeId = this.nextNodeId("loop");
    const loopCtx: LoopContext = {
      continueTarget: condNodeId,
      breakExits: [],
    };
    this.loopStack.push(loopCtx);

    const bodyExits = this.processStatement(stmt.statement, [
      { nodeId: doStart.id, kind: "normal" },
    ]);

    this.loopStack.pop();

    const condNode = this.addNode(
      {
        kind: "loop",
        badge: "WHILE ?",
        semanticLabel: `while (${condText})?`,
        codeLabel: `while (${condText})`,
        fullCode: fullSnippet(this.sf, stmt.expression),
        line: condLine,
        endLine: getEndLine(this.sf, stmt.expression),
      },
      condNodeId
    );
    this.connectExits(bodyExits, condNode.id);
    this.addEdge(condNode.id, doStart.id, "loop-back", "Repeat");

    return [
      { nodeId: condNode.id, kind: "loop-exit", label: "False" },
      ...loopCtx.breakExits,
    ];
  }

  private processTry(stmt: ts.TryStatement, incoming: ExitPoint[]): ExitPoint[] {
    this.tryGroupCounter++;
    const groupId = `${this.fnId}::try_${this.tryGroupCounter}`;
    const line = getLine(this.sf, stmt.getStart(this.sf));

    const tryNode = this.addNode({
      kind: "try",
      badge: "TRY",
      semanticLabel: "Try block",
      codeLabel: "try {",
      fullCode: fullSnippet(this.sf, stmt),
      line,
      endLine: line,
      tryGroupId: groupId,
    });
    this.connectExits(incoming, tryNode.id);

    const catchNodeId = stmt.catchClause ? this.nextNodeId("catch") : undefined;
    const tryCtx: TryContext = {
      groupId,
      catchEntryId: catchNodeId,
      errorSources: [],
    };
    this.tryStack.push(tryCtx);

    const tryExits = this.processStatements(stmt.tryBlock.statements, [
      { nodeId: tryNode.id, kind: "normal" },
    ]);

    this.tryStack.pop();

    let catchExits: ExitPoint[] = [];
    if (stmt.catchClause && catchNodeId) {
      const catchLine = getLine(this.sf, stmt.catchClause.getStart(this.sf));
      const varText = stmt.catchClause.variableDeclaration
        ? stmt.catchClause.variableDeclaration.name.getText(this.sf)
        : "";
      const catchNode = this.addNode(
        {
          kind: "catch",
          badge: "CATCH",
          semanticLabel: varText ? `Catch (${varText})` : "Catch Error",
          codeLabel: varText ? `catch (${varText})` : "catch",
          fullCode: fullSnippet(this.sf, stmt.catchClause),
          line: catchLine,
          endLine: catchLine,
          tryGroupId: groupId,
        },
        catchNodeId
      );

      // Wire error edge from the try block (or specific risky nodes if present, fallback to tryNode)
      if (tryCtx.errorSources.length > 0) {
        // Connect last risky source or try header cleanly to keep diagram uncluttered
        const uniqueSources = [...new Set(tryCtx.errorSources)].slice(0, 2);
        for (const src of uniqueSources) {
          this.addEdge(src, catchNode.id, "error", "On Error");
        }
      } else {
        this.addEdge(tryNode.id, catchNode.id, "error", "On Error");
      }

      catchExits = this.processStatements(stmt.catchClause.block.statements, [
        { nodeId: catchNode.id, kind: "normal" },
      ]);
    }

    const combinedExits = [...tryExits, ...catchExits];

    if (stmt.finallyBlock) {
      const finLine = getLine(this.sf, stmt.finallyBlock.getStart(this.sf));
      const finNode = this.addNode({
        kind: "finally",
        badge: "FINALLY",
        semanticLabel: "Finally (always)",
        codeLabel: "finally {",
        fullCode: fullSnippet(this.sf, stmt.finallyBlock),
        line: finLine,
        endLine: finLine,
        tryGroupId: groupId,
      });
      for (const ex of combinedExits) {
        this.addEdge(ex.nodeId, finNode.id, "finally", ex.label);
      }
      return this.processStatements(stmt.finallyBlock.statements, [
        { nodeId: finNode.id, kind: "normal" },
      ]);
    }

    return combinedExits;
  }

  private processReturn(stmt: ts.ReturnStatement, incoming: ExitPoint[]): ExitPoint[] {
    const line = getLine(this.sf, stmt.getStart(this.sf));
    const endLine = getEndLine(this.sf, stmt);
    const expr = stmt.expression;

    if (!expr) {
      const node = this.addNode({
        kind: "return",
        badge: "RETURN",
        semanticLabel: "Return",
        codeLabel: "return;",
        fullCode: "return;",
        line,
        endLine,
      });
      this.connectExits(incoming, node.id);
      this.addEdge(node.id, this.endNodeId, "normal");
      return [];
    }

    const resInfo = detectExpressResponse(expr, this.sf);
    const isJsx = containsJsx(expr);
    const httpCall = detectHttpCallInNode(expr, this.sf);
    const sqlQuery = detectSqlQueryInNode(expr, this.sf);
    const primaryCall = extractPrimaryCall(expr, this.sf);
    const isAsync = hasAwaitExpression(expr);

    let kind: CfgNodeKind = "return";
    let badge = "RETURN";
    let semanticLabel = `Return ${cleanText(expr.getText(this.sf), 44)}`;

    if (resInfo) {
      kind = "http";
      badge = resInfo.badge;
      semanticLabel = resInfo.label;
    } else if (isJsx) {
      kind = "jsx-render";
      badge = "RENDER JSX";
      semanticLabel = "Render Component JSX";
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
      codeLabel: cleanText(stmt.getText(this.sf), 56),
      fullCode: fullSnippet(this.sf, stmt),
      line,
      endLine,
      isAsync,
      httpMethod: httpCall?.method,
      httpPath: httpCall?.normalizedPath,
      sqlOp: sqlQuery?.op,
      sqlTable: sqlQuery?.table,
    });

    if (httpCall) this.httpCalls.push({ ...httpCall, nodeId: node.id });
    if (sqlQuery) this.sqlQueries.push({ ...sqlQuery, nodeId: node.id });
    if (primaryCall) this.calls.push({ ...primaryCall, nodeId: node.id, line });

    this.connectExits(incoming, node.id);
    this.addEdge(node.id, this.endNodeId, "normal");
    return [];
  }

  private processThrow(stmt: ts.ThrowStatement, incoming: ExitPoint[]): ExitPoint[] {
    const line = getLine(this.sf, stmt.getStart(this.sf));
    const endLine = getEndLine(this.sf, stmt);
    const exprText = cleanText(stmt.expression.getText(this.sf), 48);

    const node = this.addNode({
      kind: "throw",
      badge: "THROW",
      semanticLabel: `Throw ${exprText.replace(/^new\s+Error\(/, "").replace(/\)$/, "")}`,
      codeLabel: `throw ${exprText}`,
      fullCode: fullSnippet(this.sf, stmt),
      line,
      endLine,
    });
    this.connectExits(incoming, node.id);

    const activeTry = this.tryStack[this.tryStack.length - 1];
    if (activeTry?.catchEntryId) {
      this.addEdge(node.id, activeTry.catchEntryId, "error", "Throw");
    } else {
      this.addEdge(node.id, this.endNodeId, "error", "Uncaught Error");
    }
    return [];
  }

  private processSimpleOrSideEffectStatement(
    stmt: ts.Statement,
    incoming: ExitPoint[]
  ): ExitPoint[] {
    const line = getLine(this.sf, stmt.getStart(this.sf));
    const endLine = getEndLine(this.sf, stmt);
    const rawCode = cleanText(stmt.getText(this.sf), 58);

    const isAsync = hasAwaitExpression(stmt);
    const httpCall = detectHttpCallInNode(stmt, this.sf);
    const sqlQuery = detectSqlQueryInNode(stmt, this.sf);
    const resInfo = detectExpressResponse(stmt, this.sf);
    const primaryCall = extractPrimaryCall(stmt, this.sf);

    let kind: CfgNodeKind = "process";
    let badge = "STEP";
    let semanticLabel = rawCode;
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
    } else if (/\buseEffect\s*\(/.test(rawCode)) {
      kind = "async";
      badge = "EFFECT";
      semanticLabel = primaryCall
        ? `useEffect → ${primaryCall.calleeName}(…)`
        : "useEffect side-effect";
    } else if (/\buseState\s*[<(]/.test(rawCode)) {
      kind = "process";
      badge = "STATE";
      const match = rawCode.match(/const\s+\[(\w+)/);
      semanticLabel = match ? `Init state: ${match[1]}` : rawCode;
      isSimpleStatement = true;
    } else if (/\bnext\s*\(\s*\w+\s*\)/.test(rawCode)) {
      kind = "http";
      badge = "NEXT(err)";
      semanticLabel = `Forward error: ${rawCode}`;
    } else if (primaryCall) {
      kind = "call";
      badge = isAsync ? "AWAIT CALL" : "CALL";
      const assignMatch = rawCode.match(/^(?:const|let|var)\s+(\w+)\s*=/);
      semanticLabel = assignMatch
        ? `${assignMatch[1]} ← ${primaryCall.calleeName}(…)`
        : `${primaryCall.calleeName}(…)`;
    } else if (isAsync) {
      kind = "async";
      badge = "AWAIT";
      semanticLabel = rawCode.replace(/^(?:const|let|var)\s+/, "");
    } else {
      const setStateMatch = rawCode.match(/^set([A-Z]\w*)\((.*)\);?$/);
      if (setStateMatch) {
        badge = "STATE";
        semanticLabel = `Set ${setStateMatch[1].toLowerCase()}: ${cleanText(setStateMatch[2], 32)}`;
        isSimpleStatement = true;
      } else if (ts.isVariableStatement(stmt)) {
        badge = "VAR";
        semanticLabel = rawCode.replace(/;$/, "");
        isSimpleStatement = true;
      } else {
        badge = "STEP";
        semanticLabel = rawCode.replace(/;$/, "");
        isSimpleStatement = true;
      }
    }

    const node = this.addNode({
      kind,
      badge,
      semanticLabel,
      codeLabel: rawCode,
      fullCode: fullSnippet(this.sf, stmt),
      line,
      endLine,
      isAsync,
      isSimpleStatement,
      httpMethod: httpCall?.method,
      httpPath: httpCall?.normalizedPath,
      sqlOp: sqlQuery?.op,
      sqlTable: sqlQuery?.table,
    });

    if (httpCall) this.httpCalls.push({ ...httpCall, nodeId: node.id });
    if (sqlQuery) this.sqlQueries.push({ ...sqlQuery, nodeId: node.id });
    if (primaryCall) this.calls.push({ ...primaryCall, nodeId: node.id, line });

    const activeTry = this.tryStack[this.tryStack.length - 1];
    if (activeTry) {
      if (isAsync || kind === "http" || kind === "sql" || kind === "call") {
        activeTry.errorSources.push(node.id);
      }
    } else if (isAsync && !/\.catch\s*\(/.test(rawCode)) {
      this.unprotectedAwaitNodes.push({
        nodeId: node.id,
        line,
        endLine,
        snippet: rawCode,
      });
    }

    this.connectExits(incoming, node.id);
    return [{ nodeId: node.id, kind: "normal" }];
  }
}

export function extractFunctionsFromFile(
  file: ScannedFile
): {
  sourceFile: ts.SourceFile;
  functions: AnalyzedFunctionRaw[];
} {
  if (file.ext === ".conf" || file.ext === ".prisma") {
    const emptySf = ts.createSourceFile(
      file.absPath,
      "",
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS
    );
    return { sourceFile: emptySf, functions: [] };
  }

  const extracted = extractScriptFromFile(file.content, file.ext);

  const sf = ts.createSourceFile(
    file.absPath,
    extracted.code,
    ts.ScriptTarget.Latest,
    true,
    extracted.scriptKind
  );

  const results: AnalyzedFunctionRaw[] = [];
  const usedIds = new Set<string>();

  const makeUniqueId = (base: string): string => {
    let candidate = base;
    let i = 2;
    while (usedIds.has(candidate)) {
      candidate = `${base}#${i++}`;
    }
    usedIds.add(candidate);
    return candidate;
  };

  const hasExportModifier = (node: ts.Node): boolean => {
    if (!ts.canHaveModifiers(node)) return false;
    const mods = ts.getModifiers(node);
    return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  };

  const hasAsyncModifier = (node: ts.FunctionLikeDeclaration): boolean => {
    if (!ts.canHaveModifiers(node)) return false;
    const mods = ts.getModifiers(node);
    return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
  };

  const buildFn = (
    fnNode: ts.FunctionLikeDeclaration,
    name: string,
    kind: FunctionFlow["kind"],
    isExported: boolean,
    parentFunctionId?: string,
    parentName?: string
  ): string => {
    const qualifiedName = parentName ? `${parentName}.${name}` : name;
    const fnId = makeUniqueId(`fn::${file.relPath}::${qualifiedName}`);
    const isAsync = hasAsyncModifier(fnNode);
    const params = fnNode.parameters.map((p) => cleanText(p.name.getText(sf), 24));
    const returnType = fnNode.type ? cleanText(fnNode.type.getText(sf), 40) : undefined;
    const signature = `${isAsync ? "async " : ""}${name}(${fnNode.parameters
      .map((p) => cleanText(p.getText(sf), 28))
      .join(", ")})${returnType ? `: ${returnType}` : ""}`;

    const builder = new FunctionCfgBuilder(sf, fnId);
    const built = builder.build(fnNode, name, params, isAsync);
    const stub = detectStubFunction(fnNode, sf);

    const flow: FunctionFlow = {
      id: fnId,
      name,
      qualifiedName,
      kind,
      isAsync,
      isExported,
      layer: file.layer,
      filePath: file.absPath,
      relativePath: file.relPath,
      startLine: getLine(sf, fnNode.getStart(sf)),
      endLine: getEndLine(sf, fnNode),
      params,
      returnType,
      signature,
      cyclomaticComplexity: computeCyclomaticComplexity(fnNode),
      parentFunctionId,
      nodes: built.nodes,
      edges: built.edges,
      calleeIds: [],
      callerIds: [],
      httpCalls: built.httpCalls,
      sqlQueries: built.sqlQueries,
      isStub: stub.isStub || undefined,
      stubReason: stub.reason,
    };

    results.push({
      flow,
      calls: built.calls,
      unprotectedAwaitNodes: built.unprotectedAwaitNodes,
      switchesWithoutDefault: built.switchesWithoutDefault,
      unreachableNodes: built.unreachableNodes,
    });

    return fnId;
  };

  const inferFnKind = (
    fnNode: ts.FunctionLikeDeclaration,
    name: string,
    parentId?: string
  ): FunctionFlow["kind"] => {
    if (parentId) {
      return "handler";
    }
    if (
      (file.ext === ".tsx" || file.ext === ".jsx") &&
      /^[A-Z]/.test(name) &&
      fnNode.body &&
      containsJsx(fnNode.body)
    ) {
      return "component";
    }
    return "function";
  };

  // Walk top-level statements + nested functions inside React components + inline Express routes
  const visitTopLevel = (stmt: ts.Statement) => {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      const fnKind = inferFnKind(stmt, name);
      const fnId = buildFn(stmt, name, fnKind, hasExportModifier(stmt));
      // Extract nested named function declarations & handlers inside React components
      if (stmt.body) {
        extractNestedFunctions(stmt.body, fnId, name);
      }
      return;
    }

    if (ts.isVariableStatement(stmt)) {
      const exported = hasExportModifier(stmt);
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          if (
            ts.isArrowFunction(decl.initializer) ||
            ts.isFunctionExpression(decl.initializer)
          ) {
            const name = decl.name.text;
            const kind =
              inferFnKind(decl.initializer, name) === "component"
                ? "component"
                : "arrow";
            const fnId = buildFn(decl.initializer, name, kind, exported);
            if (decl.initializer.body && ts.isBlock(decl.initializer.body)) {
              extractNestedFunctions(decl.initializer.body, fnId, name);
            }
          }
        }
      }
      return;
    }

    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const clsName = stmt.name.text;
      const exported = hasExportModifier(stmt);
      for (const member of stmt.members) {
        if (ts.isMethodDeclaration(member) && member.name) {
          const mName = member.name.getText(sf);
          buildFn(member, mName, "method", exported, undefined, clsName);
        }
      }
      return;
    }

    // Inline Express route handlers: app.get("/status", (_req, res) => { ... })
    if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression)) {
      const call = stmt.expression;
      if (ts.isPropertyAccessExpression(call.expression)) {
        const method = call.expression.name.text.toLowerCase();
        if (["get", "post", "put", "patch", "delete"].includes(method)) {
          const arg0 = call.arguments[0];
          const lastArg = call.arguments[call.arguments.length - 1];
          if (
            arg0 &&
            (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) &&
            lastArg &&
            (ts.isArrowFunction(lastArg) || ts.isFunctionExpression(lastArg))
          ) {
            const routeName = `${method.toUpperCase()} ${arg0.text}`;
            buildFn(lastArg, routeName, "route-handler", true);
          }
        }
      }
    }
  };

  const extractNestedFunctions = (
    block: ts.Block,
    parentId: string,
    parentName: string
  ) => {
    let effectIdx = 0;
    for (const stmt of block.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        buildFn(stmt, stmt.name.text, "handler", false, parentId, parentName);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            decl.initializer &&
            (ts.isArrowFunction(decl.initializer) ||
              ts.isFunctionExpression(decl.initializer))
          ) {
            buildFn(
              decl.initializer,
              decl.name.text,
              "handler",
              false,
              parentId,
              parentName
            );
          }
        }
      } else if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression)) {
        const exprText = stmt.expression.expression.getText(sf);
        if (exprText === "useEffect" && stmt.expression.arguments[0]) {
          const cb = stmt.expression.arguments[0];
          if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
            effectIdx++;
            buildFn(
              cb,
              `useEffect#${effectIdx}`,
              "handler",
              false,
              parentId,
              parentName
            );
          }
        }
      }
    }
  };

  for (const stmt of sf.statements) {
    visitTopLevel(stmt);
  }

  // Fallback for files with top-level code but no named functions (e.g. server.ts / main.tsx)
  if (results.length === 0 && sf.statements.length > 0) {
    const fileLabel = path.basename(file.relPath);
    const fnId = makeUniqueId(`fn::${file.relPath}::module`);
    const fakeBody = ts.factory.createBlock(sf.statements);
    const nodes: CfgNode[] = [];
    const edges: CfgEdge[] = [];
    const startId = `${fnId}::start`;
    const endId = `${fnId}::end`;
    nodes.push({
      id: startId,
      kind: "start",
      badge: "MODULE",
      semanticLabel: fileLabel,
      codeLabel: fileLabel,
      fullCode: `// Module ${file.relPath}`,
      line: 1,
      endLine: 1,
    });
    let prevId = startId;
    let idx = 0;
    for (const s of sf.statements) {
      if (ts.isImportDeclaration(s)) continue;
      idx++;
      const nid = `${fnId}::step_${idx}`;
      const ln = getLine(sf, s.getStart(sf));
      const eln = getEndLine(sf, s);
      const txt = cleanText(s.getText(sf), 56);
      nodes.push({
        id: nid,
        kind: "process",
        badge: "EXEC",
        semanticLabel: txt,
        codeLabel: txt,
        fullCode: fullSnippet(sf, s),
        line: ln,
        endLine: eln,
        isSimpleStatement: true,
      });
      edges.push({ id: `${fnId}::e_${idx}`, source: prevId, target: nid, kind: "normal" });
      prevId = nid;
    }
    const lastLine = sf.getLineAndCharacterOfPosition(sf.getEnd()).line + 1;
    nodes.push({
      id: endId,
      kind: "end",
      badge: "END",
      semanticLabel: "End",
      codeLabel: "end",
      fullCode: `// End of ${fileLabel}`,
      line: lastLine,
      endLine: lastLine,
    });
    edges.push({ id: `${fnId}::e_end`, source: prevId, target: endId, kind: "normal" });
    void fakeBody;

    results.push({
      flow: {
        id: fnId,
        name: fileLabel,
        qualifiedName: fileLabel,
        kind: "function",
        isAsync: false,
        isExported: false,
        layer: file.layer,
        filePath: file.absPath,
        relativePath: file.relPath,
        startLine: 1,
        endLine: lastLine,
        params: [],
        signature: `module ${fileLabel}`,
        cyclomaticComplexity: 1,
        nodes,
        edges,
        calleeIds: [],
        callerIds: [],
        httpCalls: [],
        sqlQueries: [],
      },
      calls: [],
      unprotectedAwaitNodes: [],
      switchesWithoutDefault: [],
      unreachableNodes: [],
    });
  }

  return { sourceFile: sf, functions: results };
}
