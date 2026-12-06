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
import {
  findMatchingClose,
  lineNumberAt,
  parseBraceBody,
  stripCCommentsPreserveLines,
  type ParsedStatement,
} from "./braceParser";
import type { AnalyzedFunctionRaw, CallReference } from "./cfgBuilder";
import { normalizeHttpPath } from "./cfgBuilder";
import type { ScannedFile } from "./fileScanner";

export interface GoJavaImport {
  lang: "go" | "java";
  localName: string; // Go package alias/base or Java class simple name
  importPath: string; // Go import path or Java FQN
  line: number;
}

export interface GoJavaFieldBinding {
  fieldName: string; // e.g. "userService" or "repo"
  typeName: string; // e.g. "UserService" or "UserRepository"
}

export interface GoJavaRoute {
  method: string;
  fullPath: string;
  handlerFunctionId?: string;
  handlerRefName?: string; // e.g. "h.GetUser" or "getUser"
  line: number;
}

export interface AnalyzedGoJavaFile {
  lang: "go" | "java";
  packageName: string;
  classNames: string[];
  entityTableMap: Map<string, string>; // ClassName/RepoName -> table name
  functions: AnalyzedFunctionRaw[];
  imports: GoJavaImport[];
  fieldBindings: GoJavaFieldBinding[];
  routes: GoJavaRoute[];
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

function cleanText(text: string, maxLen = 64): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= maxLen
    ? single
    : single.slice(0, maxLen - 1).trimEnd() + "…";
}

export function normalizeGoJavaRoutePath(raw: string): string {
  let p = raw.trim();
  // Chi / Go 1.22 / Spring `{id}` -> `:id`
  p = p.replace(/\{([A-Za-z_][A-Za-z0-9_]*)(?::[^}]+)?\}/g, ":$1");
  if (!p.startsWith("/")) p = "/" + p;
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

function joinPaths(a: string, b: string): string {
  const pa = a === "/" ? "" : a.replace(/\/+$/, "");
  const pb = b === "/" ? "" : b.startsWith("/") ? b : `/${b}`;
  return `${pa}${pb}` || "/";
}

function detectGoJavaHttpCall(
  text: string,
  line: number,
  lang: "go" | "java"
): Omit<HttpCallRef, "nodeId"> | null {
  if (lang === "go") {
    const m = text.match(
      /\bhttp\.(Get|Post|Head)\s*\(\s*["'`]([^"'`]+)["'`]/
    );
    if (m) {
      return {
        method: m[1].toUpperCase(),
        rawPath: m[2],
        normalizedPath: normalizeHttpPath(m[2]),
        line,
        snippet: cleanText(text, 100),
      };
    }
    const reqM = text.match(
      /\bhttp\.NewRequest(?:WithContext)?\s*\([^,]*,?\s*["'](GET|POST|PUT|PATCH|DELETE)["']\s*,\s*["'`]([^"'`]+)["'`]/i
    );
    if (reqM) {
      return {
        method: reqM[1].toUpperCase(),
        rawPath: reqM[2],
        normalizedPath: normalizeHttpPath(reqM[2]),
        line,
        snippet: cleanText(text, 100),
      };
    }
    return null;
  }

  // Java: restTemplate.getForObject / postForObject / webClient.get().uri(...)
  const rtM = text.match(
    /\brestTemplate\.(get|post|put|delete|patch|exchange)(?:ForObject|ForEntity)?\s*\(\s*"([^"]+)"/i
  );
  if (rtM) {
    return {
      method: rtM[1].toUpperCase(),
      rawPath: rtM[2],
      normalizedPath: normalizeHttpPath(rtM[2].replace(/\{[^}]+\}/g, ":param")),
      line,
      snippet: cleanText(text, 100),
    };
  }
  const wcM = text.match(
    /\bwebClient\.(get|post|put|delete|patch)\s*\(\s*\)\s*\.uri\s*\(\s*"([^"]+)"/i
  );
  if (wcM) {
    return {
      method: wcM[1].toUpperCase(),
      rawPath: wcM[2],
      normalizedPath: normalizeHttpPath(wcM[2].replace(/\{[^}]+\}/g, ":param")),
      line,
      snippet: cleanText(text, 100),
    };
  }
  return null;
}

const JPA_OP_MAP: Record<string, string> = {
  findAll: "SELECT",
  findById: "SELECT",
  findOne: "SELECT",
  getReferenceById: "SELECT",
  existsById: "SELECT",
  count: "SELECT",
  save: "INSERT",
  saveAll: "INSERT",
  saveAndFlush: "INSERT",
  delete: "DELETE",
  deleteById: "DELETE",
  deleteAll: "DELETE",
};

const GORM_OP_MAP: Record<string, string> = {
  Find: "SELECT",
  First: "SELECT",
  Take: "SELECT",
  Last: "SELECT",
  Count: "SELECT",
  Scan: "SELECT",
  Create: "INSERT",
  Save: "UPDATE",
  Update: "UPDATE",
  Updates: "UPDATE",
  Delete: "DELETE",
};

function detectGoJavaSqlQuery(
  text: string,
  line: number,
  lang: "go" | "java"
): Omit<SqlQueryRef, "nodeId"> | null {
  const cleaned = text.replace(/\s+/g, " ").trim();

  // 1. Raw SQL (database/sql, pgx, sqlx, jdbcTemplate, @Query)
  const sqlPats: Array<[RegExp, string]> = [
    [/\bSELECT\b[\s\S]*?\bFROM\s+["'`]?([a-zA-Z_][a-zA-Z0-9_]*)["'`]?/i, "SELECT"],
    [/\bINSERT\s+INTO\s+["'`]?([a-zA-Z_][a-zA-Z0-9_]*)["'`]?/i, "INSERT"],
    [/\bUPDATE\s+["'`]?([a-zA-Z_][a-zA-Z0-9_]*)["'`]?/i, "UPDATE"],
    [/\bDELETE\s+FROM\s+["'`]?([a-zA-Z_][a-zA-Z0-9_]*)["'`]?/i, "DELETE"],
  ];
  for (const [re, op] of sqlPats) {
    const m = cleaned.match(re);
    if (m) {
      return { op, table: m[1].toLowerCase(), line, snippet: cleanText(cleaned, 110) };
    }
  }

  if (lang === "go") {
    // GORM: db.Find(&users) / db.First(&user, id) / db.Create(&order) / db.Model(&User{}).Updates(...)
    const modelM = cleaned.match(/\.Model\s*\(\s*&?([A-Z][A-Za-z0-9_]*)\s*\{/);
    const gormM = cleaned.match(
      /\.(Find|First|Take|Last|Count|Scan|Create|Save|Update|Updates|Delete)\s*\(\s*&?([A-Za-z_][A-Za-z0-9_]*)/
    );
    if (gormM && gormM[1] in GORM_OP_MAP) {
      const tbl = (modelM ? modelM[1] : gormM[2]).toLowerCase();
      return {
        op: GORM_OP_MAP[gormM[1]],
        table: tbl,
        line,
        snippet: cleanText(cleaned, 110),
      };
    }
    return null;
  }

  // Java Spring Data JPA: userRepository.findById(id) / orderRepo.findByStatus(...) / save(...)
  const jpaM = cleaned.match(
    /\b([a-zA-Z_][a-zA-Z0-9_]*(?:Repository|Repo))\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/
  );
  if (jpaM) {
    const rawTable = jpaM[1].replace(/(?:Repository|Repo)$/i, "").toLowerCase();
    const method = jpaM[2];
    let op = JPA_OP_MAP[method];
    if (!op) {
      if (/^(?:find|get|read|query|exists|count)/i.test(method)) op = "SELECT";
      else if (/^(?:save|insert|create)/i.test(method)) op = "INSERT";
      else if (/^(?:update)/i.test(method)) op = "UPDATE";
      else if (/^(?:delete|remove)/i.test(method)) op = "DELETE";
    }
    if (op && rawTable) {
      return { op, table: rawTable, line, snippet: cleanText(cleaned, 110) };
    }
  }

  return null;
}

function detectGoJavaHttpResponse(
  text: string,
  lang: "go" | "java"
): { badge: string; label: string } | null {
  if (lang === "go") {
    const ginCode = text.match(
      /\bc\.(?:JSON|String|Status|AbortWithStatusJSON)\s*\(\s*(?:http\.Status([A-Za-z]+)|(\d{3}))/
    );
    if (ginCode) {
      const code = ginCode[2] ?? mapGoHttpStatus(ginCode[1]);
      return { badge: `RES ${code}`, label: `HTTP Response (${code})` };
    }
    const statusJson = text.match(/\.Status\s*\(\s*(\d{3})\s*\)\s*\.JSON\s*\(/);
    if (statusJson) {
      return { badge: `RES ${statusJson[1]}`, label: `Fiber JSON (${statusJson[1]})` };
    }
    if (/\bhttp\.Error\s*\(/.test(text)) {
      return { badge: "HTTP ERR", label: cleanText(text, 44) };
    }
    return null;
  }

  // Java Spring ResponseEntity
  if (/\bResponseEntity\.notFound\s*\(/.test(text)) {
    return { badge: "RES 404", label: "ResponseEntity 404 Not Found" };
  }
  if (/\bResponseEntity\.badRequest\s*\(/.test(text)) {
    return { badge: "RES 400", label: "ResponseEntity 400 Bad Request" };
  }
  if (/\bResponseEntity\.ok\s*\(/.test(text)) {
    return { badge: "RES 200", label: "ResponseEntity 200 OK" };
  }
  const reStatus = text.match(/\bResponseEntity\.status\s*\(\s*(?:HttpStatus\.([A-Z_]+)|(\d{3}))/);
  if (reStatus) {
    const code = reStatus[2] ?? reStatus[1];
    return { badge: `RES ${code}`, label: `ResponseEntity (${code})` };
  }
  return null;
}

function mapGoHttpStatus(name: string): string {
  switch (name) {
    case "OK":
      return "200";
    case "Created":
      return "201";
    case "NoContent":
      return "204";
    case "BadRequest":
      return "400";
    case "Unauthorized":
      return "401";
    case "Forbidden":
      return "403";
    case "NotFound":
      return "404";
    case "InternalServerError":
      return "500";
    default:
      return name;
  }
}

const IGNORED_CALL_OBJS = new Set([
  "fmt",
  "log",
  "strings",
  "strconv",
  "time",
  "math",
  "json",
  "http",
  "os",
  "errors",
  "context",
  "c",
  "w",
  "r",
  "db",
  "System",
  "Math",
  "Objects",
  "Optional",
  "Collections",
  "Arrays",
  "List",
  "Map",
  "Set",
  "String",
  "Integer",
  "Long",
  "ResponseEntity",
  "Logger",
  "logger",
]);

function extractGoJavaPrimaryCall(
  text: string
): { calleeName: string; objectName?: string; memberName?: string; isAsync: boolean } | null {
  const isAsync = /^go\s+/.test(text);
  // Check obj.Method(...) (including this.svc.method(...) or s.repo.Find(...))
  const threeM = text.match(
    /\b(?:this|[a-z])\s*\.\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\.\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/
  );
  if (threeM && !IGNORED_CALL_OBJS.has(threeM[1])) {
    return {
      calleeName: `${threeM[1]}.${threeM[2]}`,
      objectName: threeM[1],
      memberName: threeM[2],
      isAsync,
    };
  }

  const memberRe = /\b([a-zA-Z_][a-zA-Z0-9_]*)\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = memberRe.exec(text)) !== null) {
    const obj = m[1];
    const mem = m[2];
    if (
      IGNORED_CALL_OBJS.has(obj) ||
      ["orElse", "orElseThrow", "isPresent", "isEmpty", "stream", "map", "filter", "toList", "collect", "equals", "toString", "length", "size", "add", "put", "get"].includes(mem)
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

  // Direct call: findUser(id)
  const fnRe = /(?<![.\w])([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g;
  const skipDirect = new Set([
    "if",
    "for",
    "while",
    "switch",
    "catch",
    "return",
    "make",
    "new",
    "len",
    "cap",
    "append",
    "close",
    "delete",
    "panic",
    "recover",
    "println",
    "print",
    "super",
    "this",
  ]);
  while ((m = fnRe.exec(text)) !== null) {
    if (skipDirect.has(m[1])) continue;
    return { calleeName: m[1], isAsync };
  }

  return null;
}

function computeBraceComplexity(stmts: ParsedStatement[]): number {
  let cc = 1;
  const walk = (list: ParsedStatement[]) => {
    for (const s of list) {
      if (
        s.kind === "if" ||
        s.kind === "else-if" ||
        s.kind === "for" ||
        s.kind === "while" ||
        s.kind === "do-while" ||
        s.kind === "case" ||
        s.kind === "catch"
      ) {
        cc++;
      }
      if (s.header) {
        const ops = s.header.match(/&&|\|\|/g);
        if (ops) cc += ops.length;
      }
      if (s.body.length > 0) walk(s.body);
    }
  };
  walk(stmts);
  return cc;
}

class BraceCfgBuilder {
  private readonly fnId: string;
  private readonly lang: "go" | "java";
  private readonly nodes: CfgNode[] = [];
  private readonly edges: CfgEdge[] = [];
  private readonly calls: CallReference[] = [];
  private readonly httpCalls: HttpCallRef[] = [];
  private readonly sqlQueries: SqlQueryRef[] = [];
  private readonly switchesWithoutDefault: AnalyzedFunctionRaw["switchesWithoutDefault"] = [];
  private readonly unreachableNodes: AnalyzedFunctionRaw["unreachableNodes"] = [];

  private nodeCounter = 0;
  private edgeCounter = 0;
  private tryGroupCounter = 0;
  private readonly loopStack: LoopContext[] = [];
  private readonly switchStack: SwitchContext[] = [];
  private readonly tryStack: TryContext[] = [];
  private readonly endNodeId: string;

  constructor(fnId: string, lang: "go" | "java") {
    this.fnId = fnId;
    this.lang = lang;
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

  public build(
    stmts: ParsedStatement[],
    displayName: string,
    signature: string,
    startLine: number,
    endLine: number
  ) {
    const startNode = this.addNode(
      {
        kind: "start",
        badge: this.lang === "go" ? "GO START" : "START",
        semanticLabel: displayName,
        codeLabel: signature,
        fullCode: signature,
        line: startLine,
        endLine: startLine,
      },
      `${this.fnId}::start`
    );

    const finalExits = this.processBlock(stmts, [
      { nodeId: startNode.id, kind: "normal" },
    ]);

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
      unprotectedAwaitNodes: [] as AnalyzedFunctionRaw["unprotectedAwaitNodes"],
      switchesWithoutDefault: this.switchesWithoutDefault,
      unreachableNodes: this.unreachableNodes,
    };
  }

  private processBlock(
    stmts: ParsedStatement[],
    incoming: ExitPoint[]
  ): ExitPoint[] {
    let currentExits = incoming;
    let i = 0;

    while (i < stmts.length) {
      const s = stmts[i];

      if (currentExits.length === 0) {
        const snippet = cleanText(s.text, 56);
        const dead = this.addNode({
          kind: "process",
          badge: "UNREACHABLE",
          semanticLabel: `Unreachable: ${snippet}`,
          codeLabel: snippet,
          fullCode: s.text,
          line: s.line,
          endLine: s.endLine,
          isUnreachable: true,
          hasWarning: true,
          warningMessage: "Unreachable code after return/throw/panic/break/continue",
        });
        this.unreachableNodes.push({
          nodeId: dead.id,
          line: s.line,
          endLine: s.endLine,
          snippet,
        });
        i++;
        continue;
      }

      if (s.kind === "if") {
        const chain: ParsedStatement[] = [s];
        let j = i + 1;
        while (
          j < stmts.length &&
          (stmts[j].kind === "else-if" || stmts[j].kind === "else")
        ) {
          chain.push(stmts[j]);
          const isElse = stmts[j].kind === "else";
          j++;
          if (isElse) break;
        }
        currentExits = this.processIfChain(chain, currentExits);
        i = j;
        continue;
      }

      if (s.kind === "try") {
        const catches: ParsedStatement[] = [];
        let fin: ParsedStatement | undefined;
        let j = i + 1;
        while (
          j < stmts.length &&
          (stmts[j].kind === "catch" || stmts[j].kind === "finally")
        ) {
          if (stmts[j].kind === "catch") catches.push(stmts[j]);
          else {
            fin = stmts[j];
            j++;
            break;
          }
          j++;
        }
        currentExits = this.processTry(s, catches, fin, currentExits);
        i = j;
        continue;
      }

      if (s.kind === "for" || s.kind === "while" || s.kind === "do-while") {
        currentExits = this.processLoop(s, currentExits);
        i++;
        continue;
      }

      if (s.kind === "switch") {
        currentExits = this.processSwitch(s, currentExits);
        i++;
        continue;
      }

      if (s.kind === "return") {
        currentExits = this.processReturn(s, currentExits);
        i++;
        continue;
      }

      if (s.kind === "throw") {
        const node = this.addNode({
          kind: "throw",
          badge: this.lang === "go" ? "PANIC" : "THROW",
          semanticLabel: cleanText(s.header || s.text, 48),
          codeLabel: cleanText(s.text, 56),
          fullCode: s.text,
          line: s.line,
          endLine: s.endLine,
        });
        this.connectExits(currentExits, node.id);
        const activeTry = this.tryStack[this.tryStack.length - 1];
        if (activeTry?.catchEntryId) {
          this.addEdge(node.id, activeTry.catchEntryId, "error", "Throw");
        } else {
          this.addEdge(node.id, this.endNodeId, "error", "Error Exit");
        }
        currentExits = [];
        i++;
        continue;
      }

      if (s.kind === "break") {
        const node = this.addNode({
          kind: "process",
          badge: "BREAK",
          semanticLabel: "Break",
          codeLabel: "break",
          fullCode: s.text,
          line: s.line,
          endLine: s.line,
        });
        this.connectExits(currentExits, node.id);
        const topSw = this.switchStack[this.switchStack.length - 1];
        const topLp = this.loopStack[this.loopStack.length - 1];
        if (topSw) topSw.breakExits.push({ nodeId: node.id, kind: "normal" });
        else if (topLp)
          topLp.breakExits.push({
            nodeId: node.id,
            kind: "loop-exit",
            label: "Break",
          });
        currentExits = [];
        i++;
        continue;
      }

      if (s.kind === "continue") {
        const node = this.addNode({
          kind: "process",
          badge: "CONTINUE",
          semanticLabel: "Continue loop",
          codeLabel: "continue",
          fullCode: s.text,
          line: s.line,
          endLine: s.line,
        });
        this.connectExits(currentExits, node.id);
        const topLp = this.loopStack[this.loopStack.length - 1];
        if (topLp) {
          this.addEdge(node.id, topLp.continueTarget, "loop-back", "Continue");
        }
        currentExits = [];
        i++;
        continue;
      }

      currentExits = this.processSimpleStatement(s, currentExits);
      i++;
    }

    return currentExits;
  }

  private processIfChain(
    chain: ParsedStatement[],
    incoming: ExitPoint[]
  ): ExitPoint[] {
    const allExits: ExitPoint[] = [];
    let falseExits = incoming;

    for (const part of chain) {
      if (part.kind === "else") {
        allExits.push(...this.processBlock(part.body, falseExits));
        return allExits;
      }
      const cond = cleanText(part.header, 50);
      const dec = this.addNode({
        kind: "decision",
        badge: part.kind === "else-if" ? "ELSE IF" : "IF",
        semanticLabel: `${cond}?`,
        codeLabel: `if (${cond})`,
        fullCode: part.text,
        line: part.line,
        endLine: part.line,
      });
      this.connectExits(falseExits, dec.id);
      allExits.push(
        ...this.processBlock(part.body, [
          { nodeId: dec.id, kind: "true", label: "True" },
        ])
      );
      falseExits = [{ nodeId: dec.id, kind: "false", label: "False" }];
    }

    allExits.push(...falseExits);
    return allExits;
  }

  private processLoop(s: ParsedStatement, incoming: ExitPoint[]): ExitPoint[] {
    const badge =
      s.kind === "while"
        ? "WHILE"
        : s.kind === "do-while"
          ? "DO..WHILE"
          : s.header.includes("range ")
            ? "FOR RANGE"
            : "FOR";
    const hdr = cleanText(s.header, 48);
    const loopNode = this.addNode({
      kind: "loop",
      badge,
      semanticLabel: hdr,
      codeLabel: `${s.kind} (${hdr})`,
      fullCode: s.text,
      line: s.line,
      endLine: s.line,
    });
    this.connectExits(incoming, loopNode.id);

    const ctx: LoopContext = { continueTarget: loopNode.id, breakExits: [] };
    this.loopStack.push(ctx);
    const bodyExits = this.processBlock(s.body, [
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

  private processSwitch(s: ParsedStatement, incoming: ExitPoint[]): ExitPoint[] {
    const expr = cleanText(s.header, 46);
    const swNode = this.addNode({
      kind: "decision",
      badge: s.text.startsWith("select") ? "SELECT" : "SWITCH",
      semanticLabel: `${s.text.startsWith("select") ? "select" : "switch"} (${expr})`,
      codeLabel: `${s.text.startsWith("select") ? "select" : "switch"} (${expr})`,
      fullCode: s.text,
      line: s.line,
      endLine: s.line,
    });
    this.connectExits(incoming, swNode.id);

    const swCtx: SwitchContext = { breakExits: [] };
    this.switchStack.push(swCtx);

    const exits: ExitPoint[] = [];
    let hasDefault = false;

    for (const c of s.body) {
      if (c.kind !== "case" && c.kind !== "default") continue;
      if (c.kind === "default") hasDefault = true;
      const lbl =
        c.kind === "default" ? "default" : `case ${cleanText(c.header, 24)}`;
      const caseOut = this.processBlock(c.body, [
        { nodeId: swNode.id, kind: "case", label: lbl },
      ]);
      exits.push(...caseOut);
    }

    this.switchStack.pop();

    const allExits = [...swCtx.breakExits, ...exits];
    if (!hasDefault) {
      this.switchesWithoutDefault.push({
        nodeId: swNode.id,
        line: s.line,
        endLine: s.line,
        expr,
      });
      allExits.push({ nodeId: swNode.id, kind: "false", label: "No Match" });
    }
    return allExits;
  }

  private processTry(
    tryStmt: ParsedStatement,
    catches: ParsedStatement[],
    fin: ParsedStatement | undefined,
    incoming: ExitPoint[]
  ): ExitPoint[] {
    this.tryGroupCounter++;
    const groupId = `${this.fnId}::try_${this.tryGroupCounter}`;
    const tryNode = this.addNode({
      kind: "try",
      badge: "TRY",
      semanticLabel: "Try block",
      codeLabel: "try {",
      fullCode: tryStmt.text,
      line: tryStmt.line,
      endLine: tryStmt.line,
      tryGroupId: groupId,
    });
    this.connectExits(incoming, tryNode.id);

    const catchId = catches.length > 0 ? this.nextNodeId("catch") : undefined;
    const tryCtx: TryContext = {
      groupId,
      catchEntryId: catchId,
      errorSources: [],
    };
    this.tryStack.push(tryCtx);
    const tryExits = this.processBlock(tryStmt.body, [
      { nodeId: tryNode.id, kind: "normal" },
    ]);
    this.tryStack.pop();

    const catchExits: ExitPoint[] = [];
    if (catches.length > 0 && catchId) {
      const lbl = catches.map((c) => c.header).join(" | ");
      const catchNode = this.addNode(
        {
          kind: "catch",
          badge: "CATCH",
          semanticLabel: `Catch (${cleanText(lbl, 36)})`,
          codeLabel: `catch (${cleanText(lbl, 40)})`,
          fullCode: catches[0].text,
          line: catches[0].line,
          endLine: catches[0].line,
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
      for (const c of catches) {
        catchExits.push(
          ...this.processBlock(c.body, [
            { nodeId: catchNode.id, kind: "normal" },
          ])
        );
      }
    }

    const combined = [...tryExits, ...catchExits];
    if (fin) {
      const finNode = this.addNode({
        kind: "finally",
        badge: "FINALLY",
        semanticLabel: "Finally (always)",
        codeLabel: "finally {",
        fullCode: "finally",
        line: fin.line,
        endLine: fin.line,
        tryGroupId: groupId,
      });
      for (const ex of combined) {
        this.addEdge(ex.nodeId, finNode.id, "finally", ex.label);
      }
      return this.processBlock(fin.body, [
        { nodeId: finNode.id, kind: "normal" },
      ]);
    }

    return combined;
  }

  private processReturn(s: ParsedStatement, incoming: ExitPoint[]): ExitPoint[] {
    const expr = s.header;
    const resInfo = detectGoJavaHttpResponse(expr, this.lang);
    const httpCall = detectGoJavaHttpCall(expr, s.line, this.lang);
    const sqlQuery = detectGoJavaSqlQuery(expr, s.line, this.lang);
    const primaryCall = extractGoJavaPrimaryCall(expr);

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
      badge = "RETURN CALL";
      semanticLabel = `Return ${primaryCall.calleeName}(…)`;
    }

    const node = this.addNode({
      kind,
      badge,
      semanticLabel,
      codeLabel: cleanText(s.text, 56),
      fullCode: s.text,
      line: s.line,
      endLine: s.endLine,
      httpMethod: httpCall?.method,
      httpPath: httpCall?.normalizedPath,
      sqlOp: sqlQuery?.op,
      sqlTable: sqlQuery?.table,
    });

    if (httpCall) this.httpCalls.push({ ...httpCall, nodeId: node.id });
    if (sqlQuery) this.sqlQueries.push({ ...sqlQuery, nodeId: node.id });
    if (primaryCall) this.calls.push({ ...primaryCall, nodeId: node.id, line: s.line });

    this.connectExits(incoming, node.id);
    this.addEdge(node.id, this.endNodeId, "normal");
    return [];
  }

  private processSimpleStatement(
    s: ParsedStatement,
    incoming: ExitPoint[]
  ): ExitPoint[] {
    const raw = cleanText(s.text, 58);
    const resInfo = detectGoJavaHttpResponse(s.text, this.lang);
    const httpCall = detectGoJavaHttpCall(s.text, s.line, this.lang);
    const sqlQuery = detectGoJavaSqlQuery(s.text, s.line, this.lang);
    const primaryCall = extractGoJavaPrimaryCall(s.text);

    let kind: CfgNodeKind = "process";
    let badge = "STEP";
    let semanticLabel = raw;
    let isSimpleStatement = false;
    let isAsync = s.kind === "go";

    if (s.kind === "defer") {
      kind = "finally";
      badge = "DEFER";
      semanticLabel = `Defer ${cleanText(s.header, 46)}`;
    } else if (s.kind === "go") {
      kind = "async";
      badge = "GOROUTINE";
      semanticLabel = `Spawn ${cleanText(s.header, 46)}`;
    } else if (sqlQuery) {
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
      badge = "CALL";
      semanticLabel = `${primaryCall.calleeName}(…)`;
    } else {
      badge = /:=|=/.test(raw) ? "VAR" : "STEP";
      isSimpleStatement = true;
    }

    const node = this.addNode({
      kind,
      badge,
      semanticLabel,
      codeLabel: raw,
      fullCode: s.text,
      line: s.line,
      endLine: s.endLine,
      isAsync,
      isSimpleStatement,
      httpMethod: httpCall?.method,
      httpPath: httpCall?.normalizedPath,
      sqlOp: sqlQuery?.op,
      sqlTable: sqlQuery?.table,
    });

    if (httpCall) this.httpCalls.push({ ...httpCall, nodeId: node.id });
    if (sqlQuery) this.sqlQueries.push({ ...sqlQuery, nodeId: node.id });
    if (primaryCall) this.calls.push({ ...primaryCall, nodeId: node.id, line: s.line });

    const activeTry = this.tryStack[this.tryStack.length - 1];
    if (activeTry && (kind === "http" || kind === "sql" || kind === "call")) {
      activeTry.errorSources.push(node.id);
    }

    this.connectExits(incoming, node.id);
    return [{ nodeId: node.id, kind: "normal" }];
  }
}

/**
 * Extracts functions, imports, struct fields, and Gin/Echo/Fiber/Chi/net-http routes from a `.go` file.
 */
export function extractGoFile(file: ScannedFile): AnalyzedGoJavaFile {
  const cleaned = stripCCommentsPreserveLines(file.content);
  const pkgM = cleaned.match(/^\s*package\s+([A-Za-z_][A-Za-z0-9_]*)/m);
  const packageName = pkgM ? pkgM[1] : path.basename(path.dirname(file.relPath));

  const imports: GoJavaImport[] = [];
  // Block imports: import ( ... )
  const blockImpRe = /\bimport\s*\(([\s\S]*?)\)/g;
  let im: RegExpExecArray | null;
  while ((im = blockImpRe.exec(cleaned)) !== null) {
    const baseLine = lineNumberAt(cleaned, im.index);
    const lines = im[1].split("\n");
    lines.forEach((ln, idx) => {
      const m = ln.match(/^\s*(?:([A-Za-z_][A-Za-z0-9_]*|\.)\s+)?["']([^"']+)["']/);
      if (m) {
        const importPath = m[2];
        const localName =
          m[1] && m[1] !== "." ? m[1] : importPath.split("/").pop() ?? importPath;
        imports.push({ lang: "go", localName, importPath, line: baseLine + idx });
      }
    });
  }
  // Single-line import: import alias "pkg/path"
  const singleImpRe = /^\s*import\s+(?:([A-Za-z_][A-Za-z0-9_]*)\s+)?["']([^"']+)["']/gm;
  while ((im = singleImpRe.exec(cleaned)) !== null) {
    const importPath = im[2];
    const localName = im[1] ?? importPath.split("/").pop() ?? importPath;
    imports.push({
      lang: "go",
      localName,
      importPath,
      line: lineNumberAt(cleaned, im.index),
    });
  }

  // Struct definitions & field bindings (for `h.service.GetUser` receiver DI!)
  const classNames: string[] = [];
  const fieldBindings: GoJavaFieldBinding[] = [];
  const entityTableMap = new Map<string, string>();
  const structRe = /\btype\s+([A-Za-z_][A-Za-z0-9_]*)\s+struct\s*\{/g;
  let sm: RegExpExecArray | null;
  while ((sm = structRe.exec(cleaned)) !== null) {
    const sName = sm[1];
    classNames.push(sName);
    const openB = cleaned.indexOf("{", sm.index);
    const closeB = findMatchingClose(cleaned, openB, "{", "}");
    const body = cleaned.slice(openB + 1, closeB);
    for (const ln of body.split("\n")) {
      const fm = ln.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s+\*?([A-Za-z_][A-Za-z0-9_.]*)/);
      if (fm) {
        fieldBindings.push({ fieldName: fm[1], typeName: fm[2] });
      }
    }
  }

  // Functions & Receiver Methods: func (s *UserService) GetUser(id int) (User, error) { ... }
  const functions: AnalyzedFunctionRaw[] = [];
  const routes: GoJavaRoute[] = [];
  const usedIds = new Set<string>();
  const makeUniqueId = (base: string) => {
    let cand = base;
    let i = 2;
    while (usedIds.has(cand)) cand = `${base}#${i++}`;
    usedIds.add(cand);
    return cand;
  };

  const funcRe =
    /\bfunc\s+(?:\(\s*([A-Za-z_][A-Za-z0-9_]*)\s+\*?([A-Za-z_][A-Za-z0-9_]*)\s*\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*([^{\n]*)\{/g;
  let fm: RegExpExecArray | null;
  while ((fm = funcRe.exec(cleaned)) !== null) {
    const recvType = fm[2];
    const fnName = fm[3];
    const rawParams = fm[4].trim();
    const returnType = fm[5].trim() || undefined;
    const openBrace = fm.index + fm[0].length - 1;
    const closeBrace = findMatchingClose(cleaned, openBrace, "{", "}");
    const startLine = lineNumberAt(cleaned, fm.index);
    const endLine = lineNumberAt(cleaned, closeBrace);

    const qualifiedName = recvType ? `${recvType}.${fnName}` : fnName;
    const fnId = makeUniqueId(`fn::${file.relPath}::${qualifiedName}`);
    const params = rawParams
      ? rawParams
          .split(",")
          .map((p) => p.trim().split(/\s+/)[0])
          .filter(Boolean)
      : [];
    const signature = `func ${recvType ? `(*${recvType}) ` : ""}${fnName}(${rawParams})${
      returnType ? ` ${returnType}` : ""
    }`;

    const bodyStmts = parseBraceBody(cleaned, openBrace + 1, closeBrace, "go");
    const builder = new BraceCfgBuilder(fnId, "go");
    const built = builder.build(bodyStmts, fnName, signature, startLine, endLine);

    const isStub =
      bodyStmts.length === 0 ||
      /\bpanic\s*\(\s*["']not implemented["']\s*\)/i.test(
        cleaned.slice(openBrace, closeBrace)
      );

    functions.push({
      flow: {
        id: fnId,
        name: fnName,
        qualifiedName,
        kind: recvType ? "method" : "function",
        isAsync: false,
        isExported: /^[A-Z]/.test(fnName),
        layer: file.layer,
        filePath: file.absPath,
        relativePath: file.relPath,
        startLine,
        endLine,
        params,
        returnType,
        signature,
        cyclomaticComplexity: computeBraceComplexity(bodyStmts),
        nodes: built.nodes,
        edges: built.edges,
        calleeIds: [],
        callerIds: [],
        httpCalls: built.httpCalls,
        sqlQueries: built.sqlQueries,
        isStub: isStub || undefined,
        stubReason: isStub ? "Empty Go function or panic('not implemented')" : undefined,
      },
      calls: built.calls,
      unprotectedAwaitNodes: [],
      switchesWithoutDefault: built.switchesWithoutDefault,
      unreachableNodes: built.unreachableNodes,
    });

    // Scan function body for Go router groups & routes (Gin, Echo, Fiber, Chi, net/http)
    const bodyText = cleaned.slice(openBrace + 1, closeBrace);
    const groupPrefixes = new Map<string, string>();
    const groupRe =
      /\b([A-Za-z_][A-Za-z0-9_]*)\s*:?=\s*([A-Za-z_][A-Za-z0-9_]*)\.Group\s*\(\s*["']([^"']+)["']/g;
    let gm: RegExpExecArray | null;
    while ((gm = groupRe.exec(bodyText)) !== null) {
      const parentPref = groupPrefixes.get(gm[2]) ?? "";
      groupPrefixes.set(gm[1], joinPaths(parentPref, normalizeGoJavaRoutePath(gm[3])));
    }

    // Gin/Echo/Fiber/Chi: r.GET("/users/:id", h.GetUser) | app.Get("/users/:id", getUser)
    const routeRe =
      /\b([A-Za-z_][A-Za-z0-9_]*)\.(GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete)\s*\(\s*["']([^"']+)["']\s*,\s*([A-Za-z_][A-Za-z0-9_.]*)/g;
    let rm: RegExpExecArray | null;
    while ((rm = routeRe.exec(bodyText)) !== null) {
      const rVar = rm[1];
      if (rVar === "http" || rVar === "client") continue;
      const method = rm[2].toUpperCase();
      const prefix = groupPrefixes.get(rVar) ?? "";
      const fullPath = joinPaths(prefix, normalizeGoJavaRoutePath(rm[3]));
      const line = lineNumberAt(cleaned, openBrace + 1 + rm.index);
      routes.push({
        method,
        fullPath,
        handlerRefName: rm[4],
        line,
      });
    }

    // net/http: http.HandleFunc("/users", handleUsers) or mux.HandleFunc("GET /users/{id}", ...)
    const stdRe =
      /\b[A-Za-z_][A-Za-z0-9_]*\.HandleFunc\s*\(\s*["'](?:(GET|POST|PUT|PATCH|DELETE)\s+)?([^"']+)["']\s*,\s*([A-Za-z_][A-Za-z0-9_.]*)/g;
    while ((rm = stdRe.exec(bodyText)) !== null) {
      const method = (rm[1] ?? "GET").toUpperCase();
      const fullPath = normalizeGoJavaRoutePath(rm[2]);
      const line = lineNumberAt(cleaned, openBrace + 1 + rm.index);
      routes.push({
        method,
        fullPath,
        handlerRefName: rm[3],
        line,
      });
    }
  }

  return {
    lang: "go",
    packageName,
    classNames,
    entityTableMap,
    functions,
    imports,
    fieldBindings,
    routes,
  };
}

/**
 * Extracts classes, Spring Boot annotations/routes, DI fields, JPA entities, and method CFGs from a `.java` file.
 */
export function extractJavaFile(file: ScannedFile): AnalyzedGoJavaFile {
  const cleaned = stripCCommentsPreserveLines(file.content);
  const pkgM = cleaned.match(/^\s*package\s+([A-Za-z0-9_.]+)\s*;/m);
  const packageName = pkgM ? pkgM[1] : "";

  const imports: GoJavaImport[] = [];
  const impRe = /^\s*import\s+(?:static\s+)?([A-Za-z0-9_.*]+)\s*;/gm;
  let im: RegExpExecArray | null;
  while ((im = impRe.exec(cleaned)) !== null) {
    const importPath = im[1];
    const localName = importPath.split(".").pop() ?? importPath;
    if (localName !== "*") {
      imports.push({
        lang: "java",
        localName,
        importPath,
        line: lineNumberAt(cleaned, im.index),
      });
    }
  }

  const classNames: string[] = [];
  const entityTableMap = new Map<string, string>();
  const fieldBindings: GoJavaFieldBinding[] = [];
  const functions: AnalyzedFunctionRaw[] = [];
  const routes: GoJavaRoute[] = [];
  const usedIds = new Set<string>();

  const makeUniqueId = (base: string) => {
    let cand = base;
    let i = 2;
    while (usedIds.has(cand)) cand = `${base}#${i++}`;
    usedIds.add(cand);
    return cand;
  };

  // Match class / interface / record declarations with preceding annotations
  const classRe =
    /((?:@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s*)*)(?:public\s+|protected\s+|private\s+)?(?:abstract\s+|final\s+)?(?:class|interface|record)\s+([A-Za-z_][A-Za-z0-9_]*)[^{]*\{/g;
  let cm: RegExpExecArray | null;
  while ((cm = classRe.exec(cleaned)) !== null) {
    const classAnnos = cm[1] ?? "";
    const clsName = cm[2];
    classNames.push(clsName);

    const openBrace = cm.index + cm[0].length - 1;
    const closeBrace = findMatchingClose(cleaned, openBrace, "{", "}");
    const classBody = cleaned.slice(openBrace + 1, closeBrace);

    // Check @Entity / @Table(name = "...")
    if (/@Entity\b/.test(classAnnos)) {
      const tblM = classAnnos.match(/@Table\s*\([\s\S]*?name\s*=\s*"([^"]+)"/);
      entityTableMap.set(
        clsName.toLowerCase(),
        (tblM ? tblM[1] : clsName).toLowerCase()
      );
    }

    // Check class-level @RequestMapping("/api/users")
    const reqMapM = classAnnos.match(
      /@RequestMapping\s*\(\s*(?:(?:value|path)\s*=\s*)?"([^"]+)"/
    );
    const classPrefix = reqMapM ? normalizeGoJavaRoutePath(reqMapM[1]) : "";

    // Extract injected fields: `private final UserService userService;`
    const fieldRe =
      /(?:private|protected|public)\s+(?:final\s+)?([A-Z][A-Za-z0-9_<>]*)\s+([a-zA-Z_][A-Za-z0-9_]*)\s*(?:=|;)/g;
    let flm: RegExpExecArray | null;
    while ((flm = fieldRe.exec(classBody)) !== null) {
      fieldBindings.push({
        typeName: flm[1].replace(/<.*>/, ""),
        fieldName: flm[2],
      });
    }

    // Scan methods inside class body (skip nested blocks properly)
    let cursor = 0;
    while (cursor < classBody.length) {
      // Find next method header with optional annotations
      const slice = classBody.slice(cursor);
      const methM = slice.match(
        /((?:@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s*)*)(?:public|protected|private)\s+(?:static\s+|final\s+|synchronized\s+)*([A-Za-z_][A-Za-z0-9_<>,\s\[\]?]*?)\s+([a-zA-Z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*(?:throws\s+[^{]+)?\{/
      );
      if (!methM || methM.index === undefined) break;

      const methAnnos = methM[1] ?? "";
      const retType = methM[2].trim();
      const methName = methM[3];
      const rawParams = methM[4].trim();

      const absHeaderStart = openBrace + 1 + cursor + methM.index;
      const absOpenBrace = openBrace + 1 + cursor + methM.index + methM[0].length - 1;
      const absCloseBrace = findMatchingClose(cleaned, absOpenBrace, "{", "}");

      // Skip constructors (where return type is empty or method name === class name)
      if (methName === clsName || !retType) {
        cursor = absCloseBrace - (openBrace + 1) + 1;
        continue;
      }

      const startLine = lineNumberAt(cleaned, absHeaderStart);
      const endLine = lineNumberAt(cleaned, absCloseBrace);
      const qualifiedName = `${clsName}.${methName}`;
      const fnId = makeUniqueId(`fn::${file.relPath}::${qualifiedName}`);

      const params = rawParams
        ? rawParams
            .split(",")
            .map((p) =>
              p
                .replace(/@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s*/g, "")
                .trim()
                .split(/\s+/)
                .pop() ?? ""
            )
            .filter(Boolean)
        : [];
      const signature = `${retType} ${methName}(${params.join(", ")})`;

      const bodyStmts = parseBraceBody(
        cleaned,
        absOpenBrace + 1,
        absCloseBrace,
        "java"
      );
      const builder = new BraceCfgBuilder(fnId, "java");
      const built = builder.build(
        bodyStmts,
        methName,
        signature,
        startLine,
        endLine
      );

      // Extract Spring HTTP mapping annotation
      let routeMethod: string | undefined;
      let routeLocal = "";
      const springMapM = methAnnos.match(
        /@(Get|Post|Put|Patch|Delete)Mapping\s*(?:\(\s*(?:(?:value|path)\s*=\s*)?(?:"([^"]*)")?\s*\))?/
      );
      if (springMapM) {
        routeMethod = springMapM[1].toUpperCase();
        routeLocal = springMapM[2] ? normalizeGoJavaRoutePath(springMapM[2]) : "/";
      } else {
        const genReqM = methAnnos.match(
          /@RequestMapping\s*\(([^)]*)\)/
        );
        if (genReqM) {
          const inner = genReqM[1];
          const pathM = inner.match(/(?:(?:value|path)\s*=\s*)?"([^"]+)"/);
          const mM = inner.match(/RequestMethod\.(GET|POST|PUT|PATCH|DELETE)/);
          routeMethod = mM ? mM[1] : "GET";
          routeLocal = pathM ? normalizeGoJavaRoutePath(pathM[1]) : "/";
        }
      }

      const isStub =
        bodyStmts.length === 0 ||
        /\bUnsupportedOperationException\b/.test(
          cleaned.slice(absOpenBrace, absCloseBrace)
        );

      functions.push({
        flow: {
          id: fnId,
          name: methName,
          qualifiedName,
          kind: routeMethod ? "route-handler" : "method",
          isAsync: false,
          isExported: true,
          layer: file.layer,
          filePath: file.absPath,
          relativePath: file.relPath,
          startLine,
          endLine,
          params,
          returnType: retType,
          signature,
          cyclomaticComplexity: computeBraceComplexity(bodyStmts),
          nodes: built.nodes,
          edges: built.edges,
          calleeIds: [],
          callerIds: [],
          httpCalls: built.httpCalls,
          sqlQueries: built.sqlQueries,
          isStub: isStub || undefined,
          stubReason: isStub ? "Empty Java method or UnsupportedOperationException" : undefined,
        },
        calls: built.calls,
        unprotectedAwaitNodes: [],
        switchesWithoutDefault: built.switchesWithoutDefault,
        unreachableNodes: built.unreachableNodes,
      });

      if (routeMethod) {
        const fullPath = joinPaths(classPrefix, routeLocal);
        routes.push({
          method: routeMethod,
          fullPath,
          handlerFunctionId: fnId,
          line: startLine,
        });
      }

      cursor = absCloseBrace - (openBrace + 1) + 1;
    }
  }

  return {
    lang: "java",
    packageName,
    classNames,
    entityTableMap,
    functions,
    imports,
    fieldBindings,
    routes,
  };
}
