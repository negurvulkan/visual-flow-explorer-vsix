import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { analyzeFlowProject } from "../analyzer";
import type {
  EntryPoint,
  FlowDiagnostic,
  FlowProject,
  FunctionFlow,
} from "../shared/flowTypes";
import { FlowCodeLensProvider } from "./codeLensProvider";
import { FlowPanel } from "./flowPanel";
import {
  DiagnosticsTreeProvider,
  EntryPointsTreeProvider,
} from "./sidebarProvider";

let targetRootPath: string | null = null;
let currentProject: FlowProject | null = null;
let saveDebounce: ReturnType<typeof setTimeout> | undefined;
let cursorDebounce: ReturnType<typeof setTimeout> | undefined;
let highlightClearTimer: ReturnType<typeof setTimeout> | undefined;

function detectDefaultWorkspaceRoot(): string | null {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return null;
  }
  if (folders.length === 1) {
    return folders[0].uri.fsPath;
  }
  for (const folder of folders) {
    const p = folder.uri.fsPath;
    if (
      fs.existsSync(path.join(p, "docker-compose.yml")) ||
      fs.existsSync(path.join(p, "frontend")) ||
      fs.existsSync(path.join(p, "backend"))
    ) {
      return p;
    }
  }
  return folders[0].uri.fsPath;
}

function findInnermostFunctionAt(
  project: FlowProject,
  filePath: string,
  line: number
): FunctionFlow | undefined {
  let best: FunctionFlow | undefined;
  let bestSpan = Infinity;

  for (const id of project.functionOrder) {
    const fn = project.functions[id];
    if (!fn || fn.filePath !== filePath) continue;
    if (line >= fn.startLine && line <= fn.endLine) {
      const span = fn.endLine - fn.startLine;
      if (span <= bestSpan) {
        bestSpan = span;
        best = fn;
      }
    }
  }

  if (!best) {
    best = project.functionOrder
      .map((id) => project.functions[id])
      .find((fn) => fn && fn.filePath === filePath);
  }
  return best;
}

export function activate(context: vscode.ExtensionContext): void {
  const entryPointsProvider = new EntryPointsTreeProvider();
  const diagnosticsProvider = new DiagnosticsTreeProvider();
  const codeLensProvider = new FlowCodeLensProvider();

  const highlightDecoration = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor("editor.findMatchHighlightBackground"),
    isWholeLine: true,
    borderRadius: "3px",
  });
  context.subscriptions.push(highlightDecoration);

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider(
      "flowExplorer.entryPoints",
      entryPointsProvider
    ),
    vscode.window.registerTreeDataProvider(
      "flowExplorer.diagnostics",
      diagnosticsProvider
    ),
    vscode.languages.registerCodeLensProvider(
      [
        { language: "typescript", scheme: "file" },
        { language: "typescriptreact", scheme: "file" },
        { language: "javascript", scheme: "file" },
        { language: "javascriptreact", scheme: "file" },
        { language: "vue", scheme: "file" },
        { language: "svelte", scheme: "file" },
        { language: "astro", scheme: "file" },
        { language: "python", scheme: "file" },
        { language: "go", scheme: "file" },
        { language: "java", scheme: "file" },
      ],
      codeLensProvider
    )
  );

  const openFileAtLocation = async (
    filePath: string,
    line = 1,
    endLine?: number,
    highlight = true
  ): Promise<void> => {
    try {
      const uri = vscode.Uri.file(filePath);
      const doc = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(doc, {
        viewColumn: vscode.ViewColumn.One,
        preserveFocus: false,
      });
      const startZero = Math.max(0, Math.min(line - 1, doc.lineCount - 1));
      const endZero = Math.max(
        startZero,
        Math.min((endLine ?? line) - 1, doc.lineCount - 1)
      );
      const pos = new vscode.Position(startZero, 0);
      editor.selection = new vscode.Selection(pos, pos);
      const range = new vscode.Range(
        startZero,
        0,
        endZero,
        doc.lineAt(endZero).text.length
      );
      editor.revealRange(range, vscode.TextEditorRevealType.InCenter);

      if (highlight) {
        editor.setDecorations(highlightDecoration, [range]);
        if (highlightClearTimer) clearTimeout(highlightClearTimer);
        highlightClearTimer = setTimeout(() => {
          editor.setDecorations(highlightDecoration, []);
        }, 2200);
      }
    } catch (err) {
      vscode.window.showErrorMessage(
        `Could not open ${filePath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  const getActiveCursor = (): {
    filePath: string | null;
    line: number | null;
  } => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== "file") {
      return { filePath: null, line: null };
    }
    return {
      filePath: editor.document.uri.fsPath,
      line: editor.selection.active.line + 1,
    };
  };

  const getAutoFollowSetting = (): boolean =>
    vscode.workspace
      .getConfiguration("flowExplorer")
      .get<boolean>("autoFollowCursor", true);

  const runAnalysis = async (incremental: boolean): Promise<void> => {
    if (!targetRootPath) {
      targetRootPath = detectDefaultWorkspaceRoot();
    }
    if (!targetRootPath) {
      entryPointsProvider.update(null, null);
      diagnosticsProvider.update(null);
      codeLensProvider.update(null);
      return;
    }

    try {
      const project = await analyzeFlowProject(targetRootPath);
      currentProject = project;
      entryPointsProvider.update(targetRootPath, project);
      diagnosticsProvider.update(project);
      codeLensProvider.update(project);
      if (FlowPanel.currentPanel) {
        FlowPanel.currentPanel.sendProject(project, incremental);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`Visual Flow Explorer analysis failed: ${msg}`);
    }
  };

  const scheduleIncrementalRefresh = (changedPath?: string) => {
    if (
      changedPath &&
      targetRootPath &&
      !changedPath.startsWith(targetRootPath)
    ) {
      return;
    }
    if (saveDebounce) clearTimeout(saveDebounce);
    saveDebounce = setTimeout(() => {
      void runAnalysis(true);
    }, 280);
  };

  const panelCallbacks = {
    onRequestRefresh: () => void runAnalysis(true),
    onOpenLocation: (
      filePath: string,
      line: number,
      endLine?: number,
      highlight?: boolean
    ) => void openFileAtLocation(filePath, line, endLine, highlight),
    getCurrentProject: () => currentProject,
    getActiveCursor,
    getAutoFollowSetting,
  };

  const ensurePanelAndProject = async (
    resourceUri?: vscode.Uri
  ): Promise<FlowPanel | null> => {
    if (resourceUri && resourceUri.scheme === "file") {
      const stat = fs.existsSync(resourceUri.fsPath)
        ? fs.statSync(resourceUri.fsPath)
        : null;
      if (stat?.isDirectory()) {
        targetRootPath = resourceUri.fsPath;
      } else if (stat?.isFile()) {
        const wsFolder = vscode.workspace.getWorkspaceFolder(resourceUri);
        if (wsFolder) {
          targetRootPath = wsFolder.uri.fsPath;
        }
      }
    }

    if (!targetRootPath) {
      targetRootPath = detectDefaultWorkspaceRoot();
    }
    if (!targetRootPath) {
      const picked = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: false,
        openLabel: "Analyze Folder",
      });
      if (!picked || picked.length === 0) {
        return null;
      }
      targetRootPath = picked[0].fsPath;
    }

    const panel = FlowPanel.createOrShow(
      context.extensionUri,
      panelCallbacks,
      path.basename(targetRootPath)
    );
    if (!currentProject || currentProject.rootPath !== path.resolve(targetRootPath)) {
      await runAnalysis(false);
    }
    return panel;
  };

  // Command: Open Flow Explorer
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "flowExplorer.openFlow",
      async (resourceUri?: vscode.Uri) => {
        const panel = await ensurePanelAndProject(resourceUri);
        if (!panel) return;
        const cursor = getActiveCursor();
        panel.sendCursor(cursor.filePath, cursor.line);
      }
    )
  );

  // Command: Show Function Flowchart for active cursor
  context.subscriptions.push(
    vscode.commands.registerCommand("flowExplorer.showFunctionFlow", async () => {
      const cursor = getActiveCursor();
      const panel = await ensurePanelAndProject(
        cursor.filePath ? vscode.Uri.file(cursor.filePath) : undefined
      );
      if (!panel || !currentProject) return;
      if (cursor.filePath && cursor.line) {
        const fn = findInnermostFunctionAt(
          currentProject,
          cursor.filePath,
          cursor.line
        );
        if (fn) {
          panel.selectFunction(fn.id, "flowchart");
          return;
        }
      }
      panel.sendCursor(cursor.filePath, cursor.line);
    })
  );

  // Command: Trace End-to-End Flow for active cursor
  context.subscriptions.push(
    vscode.commands.registerCommand("flowExplorer.traceEndToEnd", async () => {
      const cursor = getActiveCursor();
      const panel = await ensurePanelAndProject(
        cursor.filePath ? vscode.Uri.file(cursor.filePath) : undefined
      );
      if (!panel || !currentProject) return;
      if (cursor.filePath && cursor.line) {
        const fn = findInnermostFunctionAt(
          currentProject,
          cursor.filePath,
          cursor.line
        );
        if (fn) {
          const matching = Object.values(currentProject.endToEndFlows).find(
            (fl) => fl.startFunctionId === fn.id
          );
          if (matching) {
            panel.selectEndToEnd(matching.id, "swimlane");
            return;
          }
        }
      }
      const firstFlow = Object.values(currentProject.endToEndFlows)[0];
      if (firstFlow) {
        panel.selectEndToEnd(firstFlow.id, "swimlane");
      }
    })
  );

  // Command: Refresh Analysis
  context.subscriptions.push(
    vscode.commands.registerCommand("flowExplorer.refresh", async () => {
      await runAnalysis(true);
    })
  );

  // Command: Select Target Project Folder
  context.subscriptions.push(
    vscode.commands.registerCommand("flowExplorer.selectWorkspace", async () => {
      const folders = vscode.workspace.workspaceFolders ?? [];
      const picks: (vscode.QuickPickItem & { fsPath?: string })[] = folders.map(
        (f) => ({
          label: `$(folder) ${f.name}`,
          description: f.uri.fsPath,
          fsPath: f.uri.fsPath,
        })
      );
      picks.push({
        label: "$(folder-opened) Browse for another folder...",
        description: "Pick any directory on disk",
      });

      const selected = await vscode.window.showQuickPick(picks, {
        placeHolder: "Select project folder to analyze in Visual Flow Explorer",
      });
      if (!selected) return;

      if (selected.fsPath) {
        targetRootPath = selected.fsPath;
      } else {
        const chosen = await vscode.window.showOpenDialog({
          canSelectFolders: true,
          canSelectFiles: false,
          canSelectMany: false,
          openLabel: "Select Project Folder",
        });
        if (!chosen || chosen.length === 0) return;
        targetRootPath = chosen[0].fsPath;
      }

      await runAnalysis(false);
    })
  );

  // Internal Commands (Sidebar & CodeLens)
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "flowExplorer.openEntryPoint",
      async (entry: EntryPoint) => {
        const panel = await ensurePanelAndProject();
        if (!panel) return;
        if (entry.endToEndFlowId) {
          panel.selectEndToEnd(entry.endToEndFlowId, "swimlane");
        } else if (entry.functionId) {
          panel.selectFunction(entry.functionId, "flowchart");
        }
      }
    ),
    vscode.commands.registerCommand(
      "flowExplorer.openFunctionById",
      async (functionId: string) => {
        const panel = await ensurePanelAndProject();
        if (!panel) return;
        panel.selectFunction(functionId, "flowchart");
      }
    ),
    vscode.commands.registerCommand(
      "flowExplorer.openEndToEndById",
      async (flowId: string, viewMode: "swimlane" | "sequence" = "swimlane") => {
        const panel = await ensurePanelAndProject();
        if (!panel) return;
        panel.selectEndToEnd(flowId, viewMode);
      }
    ),
    vscode.commands.registerCommand(
      "flowExplorer.openDiagnostic",
      async (diag: FlowDiagnostic) => {
        await openFileAtLocation(
          diag.location.filePath,
          diag.location.line,
          diag.location.endLine,
          true
        );
        const panel = await ensurePanelAndProject();
        if (panel && diag.functionId) {
          panel.selectFunction(diag.functionId, "flowchart", diag.nodeId);
        }
      }
    )
  );

  // Live watchers: file save / fs changes / editor cursor / settings
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme === "file") {
        scheduleIncrementalRefresh(doc.uri.fsPath);
      }
    }),
    vscode.workspace.onDidCreateFiles((e) => {
      scheduleIncrementalRefresh(e.files[0]?.fsPath);
    }),
    vscode.workspace.onDidDeleteFiles((e) => {
      scheduleIncrementalRefresh(e.files[0]?.fsPath);
    }),
    vscode.workspace.onDidRenameFiles((e) => {
      scheduleIncrementalRefresh(e.files[0]?.newUri.fsPath);
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      const c = getActiveCursor();
      FlowPanel.currentPanel?.sendCursor(c.filePath, c.line);
    }),
    vscode.window.onDidChangeTextEditorSelection((e) => {
      if (e.textEditor !== vscode.window.activeTextEditor) return;
      if (e.textEditor.document.uri.scheme !== "file") return;
      if (cursorDebounce) clearTimeout(cursorDebounce);
      cursorDebounce = setTimeout(() => {
        FlowPanel.currentPanel?.sendCursor(
          e.textEditor.document.uri.fsPath,
          e.selections[0]?.active.line + 1
        );
      }, 110);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("flowExplorer.enableCodeLens")) {
        codeLensProvider.update(currentProject);
      }
      if (e.affectsConfiguration("flowExplorer.autoFollowCursor")) {
        FlowPanel.currentPanel?.postMessage({
          type: "setAutoFollow",
          enabled: getAutoFollowSetting(),
        });
      }
    })
  );

  // Initial background analysis
  targetRootPath = detectDefaultWorkspaceRoot();
  if (targetRootPath) {
    void runAnalysis(false);
  }
}

export function deactivate(): void {
  if (saveDebounce) clearTimeout(saveDebounce);
  if (cursorDebounce) clearTimeout(cursorDebounce);
  if (highlightClearTimer) clearTimeout(highlightClearTimer);
}
