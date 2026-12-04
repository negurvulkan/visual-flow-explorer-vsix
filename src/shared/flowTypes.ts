export type LayerKind =
  | "frontend"
  | "proxy"
  | "backend"
  | "database"
  | "shared";

export type ViewMode = "flowchart" | "swimlane" | "sequence";
export type DetailLevel = "compact" | "smart" | "detailed";
export type LabelMode = "semantic" | "code";
export type LayoutDirection = "TD" | "LR";

export type CfgNodeKind =
  | "start"
  | "end"
  | "process"
  | "decision"
  | "loop"
  | "call"
  | "async"
  | "http"
  | "sql"
  | "try"
  | "catch"
  | "finally"
  | "return"
  | "throw"
  | "jsx-render";

export type CfgEdgeKind =
  | "normal"
  | "true"
  | "false"
  | "case"
  | "loop-body"
  | "loop-back"
  | "loop-exit"
  | "error"
  | "finally";

export interface CodeLocation {
  filePath: string;
  relativePath: string;
  line: number; // 1-based
  endLine: number; // 1-based
  column?: number;
}

export interface CfgNode {
  id: string;
  kind: CfgNodeKind;
  badge: string; // e.g. "IF", "LOOP", "AWAIT", "HTTP GET", "SQL SELECT", "RES 400", "CALL", "RETURN", "THROW"
  semanticLabel: string; // concise human-readable label
  codeLabel: string; // compact raw code expression
  fullCode: string; // complete code snippet for inspector / tooltip
  line: number; // 1-based start line
  endLine: number; // 1-based end line
  isAsync?: boolean;
  isUnreachable?: boolean;
  isSimpleStatement?: boolean; // eligible for Smart grouping / Compact hiding
  targetFunctionId?: string; // resolved project function ID for drill-down / inline expand
  targetFunctionName?: string;
  httpMethod?: string;
  httpPath?: string;
  sqlOp?: string;
  sqlTable?: string;
  tryGroupId?: string;
  hasWarning?: boolean;
  warningMessage?: string;
}

export interface CfgEdge {
  id: string;
  source: string;
  target: string;
  kind: CfgEdgeKind;
  label?: string;
}

export interface HttpCallRef {
  method: string;
  rawPath: string;
  normalizedPath: string;
  line: number;
  snippet: string;
  nodeId?: string;
}

export interface SqlQueryRef {
  op: string;
  table: string;
  line: number;
  snippet: string;
  nodeId?: string;
}

export interface RouteInfo {
  method: string;
  mountPath: string;
  routePath: string;
  fullPath: string;
  routerFilePath: string;
  routerLine: number;
  middlewares: string[];
}

export interface FunctionFlow {
  id: string;
  name: string;
  qualifiedName: string;
  kind:
    | "function"
    | "method"
    | "arrow"
    | "component"
    | "handler"
    | "route-handler";
  isAsync: boolean;
  isExported: boolean;
  layer: LayerKind;
  filePath: string;
  relativePath: string;
  startLine: number;
  endLine: number;
  params: string[];
  returnType?: string;
  signature: string;
  cyclomaticComplexity: number;
  parentFunctionId?: string;
  nodes: CfgNode[];
  edges: CfgEdge[];
  calleeIds: string[];
  callerIds: string[];
  httpCalls: HttpCallRef[];
  sqlQueries: SqlQueryRef[];
  isStub?: boolean;
  stubReason?: string;
  routeInfo?: RouteInfo;
}

export type EntryPointKind =
  | "http-route"
  | "ui-handler"
  | "react-effect"
  | "api-client"
  | "exported-fn"
  | "function";

export interface EntryPoint {
  id: string;
  kind: EntryPointKind;
  label: string;
  sublabel: string;
  layer: LayerKind;
  functionId?: string;
  endToEndFlowId?: string;
  filePath: string;
  relativePath: string;
  line: number;
  httpMethod?: string;
  httpPath?: string;
  complexity?: number;
  isStub?: boolean;
}

export interface SwimlaneStep {
  id: string;
  layer: LayerKind;
  laneTitle: string;
  moduleLabel: string;
  title: string;
  badge: string;
  codeLabel: string;
  fullCode: string;
  nodeKind: CfgNodeKind;
  functionId?: string;
  filePath?: string;
  relativePath?: string;
  line?: number;
  endLine?: number;
  httpMethod?: string;
  httpPath?: string;
  sqlOp?: string;
  sqlTable?: string;
  isAsync?: boolean;
  isStub?: boolean;
  branchSummary?: string;
  complexity?: number;
}

export interface SwimlaneEdge {
  id: string;
  source: string;
  target: string;
  label?: string;
  kind: "call" | "http" | "proxy" | "route" | "sql" | "return" | "error";
}

export interface SequenceParticipant {
  id: string;
  label: string;
  sublabel: string;
  layer: LayerKind;
  filePath?: string;
}

export interface SequenceMessage {
  id: string;
  order: number;
  from: string; // participant id
  to: string; // participant id
  label: string;
  badge?: string;
  kind: "sync" | "async" | "http" | "proxy" | "sql" | "return" | "error";
  functionId?: string; // target function to drill into
  filePath?: string;
  line?: number;
  detail?: string;
}

export interface EndToEndFlow {
  id: string;
  title: string;
  subtitle: string;
  entryPointId: string;
  entryKind: EntryPointKind;
  startFunctionId?: string;
  layers: LayerKind[];
  steps: SwimlaneStep[];
  edges: SwimlaneEdge[];
  sequence: {
    participants: SequenceParticipant[];
    messages: SequenceMessage[];
  };
}

export type FlowDiagnosticCategory =
  | "unreachable-code"
  | "unprotected-await"
  | "high-complexity"
  | "missing-switch-default"
  | "stub-function"
  | "unmatched-http";

export interface FlowDiagnostic {
  id: string;
  severity: "error" | "warning" | "info";
  category: FlowDiagnosticCategory;
  title: string;
  message: string;
  functionId?: string;
  nodeId?: string;
  location: CodeLocation;
}

export interface FlowStats {
  totalFiles: number;
  totalFunctions: number;
  httpRoutes: number;
  uiHandlers: number;
  endToEndFlows: number;
  diagnosticsCount: number;
  avgComplexity: number;
  maxComplexity: number;
}

export interface FlowProject {
  rootPath: string;
  projectName: string;
  analyzedAt: string;
  functions: Record<string, FunctionFlow>;
  functionOrder: string[];
  entryPoints: EntryPoint[];
  endToEndFlows: Record<string, EndToEndFlow>;
  diagnostics: FlowDiagnostic[];
  stats: FlowStats;
}

export type ExtensionToWebviewMessage =
  | { type: "projectData"; project: FlowProject; incremental: boolean }
  | {
      type: "cursorChanged";
      filePath: string | null;
      line: number | null;
    }
  | {
      type: "selectFunction";
      functionId: string;
      viewMode?: ViewMode;
      focusNodeId?: string;
    }
  | {
      type: "selectEndToEnd";
      flowId: string;
      viewMode?: "swimlane" | "sequence";
    }
  | { type: "setAutoFollow"; enabled: boolean }
  | { type: "error"; message: string };

export type WebviewToExtensionMessage =
  | { type: "ready" }
  | {
      type: "openLocation";
      filePath: string;
      line: number;
      endLine?: number;
      highlight?: boolean;
    }
  | { type: "requestRefresh" }
  | {
      type: "exportFile";
      format: "png" | "svg" | "mermaid";
      content: string;
      suggestedName: string;
    };
