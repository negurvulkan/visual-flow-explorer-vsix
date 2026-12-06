import * as path from "node:path";
import * as ts from "typescript";
import type { FlowProject, FunctionFlow } from "../shared/flowTypes";
import {
  extractFunctionsFromFile,
  type AnalyzedFunctionRaw,
} from "./cfgBuilder";
import { buildFlowDiagnostics } from "./diagnostics";
import { scanCodeFiles } from "./fileScanner";
import {
  extractGoFile,
  extractJavaFile,
  type AnalyzedGoJavaFile,
} from "./goJavaCfgBuilder";
import { traceProjectFlows } from "./projectTracer";
import {
  extractPythonFile,
  type AnalyzedPythonFile,
} from "./pythonCfgBuilder";

export async function analyzeFlowProject(
  rootPath: string
): Promise<FlowProject> {
  const resolvedRoot = path.resolve(rootPath);
  const projectName = path.basename(resolvedRoot);
  const files = scanCodeFiles(resolvedRoot);

  const sourceFiles = new Map<string, ts.SourceFile>();
  const pythonFiles = new Map<string, AnalyzedPythonFile>();
  const goJavaFiles = new Map<string, AnalyzedGoJavaFile>();
  const analyzedRaw: AnalyzedFunctionRaw[] = [];

  for (const file of files) {
    try {
      if (file.ext === ".py") {
        const py = extractPythonFile(file);
        pythonFiles.set(file.absPath, py);
        for (const fn of py.functions) {
          analyzedRaw.push(fn);
        }
      } else if (file.ext === ".go" || file.ext === ".java") {
        const gj = file.ext === ".go" ? extractGoFile(file) : extractJavaFile(file);
        goJavaFiles.set(file.absPath, gj);
        for (const fn of gj.functions) {
          analyzedRaw.push(fn);
        }
      } else {
        const { sourceFile, functions } = extractFunctionsFromFile(file);
        sourceFiles.set(file.absPath, sourceFile);
        for (const fn of functions) {
          analyzedRaw.push(fn);
        }
      }
    } catch {
      // Skip syntactically broken files gracefully
    }
  }

  const trace = traceProjectFlows(
    files,
    sourceFiles,
    analyzedRaw,
    pythonFiles,
    goJavaFiles
  );
  const diagnostics = buildFlowDiagnostics(
    analyzedRaw,
    trace.unmatchedHttpCalls
  );

  const functions: Record<string, FunctionFlow> = {};
  const functionOrder: string[] = [];
  let sumComplexity = 0;
  let maxComplexity = 0;

  for (const item of analyzedRaw) {
    functions[item.flow.id] = item.flow;
    functionOrder.push(item.flow.id);
    sumComplexity += item.flow.cyclomaticComplexity;
    if (item.flow.cyclomaticComplexity > maxComplexity) {
      maxComplexity = item.flow.cyclomaticComplexity;
    }
  }

  const totalFunctions = functionOrder.length;
  const httpRoutes = trace.entryPoints.filter(
    (e) => e.kind === "http-route"
  ).length;
  const uiHandlers = trace.entryPoints.filter(
    (e) => e.kind === "ui-handler" || e.kind === "react-effect"
  ).length;

  return {
    rootPath: resolvedRoot,
    projectName,
    analyzedAt: new Date().toISOString(),
    functions,
    functionOrder,
    entryPoints: trace.entryPoints,
    endToEndFlows: trace.endToEndFlows,
    diagnostics,
    stats: {
      totalFiles: files.length,
      totalFunctions,
      httpRoutes,
      uiHandlers,
      endToEndFlows: Object.keys(trace.endToEndFlows).length,
      diagnosticsCount: diagnostics.length,
      avgComplexity:
        totalFunctions > 0
          ? Math.round((sumComplexity / totalFunctions) * 10) / 10
          : 0,
      maxComplexity,
    },
  };
}
