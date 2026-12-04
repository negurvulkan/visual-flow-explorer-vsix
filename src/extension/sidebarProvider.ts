import * as path from "node:path";
import * as vscode from "vscode";
import type {
  EntryPoint,
  FlowDiagnostic,
  FlowDiagnosticCategory,
  FlowProject,
  FunctionFlow,
} from "../shared/flowTypes";

type EntryTreeNode =
  | { kind: "info"; label: string; description?: string; icon?: string; command?: vscode.Command }
  | { kind: "group"; id: string; label: string; count: number; icon: string }
  | { kind: "fileGroup"; relPath: string; fns: FunctionFlow[] }
  | { kind: "entry"; entry: EntryPoint }
  | { kind: "fn"; fn: FunctionFlow };

export class EntryPointsTreeProvider
  implements vscode.TreeDataProvider<EntryTreeNode>
{
  private readonly emitter = new vscode.EventEmitter<EntryTreeNode | undefined>();
  public readonly onDidChangeTreeData = this.emitter.event;

  private rootPath: string | null = null;
  private project: FlowProject | null = null;

  public update(rootPath: string | null, project: FlowProject | null): void {
    this.rootPath = rootPath;
    this.project = project;
    this.emitter.fire(undefined);
  }

  public getTreeItem(el: EntryTreeNode): vscode.TreeItem {
    if (el.kind === "info") {
      const item = new vscode.TreeItem(el.label, vscode.TreeItemCollapsibleState.None);
      item.description = el.description;
      if (el.icon) {
        item.iconPath = new vscode.ThemeIcon(el.icon);
      }
      if (el.command) {
        item.command = el.command;
      }
      return item;
    }

    if (el.kind === "group") {
      const item = new vscode.TreeItem(
        el.label,
        el.count > 0
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed
      );
      item.description = `${el.count}`;
      item.iconPath = new vscode.ThemeIcon(el.icon);
      return item;
    }

    if (el.kind === "fileGroup") {
      const item = new vscode.TreeItem(
        path.basename(el.relPath),
        vscode.TreeItemCollapsibleState.Collapsed
      );
      item.description = `${el.fns.length} fn${el.fns.length === 1 ? "" : "s"} · ${path.dirname(el.relPath)}`;
      item.tooltip = el.relPath;
      item.iconPath = new vscode.ThemeIcon("file-code");
      return item;
    }

    if (el.kind === "entry") {
      const ep = el.entry;
      const item = new vscode.TreeItem(ep.label, vscode.TreeItemCollapsibleState.None);
      const cx = ep.complexity !== undefined ? ` · CC ${ep.complexity}` : "";
      const stub = ep.isStub ? " [STUB]" : "";
      item.description = `${ep.sublabel}${cx}${stub}`;
      item.tooltip = `${ep.label}\n${ep.relativePath}:${ep.line}\nClick to trace End-to-End Swimlane Flow`;
      item.iconPath = new vscode.ThemeIcon(
        ep.kind === "http-route"
          ? "globe"
          : ep.kind === "ui-handler"
          ? "zap"
          : ep.kind === "react-effect"
          ? "sparkle"
          : ep.kind === "api-client"
          ? "cloud-upload"
          : "symbol-method"
      );
      item.command = {
        command: "flowExplorer.openEntryPoint",
        title: "Open Flow",
        arguments: [ep],
      };
      return item;
    }

    // fn
    const fn = el.fn;
    const item = new vscode.TreeItem(
      fn.qualifiedName,
      vscode.TreeItemCollapsibleState.None
    );
    item.description = `L${fn.startLine} · CC ${fn.cyclomaticComplexity}${fn.isStub ? " [STUB]" : ""}`;
    item.tooltip = `${fn.signature}\n${fn.relativePath}:${fn.startLine}-${fn.endLine}`;
    item.iconPath = new vscode.ThemeIcon(
      fn.kind === "component"
        ? "symbol-class"
        : fn.kind === "handler"
        ? "zap"
        : "symbol-function"
    );
    item.command = {
      command: "flowExplorer.openFunctionById",
      title: "Open Function Flowchart",
      arguments: [fn.id],
    };
    return item;
  }

  public getChildren(el?: EntryTreeNode): EntryTreeNode[] {
    if (!this.project || !this.rootPath) {
      return [
        {
          kind: "info",
          label: "Select Project Folder...",
          icon: "folder-opened",
          command: {
            command: "flowExplorer.selectWorkspace",
            title: "Select Project Folder",
          },
        },
      ];
    }

    if (!el) {
      const p = this.project;
      const httpRoutes = p.entryPoints.filter((e) => e.kind === "http-route");
      const uiHandlers = p.entryPoints.filter(
        (e) => e.kind === "ui-handler" || e.kind === "react-effect"
      );
      const apiClients = p.entryPoints.filter((e) => e.kind === "api-client");

      const root: EntryTreeNode[] = [
        {
          kind: "info",
          label: p.projectName,
          description: `${p.stats.totalFunctions} functions · avg CC ${p.stats.avgComplexity}`,
          icon: "git-branch",
          command: {
            command: "flowExplorer.openFlow",
            title: "Open Visual Flow Explorer",
          },
        },
      ];

      if (httpRoutes.length > 0) {
        root.push({
          kind: "group",
          id: "http-routes",
          label: "HTTP Routes (E2E)",
          count: httpRoutes.length,
          icon: "globe",
        });
      }
      if (uiHandlers.length > 0) {
        root.push({
          kind: "group",
          id: "ui-handlers",
          label: "UI Handlers & Effects",
          count: uiHandlers.length,
          icon: "zap",
        });
      }
      if (apiClients.length > 0) {
        root.push({
          kind: "group",
          id: "api-clients",
          label: "API Client Calls",
          count: apiClients.length,
          icon: "cloud-upload",
        });
      }

      root.push({
        kind: "group",
        id: "by-file",
        label: "Functions by File",
        count: p.stats.totalFunctions,
        icon: "files",
      });

      return root;
    }

    if (el.kind === "group") {
      const p = this.project;
      if (el.id === "http-routes") {
        return p.entryPoints
          .filter((e) => e.kind === "http-route")
          .map((entry) => ({ kind: "entry", entry }));
      }
      if (el.id === "ui-handlers") {
        return p.entryPoints
          .filter((e) => e.kind === "ui-handler" || e.kind === "react-effect")
          .map((entry) => ({ kind: "entry", entry }));
      }
      if (el.id === "api-clients") {
        return p.entryPoints
          .filter((e) => e.kind === "api-client")
          .map((entry) => ({ kind: "entry", entry }));
      }
      if (el.id === "by-file") {
        const byFile = new Map<string, FunctionFlow[]>();
        for (const id of p.functionOrder) {
          const fn = p.functions[id];
          if (!fn) continue;
          const list = byFile.get(fn.relativePath) ?? [];
          list.push(fn);
          byFile.set(fn.relativePath, list);
        }
        return [...byFile.entries()]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([relPath, fns]) => ({ kind: "fileGroup", relPath, fns }));
      }
    }

    if (el.kind === "fileGroup") {
      return el.fns.map((fn) => ({ kind: "fn", fn }));
    }

    return [];
  }
}

type DiagTreeNode =
  | { kind: "empty"; label: string }
  | { kind: "category"; category: FlowDiagnosticCategory; items: FlowDiagnostic[] }
  | { kind: "item"; diag: FlowDiagnostic };

const CATEGORY_LABELS: Record<FlowDiagnosticCategory, { label: string; icon: string }> = {
  "unreachable-code": { label: "Unreachable Code", icon: "warning" },
  "unprotected-await": { label: "Unprotected Await", icon: "watch" },
  "high-complexity": { label: "High Complexity", icon: "flame" },
  "missing-switch-default": { label: "Switch Without Default", icon: "list-tree" },
  "stub-function": { label: "Stub / Fake Functions", icon: "beaker" },
  "unmatched-http": { label: "Unmatched HTTP Calls", icon: "plug" },
};

export class DiagnosticsTreeProvider
  implements vscode.TreeDataProvider<DiagTreeNode>
{
  private readonly emitter = new vscode.EventEmitter<DiagTreeNode | undefined>();
  public readonly onDidChangeTreeData = this.emitter.event;

  private project: FlowProject | null = null;

  public update(project: FlowProject | null): void {
    this.project = project;
    this.emitter.fire(undefined);
  }

  public getTreeItem(el: DiagTreeNode): vscode.TreeItem {
    if (el.kind === "empty") {
      const item = new vscode.TreeItem(el.label, vscode.TreeItemCollapsibleState.None);
      item.iconPath = new vscode.ThemeIcon("pass");
      return item;
    }

    if (el.kind === "category") {
      const meta = CATEGORY_LABELS[el.category];
      const item = new vscode.TreeItem(
        meta.label,
        vscode.TreeItemCollapsibleState.Expanded
      );
      item.description = `${el.items.length}`;
      item.iconPath = new vscode.ThemeIcon(meta.icon);
      return item;
    }

    const d = el.diag;
    const item = new vscode.TreeItem(d.title, vscode.TreeItemCollapsibleState.None);
    item.description = `${path.basename(d.location.relativePath)}:${d.location.line}`;
    item.tooltip = `${d.message}\n${d.location.relativePath}:${d.location.line}`;
    item.iconPath = new vscode.ThemeIcon(
      d.severity === "error"
        ? "error"
        : d.severity === "warning"
        ? "warning"
        : "info"
    );
    item.command = {
      command: "flowExplorer.openDiagnostic",
      title: "Inspect Diagnostic",
      arguments: [d],
    };
    return item;
  }

  public getChildren(el?: DiagTreeNode): DiagTreeNode[] {
    if (!this.project) {
      return [];
    }
    if (!el) {
      if (this.project.diagnostics.length === 0) {
        return [{ kind: "empty", label: "No flow issues detected" }];
      }
      const grouped = new Map<FlowDiagnosticCategory, FlowDiagnostic[]>();
      for (const d of this.project.diagnostics) {
        const list = grouped.get(d.category) ?? [];
        list.push(d);
        grouped.set(d.category, list);
      }
      return [...grouped.entries()].map(([category, items]) => ({
        kind: "category",
        category,
        items,
      }));
    }
    if (el.kind === "category") {
      return el.items.map((diag) => ({ kind: "item", diag }));
    }
    return [];
  }
}
