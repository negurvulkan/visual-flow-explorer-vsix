import type { FlowDiagnostic } from "../shared/flowTypes";
import type { AnalyzedFunctionRaw } from "./cfgBuilder";
import type { UnmatchedHttpCall } from "./projectTracer";

const HIGH_COMPLEXITY_THRESHOLD = 8;

export function buildFlowDiagnostics(
  analyzedRaw: AnalyzedFunctionRaw[],
  unmatchedHttpCalls: UnmatchedHttpCall[]
): FlowDiagnostic[] {
  const diagnostics: FlowDiagnostic[] = [];
  let seq = 0;

  const nextId = (prefix: string) => {
    seq++;
    return `diag::${prefix}::${seq}`;
  };

  for (const item of analyzedRaw) {
    const fn = item.flow;
    const nodeMap = new Map(fn.nodes.map((n) => [n.id, n]));

    // 1. Unreachable / Dead Code
    for (const dead of item.unreachableNodes) {
      diagnostics.push({
        id: nextId("unreachable"),
        severity: "warning",
        category: "unreachable-code",
        title: `Unreachable code in ${fn.qualifiedName}`,
        message: `Statement "${dead.snippet}" can never execute after a terminating return/throw/break/continue.`,
        functionId: fn.id,
        nodeId: dead.nodeId,
        location: {
          filePath: fn.filePath,
          relativePath: fn.relativePath,
          line: dead.line,
          endLine: dead.endLine,
        },
      });
    }

    // 2. Unprotected await outside try/catch (only when function has >= 2 statements & not wrapped)
    const statementCount = fn.nodes.filter(
      (n) => n.kind !== "start" && n.kind !== "end"
    ).length;
    if (item.unprotectedAwaitNodes.length > 0 && statementCount >= 2) {
      // Only report once per function (pointing to first unprotected await) to stay crisp & actionable
      const first = item.unprotectedAwaitNodes[0];
      const node = nodeMap.get(first.nodeId);
      if (node) {
        node.hasWarning = true;
        node.warningMessage = "Await expression is not wrapped in try/catch";
      }
      diagnostics.push({
        id: nextId("await"),
        severity: "info",
        category: "unprotected-await",
        title: `Unprotected await in ${fn.qualifiedName}`,
        message: `${item.unprotectedAwaitNodes.length} await expression(s) execute outside a try/catch block (first: "${first.snippet}"). Ensure callers handle rejections.`,
        functionId: fn.id,
        nodeId: first.nodeId,
        location: {
          filePath: fn.filePath,
          relativePath: fn.relativePath,
          line: first.line,
          endLine: first.endLine,
        },
      });
    }

    // 3. High Cyclomatic Complexity
    if (fn.cyclomaticComplexity >= HIGH_COMPLEXITY_THRESHOLD) {
      diagnostics.push({
        id: nextId("complexity"),
        severity: "warning",
        category: "high-complexity",
        title: `High complexity (${fn.cyclomaticComplexity}) in ${fn.qualifiedName}`,
        message: `Cyclomatic complexity is ${fn.cyclomaticComplexity} (threshold ${HIGH_COMPLEXITY_THRESHOLD}). Consider splitting branches into helper functions.`,
        functionId: fn.id,
        location: {
          filePath: fn.filePath,
          relativePath: fn.relativePath,
          line: fn.startLine,
          endLine: fn.endLine,
        },
      });
    }

    // 4. Switch without default
    for (const sw of item.switchesWithoutDefault) {
      const node = nodeMap.get(sw.nodeId);
      if (node) {
        node.hasWarning = true;
        node.warningMessage = "Switch statement has no default branch";
      }
      diagnostics.push({
        id: nextId("switch"),
        severity: "info",
        category: "missing-switch-default",
        title: `Switch without default in ${fn.qualifiedName}`,
        message: `switch (${sw.expr}) has no default clause; unexpected values will fall through silently.`,
        functionId: fn.id,
        nodeId: sw.nodeId,
        location: {
          filePath: fn.filePath,
          relativePath: fn.relativePath,
          line: sw.line,
          endLine: sw.endLine,
        },
      });
    }

    // 5. Stub / Fake function
    if (fn.isStub) {
      diagnostics.push({
        id: nextId("stub"),
        severity: "warning",
        category: "stub-function",
        title: `Stub / fake implementation: ${fn.qualifiedName}`,
        message: fn.stubReason ?? "Function appears to be a stub or mock.",
        functionId: fn.id,
        location: {
          filePath: fn.filePath,
          relativePath: fn.relativePath,
          line: fn.startLine,
          endLine: fn.endLine,
        },
      });
    }
  }

  // 6. Unmatched HTTP calls
  for (const call of unmatchedHttpCalls) {
    diagnostics.push({
      id: nextId("http"),
      severity: "warning",
      category: "unmatched-http",
      title: `Unmatched ${call.method} ${call.normalizedPath}`,
      message: `Frontend/client request "${call.method} ${call.rawPath}" does not match any discovered backend Express route.`,
      functionId: call.functionId,
      nodeId: call.nodeId,
      location: {
        filePath: call.filePath,
        relativePath: call.relativePath,
        line: call.line,
        endLine: call.line,
      },
    });
  }

  const severityRank = { error: 0, warning: 1, info: 2 };
  diagnostics.sort(
    (a, b) =>
      severityRank[a.severity] - severityRank[b.severity] ||
      a.location.relativePath.localeCompare(b.location.relativePath) ||
      a.location.line - b.location.line
  );

  return diagnostics;
}
