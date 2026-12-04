import * as vscode from "vscode";
import type { FlowProject } from "../shared/flowTypes";

export class FlowCodeLensProvider implements vscode.CodeLensProvider {
  private readonly emitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses = this.emitter.event;

  private project: FlowProject | null = null;

  public update(project: FlowProject | null): void {
    this.project = project;
    this.emitter.fire();
  }

  public provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const enabled = vscode.workspace
      .getConfiguration("flowExplorer")
      .get<boolean>("enableCodeLens", true);
    if (!enabled || !this.project) {
      return [];
    }

    const filePath = document.uri.fsPath;
    const lenses: vscode.CodeLens[] = [];

    for (const fnId of this.project.functionOrder) {
      const fn = this.project.functions[fnId];
      if (!fn || fn.filePath !== filePath) continue;
      // Avoid cluttering module-level fallback wrapper
      if (fn.id.endsWith("::module")) continue;

      const line = Math.max(0, Math.min(fn.startLine - 1, document.lineCount - 1));
      const range = new vscode.Range(line, 0, line, 0);

      lenses.push(
        new vscode.CodeLens(range, {
          title: `$(git-branch) Show Flow (CC ${fn.cyclomaticComplexity})`,
          tooltip: `Open Function Flowchart for ${fn.qualifiedName}`,
          command: "flowExplorer.openFunctionById",
          arguments: [fn.id],
        })
      );

      // Find an End-to-End flow starting at this function with >= 2 steps
      const matchingE2E = Object.values(this.project.endToEndFlows).find(
        (flow) => flow.startFunctionId === fn.id && flow.steps.length >= 2
      );
      if (matchingE2E) {
        lenses.push(
          new vscode.CodeLens(range, {
            title: `$(arrow-swap) Trace E2E (${matchingE2E.steps.length} steps)`,
            tooltip: `Open End-to-End Swimlane Flow for ${matchingE2E.title}`,
            command: "flowExplorer.openEndToEndById",
            arguments: [matchingE2E.id, "swimlane"],
          })
        );
      }
    }

    // Also add Trace E2E on Express router lines
    for (const ep of this.project.entryPoints) {
      if (ep.kind !== "http-route" || ep.filePath !== filePath || !ep.endToEndFlowId) {
        continue;
      }
      const line = Math.max(0, Math.min(ep.line - 1, document.lineCount - 1));
      const range = new vscode.Range(line, 0, line, 0);
      lenses.push(
        new vscode.CodeLens(range, {
          title: `$(arrow-swap) Trace ${ep.label}`,
          tooltip: `Open End-to-End Swimlane & Sequence Diagram for ${ep.label}`,
          command: "flowExplorer.openEndToEndById",
          arguments: [ep.endToEndFlowId, "swimlane"],
        })
      );
    }

    return lenses;
  }
}
