import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type {
  ExtensionToWebviewMessage,
  FlowProject,
  ViewMode,
  WebviewToExtensionMessage,
} from "../shared/flowTypes";

export interface FlowPanelCallbacks {
  onRequestRefresh: () => void;
  onOpenLocation: (
    filePath: string,
    line: number,
    endLine?: number,
    highlight?: boolean
  ) => void;
  getCurrentProject: () => FlowProject | null;
  getActiveCursor: () => { filePath: string | null; line: number | null };
  getAutoFollowSetting: () => boolean;
}

export class FlowPanel {
  public static currentPanel: FlowPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly extensionUri: vscode.Uri;
  private readonly callbacks: FlowPanelCallbacks;
  private readonly disposables: vscode.Disposable[] = [];
  private isReady = false;
  private pendingMessages: ExtensionToWebviewMessage[] = [];

  public static createOrShow(
    extensionUri: vscode.Uri,
    callbacks: FlowPanelCallbacks,
    projectName?: string
  ): FlowPanel {
    const column =
      vscode.window.activeTextEditor?.viewColumn === vscode.ViewColumn.One
        ? vscode.ViewColumn.Beside
        : vscode.ViewColumn.Active;

    if (FlowPanel.currentPanel) {
      FlowPanel.currentPanel.panel.reveal(column, true);
      if (projectName) {
        FlowPanel.currentPanel.panel.title = `Visual Flow Explorer: ${projectName}`;
      }
      return FlowPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      "flowExplorerPanel",
      projectName ? `Visual Flow Explorer: ${projectName}` : "Visual Flow Explorer",
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
      }
    );

    FlowPanel.currentPanel = new FlowPanel(panel, extensionUri, callbacks);
    return FlowPanel.currentPanel;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    callbacks: FlowPanelCallbacks
  ) {
    this.panel = panel;
    this.extensionUri = extensionUri;
    this.callbacks = callbacks;

    this.panel.webview.html = this.buildHtml(this.panel.webview);

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

    this.panel.webview.onDidReceiveMessage(
      async (msg: WebviewToExtensionMessage) => {
        switch (msg.type) {
          case "ready": {
            this.isReady = true;
            const project = this.callbacks.getCurrentProject();
            if (project) {
              this.sendProject(project, false);
            }
            this.postMessage({
              type: "setAutoFollow",
              enabled: this.callbacks.getAutoFollowSetting(),
            });
            const cursor = this.callbacks.getActiveCursor();
            this.sendCursor(cursor.filePath, cursor.line);

            // Flush any queued messages sent before ready
            const queued = this.pendingMessages;
            this.pendingMessages = [];
            for (const m of queued) {
              this.postMessage(m);
            }
            break;
          }
          case "openLocation": {
            this.callbacks.onOpenLocation(
              msg.filePath,
              msg.line,
              msg.endLine,
              msg.highlight
            );
            break;
          }
          case "requestRefresh": {
            this.callbacks.onRequestRefresh();
            break;
          }
          case "exportFile": {
            await this.handleExport(msg.format, msg.content, msg.suggestedName);
            break;
          }
        }
      },
      null,
      this.disposables
    );
  }

  public postMessage(msg: ExtensionToWebviewMessage): void {
    if (!this.isReady) {
      if (msg.type === "selectFunction" || msg.type === "selectEndToEnd") {
        this.pendingMessages.push(msg);
      }
      return;
    }
    void this.panel.webview.postMessage(msg);
  }

  public sendProject(project: FlowProject, incremental: boolean): void {
    this.panel.title = `Visual Flow Explorer: ${project.projectName}`;
    this.postMessage({ type: "projectData", project, incremental });
  }

  public sendCursor(filePath: string | null, line: number | null): void {
    this.postMessage({ type: "cursorChanged", filePath, line });
  }

  public selectFunction(
    functionId: string,
    viewMode?: ViewMode,
    focusNodeId?: string
  ): void {
    this.postMessage({
      type: "selectFunction",
      functionId,
      viewMode,
      focusNodeId,
    });
  }

  public selectEndToEnd(
    flowId: string,
    viewMode: "swimlane" | "sequence" = "swimlane"
  ): void {
    this.postMessage({ type: "selectEndToEnd", flowId, viewMode });
  }

  private async handleExport(
    format: "png" | "svg" | "mermaid",
    content: string,
    suggestedName: string
  ): Promise<void> {
    const extMap = {
      png: { "PNG Image": ["png"] },
      svg: { "SVG Vector Image": ["svg"] },
      mermaid: { "Mermaid Diagram": ["mmd", "md"] },
    };

    const project = this.callbacks.getCurrentProject();
    const defaultDir = project?.rootPath
      ? vscode.Uri.file(path.join(project.rootPath, suggestedName))
      : undefined;

    const targetUri = await vscode.window.showSaveDialog({
      defaultUri: defaultDir,
      filters: extMap[format],
      saveLabel: `Export ${format.toUpperCase()}`,
    });

    if (!targetUri) {
      return;
    }

    try {
      if (format === "png") {
        const base64 = content.replace(/^data:image\/png;base64,/, "");
        fs.writeFileSync(targetUri.fsPath, Buffer.from(base64, "base64"));
      } else {
        fs.writeFileSync(targetUri.fsPath, content, "utf8");
      }
      vscode.window.showInformationMessage(
        `Exported flow diagram to ${path.basename(targetUri.fsPath)}`
      );
    } catch (err) {
      vscode.window.showErrorMessage(
        `Failed to export diagram: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private buildHtml(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "dist", "webview.js")
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "dist", "webview.css")
    );
    const nonce = crypto.randomBytes(16).toString("hex");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data: blob:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <title>Visual Flow Explorer</title>
  <link rel="stylesheet" href="${styleUri}" />
</head>
<body>
  <div id="app">
    <div id="stage-container">
      <div id="svg-viewport"></div>
      <div id="hud-top"></div>
      <div id="hud-bottom-left"></div>
      <div id="hud-bottom-right"></div>
      <div id="tooltip" class="flow-tooltip hidden"></div>
    </div>
    <aside id="inspector" class="inspector collapsed"></aside>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  public dispose(): void {
    FlowPanel.currentPanel = undefined;
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }
}
