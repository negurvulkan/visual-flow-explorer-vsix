import type {
  CfgEdge,
  CfgNode,
  DetailLevel,
  ExtensionToWebviewMessage,
  FlowProject,
  FunctionFlow,
  LabelMode,
  LayoutDirection,
  SequenceMessage,
  SwimlaneStep,
  ViewMode,
  WebviewToExtensionMessage,
} from "../shared/flowTypes";
import {
  renderHud,
  type BreadcrumbItem,
  type SimChoice,
} from "./controls";
import {
  exportFlowchartToMermaid,
  exportSequenceToMermaid,
  exportSwimlaneToMermaid,
  rasterizeSvgToPng,
  serializeStandaloneSvg,
} from "./exporter";
import { renderInspector, type InspectorSelection } from "./inspector";
import {
  layoutFlowchart,
  layoutSequence,
  layoutSwimlane,
  type FlowchartLayoutResult,
} from "./layoutEngine";
import { FlowSvgRenderer } from "./svgRenderer";

declare function acquireVsCodeApi(): {
  postMessage: (msg: WebviewToExtensionMessage) => void;
};

const vscode = acquireVsCodeApi();

interface SimHistoryEntry {
  nodeId: string;
  viaEdgeId?: string;
}

class FlowExplorerApp {
  private project: FlowProject | null = null;
  private viewMode: ViewMode = "swimlane";
  private selectedFunctionId: string | null = null;
  private selectedFlowId: string | null = null;
  private selectedNodeId: string | null = null;
  private selectedStepId: string | null = null;
  private selectedSeqMsgId: string | null = null;

  private detailLevel: DetailLevel = "smart";
  private labelMode: LabelMode = "semantic";
  private direction: LayoutDirection = "TD";
  private autoFollow = true;
  private inspectorOpen = true;

  private cursorFilePath: string | null = null;
  private cursorLine: number | null = null;

  private breadcrumbs: BreadcrumbItem[] = [];
  private expandedCallNodeIds = new Set<string>();
  private expandedSwimlaneStepIds = new Set<string>();

  // Step-Through Simulator state
  private simActive = false;
  private simHistory: SimHistoryEntry[] = [];
  private lastFlowchartLayout: FlowchartLayoutResult | null = null;

  private readonly renderer: FlowSvgRenderer;
  private readonly hudTop: HTMLElement;
  private readonly hudBottomLeft: HTMLElement;
  private readonly hudBottomRight: HTMLElement;
  private readonly inspectorEl: HTMLElement;
  private readonly tooltipEl: HTMLElement;

  constructor() {
    const svgHost = document.getElementById("svg-viewport")!;
    this.hudTop = document.getElementById("hud-top")!;
    this.hudBottomLeft = document.getElementById("hud-bottom-left")!;
    this.hudBottomRight = document.getElementById("hud-bottom-right")!;
    this.inspectorEl = document.getElementById("inspector")!;
    this.tooltipEl = document.getElementById("tooltip")!;

    this.renderer = new FlowSvgRenderer(svgHost, {
      onSelectCfgNode: (node, jump) => this.handleSelectCfgNode(node, jump),
      onDrillDownFunction: (fnId) => this.drillDownToFunction(fnId),
      onToggleInlineExpand: (id) => this.toggleInlineExpand(id),
      onSelectSwimlaneStep: (step, jump) =>
        this.handleSelectSwimlaneStep(step, jump),
      onSelectSequenceMessage: (msg, jump) =>
        this.handleSelectSequenceMessage(msg, jump),
      onSimChooseEdge: (edgeId) => this.stepSimulation(edgeId),
      onHoverTooltip: (html, x, y) => this.updateTooltip(html, x, y),
    });

    window.addEventListener("message", (ev: MessageEvent<ExtensionToWebviewMessage>) => {
      this.handleExtensionMessage(ev.data);
    });

    window.addEventListener("keydown", (e) => {
      if (!this.simActive || this.viewMode !== "flowchart") return;
      if (e.key === "ArrowRight" || e.key === " ") {
        const choices = this.getSimChoices();
        if (choices.length === 1) {
          e.preventDefault();
          this.stepSimulation(choices[0].edgeId);
        }
      } else if (e.key === "ArrowLeft" || e.key === "Backspace") {
        e.preventDefault();
        this.stepSimulationBack();
      } else if (e.key === "Escape") {
        this.toggleSimulation();
      }
    });

    this.render(false);
    vscode.postMessage({ type: "ready" });
  }

  private handleExtensionMessage(msg: ExtensionToWebviewMessage): void {
    switch (msg.type) {
      case "projectData": {
        this.project = msg.project;
        this.ensureValidSelection();
        this.render(msg.incremental);
        break;
      }
      case "cursorChanged": {
        this.cursorFilePath = msg.filePath;
        this.cursorLine = msg.line;
        if (
          this.autoFollow &&
          this.project &&
          msg.filePath &&
          msg.line !== null &&
          this.viewMode === "flowchart"
        ) {
          const fn = this.findInnermostFunction(msg.filePath, msg.line);
          if (fn && fn.id !== this.selectedFunctionId) {
            this.selectedFunctionId = fn.id;
            this.selectedNodeId = null;
            this.simActive = false;
            this.simHistory = [];
            this.breadcrumbs = [
              { label: fn.qualifiedName, viewMode: "flowchart", functionId: fn.id },
            ];
            this.render(false);
            return;
          }
          if (fn && fn.id === this.selectedFunctionId) {
            this.render(true);
          }
        }
        break;
      }
      case "selectFunction": {
        if (!this.project) return;
        const fn = this.project.functions[msg.functionId];
        if (!fn) return;
        this.viewMode = msg.viewMode ?? "flowchart";
        this.selectedFunctionId = fn.id;
        this.selectedNodeId = msg.focusNodeId ?? null;
        this.simActive = false;
        this.simHistory = [];
        this.breadcrumbs = [
          { label: fn.qualifiedName, viewMode: "flowchart", functionId: fn.id },
        ];
        this.render(false);
        break;
      }
      case "selectEndToEnd": {
        if (!this.project) return;
        const fl = this.project.endToEndFlows[msg.flowId];
        if (!fl) return;
        this.viewMode = msg.viewMode ?? "swimlane";
        this.direction = this.viewMode === "swimlane" ? "LR" : "TD";
        this.selectedFlowId = fl.id;
        this.selectedStepId = null;
        this.selectedSeqMsgId = null;
        this.simActive = false;
        this.breadcrumbs = [
          { label: fl.title, viewMode: this.viewMode, flowId: fl.id },
        ];
        this.render(false);
        break;
      }
      case "setAutoFollow": {
        this.autoFollow = msg.enabled;
        this.render(true);
        break;
      }
    }
  }

  private ensureValidSelection(): void {
    if (!this.project) return;

    // Default End-to-End flow: pick the richest HTTP route or UI handler flow
    if (
      !this.selectedFlowId ||
      !this.project.endToEndFlows[this.selectedFlowId]
    ) {
      const flows = Object.values(this.project.endToEndFlows);
      flows.sort((a, b) => b.steps.length - a.steps.length);
      this.selectedFlowId = flows[0]?.id ?? null;
    }

    // Default Function: pick cursor function if active, otherwise highest-complexity non-trivial function
    if (
      !this.selectedFunctionId ||
      !this.project.functions[this.selectedFunctionId]
    ) {
      let chosen: FunctionFlow | undefined;
      if (this.cursorFilePath && this.cursorLine) {
        chosen = this.findInnermostFunction(
          this.cursorFilePath,
          this.cursorLine
        );
      }
      if (!chosen) {
        const allFns = this.project.functionOrder
          .map((id) => this.project!.functions[id])
          .filter(Boolean);
        allFns.sort((a, b) => b.cyclomaticComplexity - a.cyclomaticComplexity);
        chosen = allFns[0];
      }
      this.selectedFunctionId = chosen?.id ?? null;
    }

    if (this.breadcrumbs.length === 0) {
      if (this.viewMode === "flowchart" && this.selectedFunctionId) {
        const fn = this.project.functions[this.selectedFunctionId];
        if (fn) {
          this.breadcrumbs = [
            { label: fn.qualifiedName, viewMode: "flowchart", functionId: fn.id },
          ];
        }
      } else if (this.selectedFlowId) {
        const fl = this.project.endToEndFlows[this.selectedFlowId];
        if (fl) {
          this.direction = this.viewMode === "swimlane" ? "LR" : "TD";
          this.breadcrumbs = [
            { label: fl.title, viewMode: this.viewMode, flowId: fl.id },
          ];
        }
      }
    }
  }

  private findInnermostFunction(
    filePath: string,
    line: number
  ): FunctionFlow | undefined {
    if (!this.project) return undefined;
    let best: FunctionFlow | undefined;
    let bestSpan = Infinity;
    for (const id of this.project.functionOrder) {
      const fn = this.project.functions[id];
      if (!fn || fn.filePath !== filePath) continue;
      if (line >= fn.startLine && line <= fn.endLine) {
        const span = fn.endLine - fn.startLine;
        if (span <= bestSpan) {
          bestSpan = span;
          best = fn;
        }
      }
    }
    return best;
  }

  private findCursorNodeId(fn: FunctionFlow): string | null {
    if (!this.cursorFilePath || this.cursorLine === null) return null;
    if (fn.filePath !== this.cursorFilePath) return null;
    const nodes = this.lastFlowchartLayout?.preparedNodes ?? fn.nodes;
    let match: CfgNode | undefined;
    let bestSpan = Infinity;
    for (const n of nodes) {
      if (n.kind === "start" || n.kind === "end") continue;
      if (this.cursorLine >= n.line && this.cursorLine <= n.endLine) {
        const span = n.endLine - n.line;
        if (span <= bestSpan) {
          bestSpan = span;
          match = n;
        }
      }
    }
    return match?.id ?? null;
  }

  private computePathHighlight(
    selectedNodeId: string | null,
    edges: CfgEdge[]
  ): { nodes: Set<string>; edges: Set<string> } {
    const hiNodes = new Set<string>();
    const hiEdges = new Set<string>();
    if (!selectedNodeId) return { nodes: hiNodes, edges: hiEdges };

    hiNodes.add(selectedNodeId);
    // Downstream BFS
    const qDown = [selectedNodeId];
    while (qDown.length > 0) {
      const cur = qDown.shift()!;
      for (const e of edges) {
        if (e.source === cur) {
          hiEdges.add(e.id);
          if (!hiNodes.has(e.target)) {
            hiNodes.add(e.target);
            qDown.push(e.target);
          }
        }
      }
    }
    // Upstream BFS
    const qUp = [selectedNodeId];
    const seenUp = new Set([selectedNodeId]);
    while (qUp.length > 0) {
      const cur = qUp.shift()!;
      for (const e of edges) {
        if (e.target === cur && e.kind !== "loop-back") {
          hiEdges.add(e.id);
          hiNodes.add(e.source);
          if (!seenUp.has(e.source)) {
            seenUp.add(e.source);
            qUp.push(e.source);
          }
        }
      }
    }
    return { nodes: hiNodes, edges: hiEdges };
  }

  private handleSelectCfgNode(node: CfgNode, jumpToEditor: boolean): void {
    this.selectedNodeId = this.selectedNodeId === node.id && !jumpToEditor ? null : node.id;
    this.inspectorOpen = true;
    const fn = this.getActiveFunction();
    if (fn && jumpToEditor) {
      vscode.postMessage({
        type: "openLocation",
        filePath: fn.filePath,
        line: node.line,
        endLine: node.endLine,
        highlight: true,
      });
    }
    this.render(true);
  }

  private handleSelectSwimlaneStep(step: SwimlaneStep, jumpToEditor: boolean): void {
    this.selectedStepId = step.id;
    this.inspectorOpen = true;
    if (jumpToEditor && step.filePath && step.line) {
      vscode.postMessage({
        type: "openLocation",
        filePath: step.filePath,
        line: step.line,
        endLine: step.endLine,
        highlight: true,
      });
    }
    this.render(true);
  }

  private handleSelectSequenceMessage(
    msg: SequenceMessage,
    jumpToEditor: boolean
  ): void {
    this.selectedSeqMsgId = msg.id;
    this.inspectorOpen = true;
    if (jumpToEditor && msg.filePath && msg.line) {
      vscode.postMessage({
        type: "openLocation",
        filePath: msg.filePath,
        line: msg.line,
        highlight: true,
      });
    }
    this.render(true);
  }

  private drillDownToFunction(functionId: string): void {
    if (!this.project) return;
    const fn = this.project.functions[functionId];
    if (!fn) return;
    this.viewMode = "flowchart";
    this.direction = "TD";
    this.selectedFunctionId = fn.id;
    this.selectedNodeId = null;
    this.simActive = false;
    this.simHistory = [];

    const existingIdx = this.breadcrumbs.findIndex(
      (b) => b.viewMode === "flowchart" && b.functionId === fn.id
    );
    if (existingIdx >= 0) {
      this.breadcrumbs = this.breadcrumbs.slice(0, existingIdx + 1);
    } else {
      this.breadcrumbs.push({
        label: fn.qualifiedName,
        viewMode: "flowchart",
        functionId: fn.id,
      });
    }
    this.render(false);
  }

  private toggleInlineExpand(id: string): void {
    if (this.viewMode === "flowchart") {
      if (this.expandedCallNodeIds.has(id)) {
        this.expandedCallNodeIds.delete(id);
      } else {
        this.expandedCallNodeIds.add(id);
      }
    } else if (this.viewMode === "swimlane") {
      if (this.expandedSwimlaneStepIds.has(id)) {
        this.expandedSwimlaneStepIds.delete(id);
      } else {
        this.expandedSwimlaneStepIds.add(id);
      }
    }
    this.render(true);
  }

  // Step-Through Branch Simulation methods
  private toggleSimulation(): void {
    if (this.simActive) {
      this.simActive = false;
      this.simHistory = [];
      this.render(true);
      return;
    }
    const fn = this.getActiveFunction();
    if (!fn) return;
    const startNode =
      this.lastFlowchartLayout?.preparedNodes.find((n) => n.kind === "start") ??
      fn.nodes[0];
    if (!startNode) return;
    this.simActive = true;
    this.simHistory = [{ nodeId: startNode.id }];
    this.selectedNodeId = startNode.id;
    this.render(true);
  }

  private getSimChoices(): SimChoice[] {
    if (!this.simActive || this.simHistory.length === 0 || !this.lastFlowchartLayout) {
      return [];
    }
    const curId = this.simHistory[this.simHistory.length - 1].nodeId;
    const nodeMap = new Map(
      this.lastFlowchartLayout.preparedNodes.map((n) => [n.id, n])
    );
    const outs = this.lastFlowchartLayout.preparedEdges.filter(
      (e) => e.source === curId
    );
    return outs.map((e, idx) => {
      const target = nodeMap.get(e.target);
      return {
        edgeId: e.id,
        label: e.label ?? (outs.length > 1 ? `Branch ${idx + 1}` : "Next"),
        targetLabel: target?.semanticLabel ?? e.target,
        kind: e.kind,
      };
    });
  }

  private stepSimulation(edgeId?: string): void {
    if (!this.simActive || !this.lastFlowchartLayout) return;
    const choices = this.getSimChoices();
    if (choices.length === 0) return;
    const chosen = edgeId
      ? choices.find((c) => c.edgeId === edgeId) ?? choices[0]
      : choices[0];
    const edge = this.lastFlowchartLayout.preparedEdges.find(
      (e) => e.id === chosen.edgeId
    );
    if (!edge) return;
    this.simHistory.push({ nodeId: edge.target, viaEdgeId: edge.id });
    this.selectedNodeId = edge.target;

    // Highlight active simulated line in VS Code editor
    const fn = this.getActiveFunction();
    const targetNode = this.lastFlowchartLayout.preparedNodes.find(
      (n) => n.id === edge.target
    );
    if (fn && targetNode) {
      vscode.postMessage({
        type: "openLocation",
        filePath: fn.filePath,
        line: targetNode.line,
        endLine: targetNode.endLine,
        highlight: true,
      });
    }
    this.render(true);
  }

  private stepSimulationBack(): void {
    if (!this.simActive || this.simHistory.length <= 1) return;
    this.simHistory.pop();
    this.selectedNodeId = this.simHistory[this.simHistory.length - 1].nodeId;
    this.render(true);
  }

  private resetSimulation(): void {
    if (!this.simActive || this.simHistory.length === 0) return;
    this.simHistory = [this.simHistory[0]];
    this.selectedNodeId = this.simHistory[0].nodeId;
    this.render(true);
  }

  private getActiveFunction(): FunctionFlow | null {
    if (!this.project || !this.selectedFunctionId) return null;
    return this.project.functions[this.selectedFunctionId] ?? null;
  }

  private getActiveFlow() {
    if (!this.project || !this.selectedFlowId) return null;
    return this.project.endToEndFlows[this.selectedFlowId] ?? null;
  }

  private updateTooltip(html: string | null, x: number, y: number): void {
    if (html === "") {
      this.tooltipEl.classList.add("hidden");
      return;
    }
    if (html !== null) {
      this.tooltipEl.innerHTML = html;
      this.tooltipEl.classList.remove("hidden");
    }
    const pad = 14;
    const rect = this.tooltipEl.getBoundingClientRect();
    const left = Math.min(window.innerWidth - rect.width - pad, x + 16);
    const top = Math.min(window.innerHeight - rect.height - pad, y + 16);
    this.tooltipEl.style.left = `${Math.max(pad, left)}px`;
    this.tooltipEl.style.top = `${Math.max(pad, top)}px`;
  }

  private async handleExport(format: "svg" | "png" | "mermaid"): Promise<void> {
    const baseName =
      this.viewMode === "flowchart"
        ? (this.getActiveFunction()?.qualifiedName ?? "flowchart")
        : (this.getActiveFlow()?.title ?? "flow");
    const safeBase = baseName.replace(/[^a-zA-Z0-9_-]+/g, "_").toLowerCase();

    if (format === "mermaid") {
      let mmd = "";
      if (this.viewMode === "flowchart" && this.lastFlowchartLayout) {
        mmd = exportFlowchartToMermaid(
          this.lastFlowchartLayout.preparedNodes,
          this.lastFlowchartLayout.preparedEdges,
          this.direction,
          this.labelMode
        );
      } else {
        const fl = this.getActiveFlow();
        if (fl) {
          mmd =
            this.viewMode === "sequence"
              ? exportSequenceToMermaid(fl)
              : exportSwimlaneToMermaid(fl, this.direction);
        }
      }
      vscode.postMessage({
        type: "exportFile",
        format: "mermaid",
        content: mmd,
        suggestedName: `${safeBase}.mmd`,
      });
      return;
    }

    const bounds = this.renderer.getContentBounds();
    const svgStr = serializeStandaloneSvg(
      this.renderer.getSvgElement(),
      bounds.width,
      bounds.height
    );

    if (format === "svg") {
      vscode.postMessage({
        type: "exportFile",
        format: "svg",
        content: svgStr,
        suggestedName: `${safeBase}.svg`,
      });
      return;
    }

    const pngDataUrl = await rasterizeSvgToPng(
      svgStr,
      bounds.width,
      bounds.height
    );
    vscode.postMessage({
      type: "exportFile",
      format: "png",
      content: pngDataUrl,
      suggestedName: `${safeBase}.png`,
    });
  }

  private render(preserveTransform: boolean): void {
    let statsSummary = "Analyzing workspace…";
    let selection: InspectorSelection = null;

    if (this.project) {
      if (this.viewMode === "flowchart") {
        const fn = this.getActiveFunction();
        if (fn) {
          const layout = layoutFlowchart(
            fn,
            this.project,
            this.detailLevel,
            this.direction,
            this.expandedCallNodeIds
          );
          this.lastFlowchartLayout = layout;

          const cursorNodeId = this.findCursorNodeId(fn);
          const pathHi = this.simActive
            ? { nodes: new Set<string>(), edges: new Set<string>() }
            : this.computePathHighlight(this.selectedNodeId, layout.preparedEdges);

          const simVisitedNodes = new Set(this.simHistory.map((h) => h.nodeId));
          const simVisitedEdges = new Set(
            this.simHistory
              .map((h) => h.viaEdgeId)
              .filter((id): id is string => Boolean(id))
          );
          const simCurrent =
            this.simHistory.length > 0
              ? this.simHistory[this.simHistory.length - 1].nodeId
              : null;
          const simChoices = this.getSimChoices();

          this.renderer.renderFlowchart(layout, {
            labelMode: this.labelMode,
            selectedNodeId: this.selectedNodeId,
            cursorNodeId,
            highlightedNodeIds: pathHi.nodes,
            highlightedEdgeIds: pathHi.edges,
            expandedCallNodeIds: this.expandedCallNodeIds,
            sim: {
              active: this.simActive,
              currentNodeId: simCurrent,
              visitedNodeIds: simVisitedNodes,
              visitedEdgeIds: simVisitedEdges,
              availableEdgeIds: new Set(simChoices.map((c) => c.edgeId)),
            },
            preserveTransform,
          });

          const selNode = this.selectedNodeId
            ? layout.preparedNodes.find((n) => n.id === this.selectedNodeId)
            : undefined;
          selection = selNode
            ? { kind: "cfg-node", fn, node: selNode }
            : { kind: "function", fn };

          statsSummary = `${fn.qualifiedName} · ${layout.preparedNodes.length} nodes · CC ${fn.cyclomaticComplexity} · ${this.project.stats.diagnosticsCount} project warnings`;
        }
      } else if (this.viewMode === "swimlane") {
        const fl = this.getActiveFlow();
        if (fl) {
          const layout = layoutSwimlane(
            fl,
            this.project,
            this.direction,
            this.expandedSwimlaneStepIds
          );
          this.renderer.renderSwimlane(layout, {
            labelMode: this.labelMode,
            selectedStepId: this.selectedStepId,
            expandedStepIds: this.expandedSwimlaneStepIds,
            preserveTransform,
          });
          const selStep = this.selectedStepId
            ? fl.steps.find((s) => s.id === this.selectedStepId)
            : undefined;
          selection = selStep
            ? { kind: "swimlane-step", flow: fl, step: selStep }
            : { kind: "flow", flow: fl };
          statsSummary = `${fl.title} · ${fl.steps.length} steps across ${fl.layers.length} layer(s) · Double-click any function to drill down`;
        }
      } else {
        const fl = this.getActiveFlow();
        if (fl) {
          const layout = layoutSequence(fl);
          this.renderer.renderSequence(layout, {
            selectedMessageId: this.selectedSeqMsgId,
            preserveTransform,
          });
          const selMsg = this.selectedSeqMsgId
            ? fl.sequence.messages.find((m) => m.id === this.selectedSeqMsgId)
            : undefined;
          selection = selMsg
            ? { kind: "seq-message", flow: fl, message: selMsg }
            : { kind: "flow", flow: fl };
          statsSummary = `${fl.title} · ${fl.sequence.participants.length} lifelines · ${fl.sequence.messages.length} calls · Double-click a call to open its Flowchart`;
        }
      }
    }

    const simChoices = this.getSimChoices();
    const simCurNode =
      this.simActive && this.simHistory.length > 0 && this.lastFlowchartLayout
        ? this.lastFlowchartLayout.preparedNodes.find(
            (n) => n.id === this.simHistory[this.simHistory.length - 1].nodeId
          )
        : undefined;

    renderHud(
      this.hudTop,
      this.hudBottomLeft,
      this.hudBottomRight,
      {
        project: this.project,
        viewMode: this.viewMode,
        selectedFunctionId: this.selectedFunctionId,
        selectedFlowId: this.selectedFlowId,
        detailLevel: this.detailLevel,
        labelMode: this.labelMode,
        direction: this.direction,
        autoFollow: this.autoFollow,
        breadcrumbs: this.breadcrumbs,
        inspectorOpen: this.inspectorOpen,
        simActive: this.simActive,
        simCurrentLabel: simCurNode
          ? `Step ${this.simHistory.length}: ${simCurNode.badge} — ${simCurNode.semanticLabel}`
          : "",
        simCanBack: this.simHistory.length > 1,
        simChoices,
        simFinished:
          this.simActive &&
          (simCurNode?.kind === "end" || simChoices.length === 0),
        statsSummary,
      },
      {
        onViewModeChange: (mode) => {
          this.viewMode = mode;
          this.simActive = false;
          if (mode === "swimlane") this.direction = "LR";
          if (mode === "flowchart") this.direction = "TD";
          this.render(false);
        },
        onSelectFunction: (fnId) => {
          this.selectedFunctionId = fnId;
          this.selectedNodeId = null;
          this.simActive = false;
          this.simHistory = [];
          const fn = this.project?.functions[fnId];
          if (fn) {
            this.breadcrumbs = [
              { label: fn.qualifiedName, viewMode: "flowchart", functionId: fn.id },
            ];
          }
          this.render(false);
        },
        onSelectFlow: (flowId) => {
          this.selectedFlowId = flowId;
          this.selectedStepId = null;
          this.selectedSeqMsgId = null;
          const fl = this.project?.endToEndFlows[flowId];
          if (fl) {
            this.breadcrumbs = [
              { label: fl.title, viewMode: this.viewMode, flowId: fl.id },
            ];
          }
          this.render(false);
        },
        onDetailChange: (detail) => {
          this.detailLevel = detail;
          this.simActive = false;
          this.simHistory = [];
          this.render(false);
        },
        onLabelModeChange: (mode) => {
          this.labelMode = mode;
          this.render(true);
        },
        onDirectionToggle: () => {
          this.direction = this.direction === "TD" ? "LR" : "TD";
          this.render(false);
        },
        onAutoFollowToggle: () => {
          this.autoFollow = !this.autoFollow;
          this.render(true);
        },
        onBreadcrumbClick: (index) => {
          const item = this.breadcrumbs[index];
          if (!item) return;
          this.breadcrumbs = this.breadcrumbs.slice(0, index + 1);
          this.viewMode = item.viewMode;
          this.simActive = false;
          if (item.functionId) this.selectedFunctionId = item.functionId;
          if (item.flowId) this.selectedFlowId = item.flowId;
          this.render(false);
        },
        onToggleSim: () => this.toggleSimulation(),
        onSimBack: () => this.stepSimulationBack(),
        onSimStep: (edgeId) => this.stepSimulation(edgeId),
        onSimReset: () => this.resetSimulation(),
        onZoomIn: () => this.renderer.zoomBy(1.2),
        onZoomOut: () => this.renderer.zoomBy(0.84),
        onFitView: () => this.renderer.fitToView(),
        onRefresh: () => vscode.postMessage({ type: "requestRefresh" }),
        onExport: (fmt) => void this.handleExport(fmt),
        onToggleInspector: () => {
          this.inspectorOpen = !this.inspectorOpen;
          this.render(true);
        },
      }
    );

    renderInspector(
      this.inspectorEl,
      this.inspectorOpen,
      this.project,
      selection,
      this.viewMode === "flowchart"
        ? this.expandedCallNodeIds
        : this.expandedSwimlaneStepIds,
      {
        onClose: () => {
          this.inspectorOpen = false;
          this.render(true);
        },
        onOpenLocation: (filePath, line, endLine) => {
          vscode.postMessage({
            type: "openLocation",
            filePath,
            line,
            endLine,
            highlight: true,
          });
        },
        onDrillDownFunction: (fnId) => this.drillDownToFunction(fnId),
        onToggleInlineExpand: (id) => this.toggleInlineExpand(id),
        onOpenEndToEnd: (flowId, mode) => {
          this.selectedFlowId = flowId;
          this.viewMode = mode;
          this.direction = mode === "swimlane" ? "LR" : "TD";
          const fl = this.project?.endToEndFlows[flowId];
          if (fl) {
            this.breadcrumbs = [{ label: fl.title, viewMode: mode, flowId }];
          }
          this.render(false);
        },
      }
    );
  }
}

new FlowExplorerApp();
