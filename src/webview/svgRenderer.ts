import type {
  CfgNode,
  LabelMode,
  LayerKind,
  SequenceMessage,
  SwimlaneStep,
} from "../shared/flowTypes";
import type {
  FlowchartLayoutResult,
  GroupBox,
  PositionedCfgNode,
  PositionedEdge,
  SequenceLayoutResult,
  SwimlaneLayoutResult,
} from "./layoutEngine";

const SVG_NS = "http://www.w3.org/2000/svg";

export interface SimulationVisualState {
  active: boolean;
  currentNodeId: string | null;
  visitedNodeIds: Set<string>;
  visitedEdgeIds: Set<string>;
  availableEdgeIds: Set<string>;
}

export interface RenderCallbacks {
  onSelectCfgNode: (node: CfgNode, jumpToEditor: boolean) => void;
  onDrillDownFunction: (functionId: string) => void;
  onToggleInlineExpand: (nodeId: string) => void;
  onSelectSwimlaneStep: (step: SwimlaneStep, jumpToEditor: boolean) => void;
  onSelectSequenceMessage: (msg: SequenceMessage, jumpToEditor: boolean) => void;
  onSimChooseEdge: (edgeId: string) => void;
  onHoverTooltip: (html: string | null, x: number, y: number) => void;
}

const LAYER_COLORS: Record<LayerKind, string> = {
  frontend: "#38bdf8",
  proxy: "#f59e0b",
  backend: "#a855f7",
  database: "#10b981",
  shared: "#94a3b8",
};

function nodeAccentColor(node: CfgNode): string {
  if (node.isUnreachable) return "#ef4444";
  switch (node.kind) {
    case "start":
      return "#10b981";
    case "end":
      return "#64748b";
    case "decision":
      return "#f59e0b";
    case "loop":
      return "#06b6d4";
    case "call":
      return "#a855f7";
    case "async":
      return "#818cf8";
    case "http":
      return "#38bdf8";
    case "sql":
      return "#10b981";
    case "try":
      return "#6366f1";
    case "catch":
      return "#f43f5e";
    case "finally":
      return "#14b8a6";
    case "return":
      return "#22c55e";
    case "throw":
      return "#ef4444";
    case "jsx-render":
      return "#ec4899";
    default:
      return "#64748b";
  }
}

function edgeColor(kind: string): string {
  switch (kind) {
    case "true":
    case "loop-body":
      return "#10b981";
    case "false":
    case "loop-exit":
      return "#f59e0b";
    case "loop-back":
      return "#06b6d4";
    case "error":
      return "#f43f5e";
    case "http":
      return "#38bdf8";
    case "proxy":
      return "#f59e0b";
    case "route":
      return "#a855f7";
    case "sql":
      return "#10b981";
    case "finally":
      return "#14b8a6";
    default:
      return "#94a3b8";
  }
}

function el<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {}
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 1).trimEnd() + "…";
}

function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export class FlowSvgRenderer {
  private readonly host: HTMLElement;
  private readonly callbacks: RenderCallbacks;
  private svg: SVGSVGElement;
  private viewportG: SVGGElement;

  private tx = 0;
  private ty = 0;
  private scale = 1;
  private contentWidth = 800;
  private contentHeight = 600;
  private dragging = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragOriginTx = 0;
  private dragOriginTy = 0;

  constructor(host: HTMLElement, callbacks: RenderCallbacks) {
    this.host = host;
    this.callbacks = callbacks;

    this.svg = el("svg", { class: "flow-svg" });
    this.viewportG = el("g", { class: "flow-viewport-g" });
    this.svg.appendChild(this.createDefs());
    this.svg.appendChild(this.viewportG);
    this.host.innerHTML = "";
    this.host.appendChild(this.svg);

    this.bindPanZoom();
  }

  private createDefs(): SVGDefsElement {
    const defs = el("defs");

    const markerColors: Array<[string, string]> = [
      ["default", "#94a3b8"],
      ["true", "#10b981"],
      ["false", "#f59e0b"],
      ["loop", "#06b6d4"],
      ["error", "#f43f5e"],
      ["http", "#38bdf8"],
      ["route", "#a855f7"],
      ["finally", "#14b8a6"],
      ["active", "#38bdf8"],
    ];

    for (const [key, color] of markerColors) {
      const m = el("marker", {
        id: `arrow-${key}`,
        viewBox: "0 0 10 10",
        refX: 8.5,
        refY: 5,
        markerWidth: 6.5,
        markerHeight: 6.5,
        orient: "auto-start-reverse",
      });
      m.appendChild(
        el("path", {
          d: "M 0 1.2 L 9 5 L 0 8.8 z",
          fill: color,
        })
      );
      defs.appendChild(m);
    }

    // Subtle dot grid pattern
    const pat = el("pattern", {
      id: "flow-grid-dots",
      width: 24,
      height: 24,
      patternUnits: "userSpaceOnUse",
    });
    pat.appendChild(
      el("circle", {
        cx: 1,
        cy: 1,
        r: 1,
        fill: "rgba(148, 163, 184, 0.14)",
      })
    );
    defs.appendChild(pat);

    // Glow filter for active step-through & cursor pulse
    const filter = el("filter", {
      id: "flow-glow",
      x: "-25%",
      y: "-25%",
      width: "150%",
      height: "150%",
    });
    const blur = el("feGaussianBlur", {
      stdDeviation: "3.5",
      result: "coloredBlur",
    });
    const merge = el("feMerge");
    merge.appendChild(el("feMergeNode", { in: "coloredBlur" }));
    merge.appendChild(el("feMergeNode", { in: "SourceGraphic" }));
    filter.appendChild(blur);
    filter.appendChild(merge);
    defs.appendChild(filter);

    return defs;
  }

  private bindPanZoom(): void {
    this.svg.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      const target = e.target as Element | null;
      if (target && target.closest(".interactive-node, .interactive-action, .interactive-edge")) {
        return;
      }
      this.dragging = true;
      this.dragStartX = e.clientX;
      this.dragStartY = e.clientY;
      this.dragOriginTx = this.tx;
      this.dragOriginTy = this.ty;
      this.svg.classList.add("panning");
    });

    window.addEventListener("mousemove", (e) => {
      if (!this.dragging) return;
      this.tx = this.dragOriginTx + (e.clientX - this.dragStartX);
      this.ty = this.dragOriginTy + (e.clientY - this.dragStartY);
      this.applyTransform();
    });

    window.addEventListener("mouseup", () => {
      if (!this.dragging) return;
      this.dragging = false;
      this.svg.classList.remove("panning");
    });

    this.svg.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const rect = this.svg.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.12 : 0.89;
        const nextScale = Math.max(0.22, Math.min(2.6, this.scale * factor));
        const ratio = nextScale / this.scale;
        this.tx = mx - (mx - this.tx) * ratio;
        this.ty = my - (my - this.ty) * ratio;
        this.scale = nextScale;
        this.applyTransform();
      },
      { passive: false }
    );
  }

  private applyTransform(): void {
    this.viewportG.setAttribute(
      "transform",
      `translate(${this.tx.toFixed(1)}, ${this.ty.toFixed(1)}) scale(${this.scale.toFixed(3)})`
    );
  }

  public zoomBy(factor: number): void {
    const rect = this.host.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const nextScale = Math.max(0.22, Math.min(2.6, this.scale * factor));
    const ratio = nextScale / this.scale;
    this.tx = cx - (cx - this.tx) * ratio;
    this.ty = cy - (cy - this.ty) * ratio;
    this.scale = nextScale;
    this.applyTransform();
  }

  public fitToView(): void {
    const rect = this.host.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const padTop = 76;
    const padBottom = 46;
    const padSide = 36;
    const availW = Math.max(200, rect.width - padSide * 2);
    const availH = Math.max(200, rect.height - padTop - padBottom);
    const fitScale = Math.min(
      1.08,
      Math.max(0.28, Math.min(availW / this.contentWidth, availH / this.contentHeight))
    );
    this.scale = fitScale;
    this.tx = (rect.width - this.contentWidth * fitScale) / 2;
    this.ty = padTop + Math.max(0, (availH - this.contentHeight * fitScale) / 2);
    this.applyTransform();
  }

  public getSvgElement(): SVGSVGElement {
    return this.svg;
  }

  public getContentBounds(): { width: number; height: number } {
    return { width: this.contentWidth, height: this.contentHeight };
  }

  private markerIdForEdge(kind: string, isHighlighted: boolean): string {
    if (isHighlighted) return "url(#arrow-active)";
    switch (kind) {
      case "true":
      case "loop-body":
      case "sql":
        return "url(#arrow-true)";
      case "false":
      case "loop-exit":
      case "proxy":
        return "url(#arrow-false)";
      case "loop-back":
        return "url(#arrow-loop)";
      case "error":
        return "url(#arrow-error)";
      case "http":
        return "url(#arrow-http)";
      case "route":
        return "url(#arrow-route)";
      case "finally":
        return "url(#arrow-finally)";
      default:
        return "url(#arrow-default)";
    }
  }

  public renderFlowchart(
    layout: FlowchartLayoutResult,
    opts: {
      labelMode: LabelMode;
      selectedNodeId: string | null;
      cursorNodeId: string | null;
      highlightedNodeIds: Set<string>;
      highlightedEdgeIds: Set<string>;
      expandedCallNodeIds: Set<string>;
      sim: SimulationVisualState;
      preserveTransform: boolean;
    }
  ): void {
    this.contentWidth = Math.max(400, layout.width);
    this.contentHeight = Math.max(300, layout.height);
    this.viewportG.innerHTML = "";

    // Subtle background dot grid covering diagram bounds
    this.viewportG.appendChild(
      el("rect", {
        x: -1200,
        y: -1200,
        width: this.contentWidth + 2400,
        height: this.contentHeight + 2400,
        fill: "url(#flow-grid-dots)",
      })
    );

    const hasPathHighlight =
      opts.highlightedNodeIds.size > 0 || opts.sim.active;

    // 1. Inline-expanded group containers
    for (const grp of layout.groups) {
      this.viewportG.appendChild(this.buildGroupBox(grp));
    }

    // 2. Edges
    const edgesG = el("g", { class: "edges-layer" });
    for (const edge of layout.edges) {
      const isSimVisited = opts.sim.active && opts.sim.visitedEdgeIds.has(edge.id);
      const isSimChoice = opts.sim.active && opts.sim.availableEdgeIds.has(edge.id);
      const isPathHi = opts.highlightedEdgeIds.has(edge.id);
      const active = isSimVisited || isSimChoice || isPathHi;
      const dimmed = hasPathHighlight && !active;

      const eg = el("g", {
        class: `flow-edge${active ? " highlighted" : ""}${dimmed ? " dimmed" : ""}${
          isSimChoice ? " sim-choice interactive-edge" : ""
        }`,
      });

      const stroke = isSimVisited
        ? "#38bdf8"
        : isSimChoice
        ? "#facc15"
        : edgeColor(edge.kind);

      const pathEl = el("path", {
        d: edge.path,
        fill: "none",
        stroke,
        "stroke-width": isSimVisited || isSimChoice ? 2.8 : isPathHi ? 2.4 : 1.7,
        "stroke-dasharray":
          edge.kind === "error"
            ? "5 4"
            : edge.kind === "loop-back"
            ? "6 3"
            : "",
        "marker-end": this.markerIdForEdge(edge.kind, isSimVisited),
      });
      eg.appendChild(pathEl);

      if (isSimChoice) {
        // Wide invisible hit area so user can click a branch edge directly in Step-Through mode
        const hit = el("path", {
          d: edge.path,
          fill: "none",
          stroke: "transparent",
          "stroke-width": 16,
        });
        eg.appendChild(hit);
        eg.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this.callbacks.onSimChooseEdge(edge.id);
        });
      }

      if (edge.label) {
        const pillW = Math.max(36, edge.label.length * 6.8 + 14);
        eg.appendChild(
          el("rect", {
            x: edge.labelX - pillW / 2,
            y: edge.labelY - 10,
            width: pillW,
            height: 20,
            rx: 10,
            class: "edge-label-bg",
            stroke: isSimChoice ? "#facc15" : stroke,
          })
        );
        const lbl = el("text", {
          x: edge.labelX,
          y: edge.labelY + 3.5,
          "text-anchor": "middle",
          class: "edge-label-text",
          fill: isSimChoice ? "#fde047" : stroke,
        });
        lbl.textContent = edge.label;
        eg.appendChild(lbl);
      }

      edgesG.appendChild(eg);
    }
    this.viewportG.appendChild(edgesG);

    // 3. Nodes
    const nodesG = el("g", { class: "nodes-layer" });
    for (const pn of layout.nodes) {
      const node = pn.node;
      const isSelected = opts.selectedNodeId === node.id;
      const isCursor = opts.cursorNodeId === node.id;
      const isSimCurrent = opts.sim.active && opts.sim.currentNodeId === node.id;
      const isSimVisited = opts.sim.active && opts.sim.visitedNodeIds.has(node.id);
      const isHi = opts.highlightedNodeIds.has(node.id);
      const dimmed =
        hasPathHighlight && !isSelected && !isHi && !isSimCurrent && !isSimVisited;

      const ng = this.buildCfgNodeSvg(pn, {
        labelMode: opts.labelMode,
        isSelected,
        isCursor,
        isSimCurrent,
        isSimVisited,
        dimmed,
        isExpanded: opts.expandedCallNodeIds.has(node.id),
      });
      nodesG.appendChild(ng);
    }
    this.viewportG.appendChild(nodesG);

    if (!opts.preserveTransform) {
      this.fitToView();
    } else {
      this.applyTransform();
    }
  }

  private buildGroupBox(grp: GroupBox): SVGGElement {
    const g = el("g", { class: "flow-group-box" });
    g.appendChild(
      el("rect", {
        x: grp.x,
        y: grp.y,
        width: grp.width,
        height: grp.height,
        rx: 12,
        class: "group-box-rect",
      })
    );
    const title = el("text", {
      x: grp.x + 12,
      y: grp.y + 18,
      class: "group-box-title",
    });
    title.textContent = grp.title;
    g.appendChild(title);

    if (grp.sourceCallNodeId) {
      const btn = el("g", { class: "interactive-action" });
      btn.appendChild(
        el("rect", {
          x: grp.x + grp.width - 28,
          y: grp.y + 5,
          width: 20,
          height: 18,
          rx: 5,
          class: "node-action-pill",
        })
      );
      const txt = el("text", {
        x: grp.x + grp.width - 18,
        y: grp.y + 17.5,
        "text-anchor": "middle",
        class: "node-action-text",
      });
      txt.textContent = "−";
      btn.appendChild(txt);
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.callbacks.onToggleInlineExpand(grp.sourceCallNodeId!);
      });
      g.appendChild(btn);
    }
    return g;
  }

  private buildCfgNodeSvg(
    pn: PositionedCfgNode,
    state: {
      labelMode: LabelMode;
      isSelected: boolean;
      isCursor: boolean;
      isSimCurrent: boolean;
      isSimVisited: boolean;
      dimmed: boolean;
      isExpanded: boolean;
    }
  ): SVGGElement {
    const { node, x, y, width, height } = pn;
    const accent = nodeAccentColor(node);
    const left = x - width / 2;
    const top = y - height / 2;

    const classes = ["flow-node", "interactive-node", `kind-${node.kind}`];
    if (state.isSelected) classes.push("selected");
    if (state.isCursor) classes.push("cursor-active");
    if (state.isSimCurrent) classes.push("sim-current");
    if (state.isSimVisited) classes.push("sim-visited");
    if (state.dimmed) classes.push("dimmed");
    if (node.isUnreachable) classes.push("unreachable");

    const g = el("g", { class: classes.join(" "), "data-node-id": node.id });

    // Glow halo for active cursor or Step-Through token
    if (state.isSimCurrent || state.isCursor) {
      const haloStroke = state.isSimCurrent ? "#38bdf8" : "#facc15";
      g.appendChild(
        el("rect", {
          x: left - 5,
          y: top - 5,
          width: width + 10,
          height: height + 10,
          rx: node.kind === "start" || node.kind === "end" ? height / 2 + 5 : 14,
          fill: "none",
          stroke: haloStroke,
          "stroke-width": 2.4,
          class: "pulse-ring",
          filter: "url(#flow-glow)",
        })
      );
    }

    // Shape per node kind
    if (node.kind === "start" || node.kind === "end") {
      g.appendChild(
        el("rect", {
          x: left,
          y: top,
          width,
          height,
          rx: height / 2,
          class: "node-shape",
          stroke: accent,
        })
      );
    } else if (node.kind === "decision") {
      const pts = [
        `${x},${top}`,
        `${left + width},${y}`,
        `${x},${top + height}`,
        `${left},${y}`,
      ].join(" ");
      g.appendChild(
        el("polygon", {
          points: pts,
          class: "node-shape",
          stroke: accent,
        })
      );
    } else if (node.kind === "loop") {
      const cut = 18;
      const pts = [
        `${left + cut},${top}`,
        `${left + width - cut},${top}`,
        `${left + width},${y}`,
        `${left + width - cut},${top + height}`,
        `${left + cut},${top + height}`,
        `${left},${y}`,
      ].join(" ");
      g.appendChild(
        el("polygon", {
          points: pts,
          class: "node-shape",
          stroke: accent,
        })
      );
    } else {
      g.appendChild(
        el("rect", {
          x: left,
          y: top,
          width,
          height,
          rx: 10,
          class: "node-shape",
          stroke: state.isSelected ? "#38bdf8" : accent,
        })
      );
      // Colored left accent stripe
      g.appendChild(
        el("rect", {
          x: left + 1,
          y: top + 8,
          width: 4,
          height: height - 16,
          rx: 2,
          fill: accent,
        })
      );
    }

    // Labels
    const primaryLabel =
      state.labelMode === "code" ? node.codeLabel : node.semanticLabel;

    if (node.kind === "start" || node.kind === "end") {
      const t = el("text", {
        x,
        y: y + 4,
        "text-anchor": "middle",
        class: "node-title",
      });
      t.textContent = truncate(primaryLabel, 24);
      g.appendChild(t);
    } else if (node.kind === "decision") {
      const badge = el("text", {
        x,
        y: y - 10,
        "text-anchor": "middle",
        class: "node-badge",
        fill: accent,
      });
      badge.textContent = node.badge;
      g.appendChild(badge);

      const t = el("text", {
        x,
        y: y + 9,
        "text-anchor": "middle",
        class: "node-title",
      });
      t.textContent = truncate(primaryLabel, 22);
      g.appendChild(t);
    } else {
      const badgeW = Math.min(110, node.badge.length * 6.4 + 12);
      const badgeX = node.kind === "loop" ? left + 22 : left + 14;
      g.appendChild(
        el("rect", {
          x: badgeX,
          y: top + 9,
          width: badgeW,
          height: 17,
          rx: 4,
          fill: `${accent}24`,
        })
      );
      const badge = el("text", {
        x: badgeX + 6,
        y: top + 20.5,
        class: "node-badge",
        fill: accent,
      });
      badge.textContent = truncate(node.badge, 15);
      g.appendChild(badge);

      // Line indicator
      const lineTxt = el("text", {
        x: left + width - (node.targetFunctionId ? 54 : 12),
        y: top + 20,
        "text-anchor": "end",
        class: "node-meta",
      });
      lineTxt.textContent = `L${node.line}`;
      g.appendChild(lineTxt);

      const mainTxt = el("text", {
        x: node.kind === "loop" ? left + 22 : left + 14,
        y: top + 43,
        class: "node-title",
      });
      mainTxt.textContent = truncate(primaryLabel, 30);
      g.appendChild(mainTxt);
    }

    // Warning dot if diagnostic attached
    if (node.hasWarning) {
      g.appendChild(
        el("circle", {
          cx: left + width - 6,
          cy: top + 6,
          r: 6,
          fill: "#f59e0b",
          stroke: "#14161b",
          "stroke-width": 1.5,
        })
      );
      const bang = el("text", {
        x: left + width - 6,
        y: top + 9.5,
        "text-anchor": "middle",
        class: "warn-bang",
      });
      bang.textContent = "!";
      g.appendChild(bang);
    }

    // Interactive Inline-Expand (+) and Drill-Down (↗) buttons on call nodes
    if (node.targetFunctionId) {
      const expandBtn = el("g", { class: "interactive-action" });
      expandBtn.appendChild(
        el("rect", {
          x: left + width - 48,
          y: top + 8,
          width: 19,
          height: 18,
          rx: 4,
          class: "node-action-pill",
        })
      );
      const et = el("text", {
        x: left + width - 38.5,
        y: top + 20.5,
        "text-anchor": "middle",
        class: "node-action-text",
      });
      et.textContent = state.isExpanded ? "−" : "+";
      expandBtn.appendChild(et);
      expandBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.callbacks.onToggleInlineExpand(node.id);
      });
      g.appendChild(expandBtn);

      const drillBtn = el("g", { class: "interactive-action" });
      drillBtn.appendChild(
        el("rect", {
          x: left + width - 25,
          y: top + 8,
          width: 19,
          height: 18,
          rx: 4,
          class: "node-action-pill accent",
        })
      );
      const dt = el("text", {
        x: left + width - 15.5,
        y: top + 20.5,
        "text-anchor": "middle",
        class: "node-action-text",
      });
      dt.textContent = "↗";
      drillBtn.appendChild(dt);
      drillBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.callbacks.onDrillDownFunction(node.targetFunctionId!);
      });
      g.appendChild(drillBtn);
    }

    // Events
    g.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.callbacks.onSelectCfgNode(node, ev.metaKey || ev.ctrlKey);
    });
    g.addEventListener("dblclick", (ev) => {
      ev.stopPropagation();
      if (node.targetFunctionId) {
        this.callbacks.onDrillDownFunction(node.targetFunctionId);
      } else {
        this.callbacks.onSelectCfgNode(node, true);
      }
    });
    g.addEventListener("mouseenter", (ev) => {
      const tip = `
        <div class="tip-head"><span class="tip-badge" style="color:${accent}">${escHtml(
          node.badge
        )}</span><span>Line ${node.line}${
        node.endLine > node.line ? `–${node.endLine}` : ""
      }</span></div>
        <pre class="tip-code">${escHtml(truncate(node.fullCode, 280))}</pre>
        ${
          node.warningMessage
            ? `<div class="tip-warn">⚠ ${escHtml(node.warningMessage)}</div>`
            : ""
        }
        ${
          node.targetFunctionName
            ? `<div class="tip-hint">Double-click or ↗ to drill into <b>${escHtml(
                node.targetFunctionName
              )}()</b> · Click + to expand inline</div>`
            : `<div class="tip-hint">Click to inspect · Double-click / Cmd+Click to jump to line</div>`
        }
      `;
      this.callbacks.onHoverTooltip(tip, ev.clientX, ev.clientY);
    });
    g.addEventListener("mousemove", (ev) => {
      this.callbacks.onHoverTooltip(null, ev.clientX, ev.clientY);
    });
    g.addEventListener("mouseleave", () => {
      this.callbacks.onHoverTooltip("", 0, 0);
    });

    return g;
  }

  public renderSwimlane(
    layout: SwimlaneLayoutResult,
    opts: {
      labelMode: LabelMode;
      selectedStepId: string | null;
      expandedStepIds: Set<string>;
      preserveTransform: boolean;
    }
  ): void {
    this.contentWidth = Math.max(500, layout.width);
    this.contentHeight = Math.max(320, layout.height);
    this.viewportG.innerHTML = "";

    this.viewportG.appendChild(
      el("rect", {
        x: -1200,
        y: -1200,
        width: this.contentWidth + 2400,
        height: this.contentHeight + 2400,
        fill: "url(#flow-grid-dots)",
      })
    );

    // 1. Swimlane Bands
    for (const lane of layout.lanes) {
      const color = LAYER_COLORS[lane.layer];
      const lg = el("g", { class: "swimlane-band" });
      lg.appendChild(
        el("rect", {
          x: lane.x,
          y: lane.y,
          width: lane.width,
          height: lane.height,
          rx: 14,
          fill: `${color}0d`,
          stroke: `${color}3a`,
          "stroke-width": 1.2,
        })
      );
      // Header bar
      lg.appendChild(
        el("rect", {
          x: lane.x,
          y: lane.y,
          width: lane.width,
          height: 36,
          rx: 14,
          fill: `${color}1e`,
        })
      );
      lg.appendChild(
        el("circle", {
          cx: lane.x + 18,
          cy: lane.y + 18,
          r: 4.5,
          fill: color,
        })
      );
      const t = el("text", {
        x: lane.x + 30,
        y: lane.y + 22,
        class: "swimlane-header-text",
        fill: color,
      });
      t.textContent = lane.title;
      lg.appendChild(t);
      this.viewportG.appendChild(lg);
    }

    // 2. Inline-expanded CFG containers inside Swimlane
    for (const box of layout.inlineBoxes) {
      this.viewportG.appendChild(this.buildGroupBox(box));
    }
    for (const ie of layout.inlineEdges) {
      this.viewportG.appendChild(
        el("path", {
          d: ie.path,
          fill: "none",
          stroke: edgeColor(ie.kind),
          "stroke-width": 1.4,
          "marker-end": this.markerIdForEdge(ie.kind, false),
        })
      );
    }
    for (const inode of layout.inlineNodes) {
      const g = this.buildCfgNodeSvg(inode, {
        labelMode: opts.labelMode,
        isSelected: false,
        isCursor: false,
        isSimCurrent: false,
        isSimVisited: false,
        dimmed: false,
        isExpanded: false,
      });
      this.viewportG.appendChild(g);
    }

    // 3. Swimlane Edges
    for (const edge of layout.edges) {
      const stroke = edgeColor(edge.kind);
      const eg = el("g", { class: "flow-edge" });
      eg.appendChild(
        el("path", {
          d: edge.path,
          fill: "none",
          stroke,
          "stroke-width": 2,
          "stroke-dasharray": edge.kind === "proxy" ? "5 3" : "",
          "marker-end": this.markerIdForEdge(edge.kind, false),
        })
      );
      if (edge.label) {
        const pillW = Math.max(44, Math.min(180, edge.label.length * 6.4 + 14));
        eg.appendChild(
          el("rect", {
            x: edge.labelX - pillW / 2,
            y: edge.labelY - 10,
            width: pillW,
            height: 20,
            rx: 10,
            class: "edge-label-bg",
            stroke,
          })
        );
        const lt = el("text", {
          x: edge.labelX,
          y: edge.labelY + 3.5,
          "text-anchor": "middle",
          class: "edge-label-text",
          fill: stroke,
        });
        lt.textContent = truncate(edge.label, 26);
        eg.appendChild(lt);
      }
      this.viewportG.appendChild(eg);
    }

    // 4. Swimlane Step Cards
    for (const ps of layout.steps) {
      const step = ps.step;
      const color = step.isStub ? "#f59e0b" : LAYER_COLORS[step.layer];
      const left = ps.x - ps.width / 2;
      const top = ps.y - ps.height / 2;
      const isSelected = opts.selectedStepId === step.id;
      const isExpanded = opts.expandedStepIds.has(step.id);

      const g = el("g", {
        class: `flow-node interactive-node swimlane-card${isSelected ? " selected" : ""}`,
      });
      g.appendChild(
        el("rect", {
          x: left,
          y: top,
          width: ps.width,
          height: ps.height,
          rx: 11,
          class: "node-shape",
          stroke: isSelected ? "#38bdf8" : color,
        })
      );
      g.appendChild(
        el("rect", {
          x: left + 1,
          y: top + 10,
          width: 4,
          height: ps.height - 20,
          rx: 2,
          fill: color,
        })
      );

      const badgeW = Math.min(115, step.badge.length * 6.4 + 12);
      g.appendChild(
        el("rect", {
          x: left + 14,
          y: top + 9,
          width: badgeW,
          height: 17,
          rx: 4,
          fill: `${color}26`,
        })
      );
      const bTxt = el("text", {
        x: left + 20,
        y: top + 20.5,
        class: "node-badge",
        fill: color,
      });
      bTxt.textContent = truncate(step.badge, 16);
      g.appendChild(bTxt);

      const title = el("text", {
        x: left + 14,
        y: top + 43,
        class: "node-title",
      });
      title.textContent = truncate(
        opts.labelMode === "code" ? step.codeLabel : step.title,
        30
      );
      g.appendChild(title);

      const sub = el("text", {
        x: left + 14,
        y: top + 60,
        class: "node-meta",
      });
      const metaBits = [step.moduleLabel];
      if (step.branchSummary) metaBits.push(step.branchSummary);
      if (step.complexity && step.complexity > 1) metaBits.push(`CC ${step.complexity}`);
      sub.textContent = truncate(metaBits.join(" · "), 36);
      g.appendChild(sub);

      // Expand inline (+) & Drill Down (↗) buttons if step backs onto a FunctionFlow
      if (step.functionId) {
        const expBtn = el("g", { class: "interactive-action" });
        expBtn.appendChild(
          el("rect", {
            x: left + ps.width - 48,
            y: top + 8,
            width: 19,
            height: 18,
            rx: 4,
            class: "node-action-pill",
          })
        );
        const et = el("text", {
          x: left + ps.width - 38.5,
          y: top + 20.5,
          "text-anchor": "middle",
          class: "node-action-text",
        });
        et.textContent = isExpanded ? "−" : "+";
        expBtn.appendChild(et);
        expBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this.callbacks.onToggleInlineExpand(step.id);
        });
        g.appendChild(expBtn);

        const drillBtn = el("g", { class: "interactive-action" });
        drillBtn.appendChild(
          el("rect", {
            x: left + ps.width - 25,
            y: top + 8,
            width: 19,
            height: 18,
            rx: 4,
            class: "node-action-pill accent",
          })
        );
        const dt = el("text", {
          x: left + ps.width - 15.5,
          y: top + 20.5,
          "text-anchor": "middle",
          class: "node-action-text",
        });
        dt.textContent = "↗";
        drillBtn.appendChild(dt);
        drillBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this.callbacks.onDrillDownFunction(step.functionId!);
        });
        g.appendChild(drillBtn);
      }

      g.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.callbacks.onSelectSwimlaneStep(step, ev.metaKey || ev.ctrlKey);
      });
      g.addEventListener("dblclick", (ev) => {
        ev.stopPropagation();
        if (step.functionId) {
          this.callbacks.onDrillDownFunction(step.functionId);
        } else {
          this.callbacks.onSelectSwimlaneStep(step, true);
        }
      });

      this.viewportG.appendChild(g);
    }

    if (!opts.preserveTransform) {
      this.fitToView();
    } else {
      this.applyTransform();
    }
  }

  public renderSequence(
    layout: SequenceLayoutResult,
    opts: {
      selectedMessageId: string | null;
      preserveTransform: boolean;
    }
  ): void {
    this.contentWidth = Math.max(520, layout.width);
    this.contentHeight = Math.max(360, layout.height);
    this.viewportG.innerHTML = "";

    this.viewportG.appendChild(
      el("rect", {
        x: -1200,
        y: -1200,
        width: this.contentWidth + 2400,
        height: this.contentHeight + 2400,
        fill: "url(#flow-grid-dots)",
      })
    );

    // 1. Lifelines & Participant headers/footers
    for (const pp of layout.participants) {
      const color = LAYER_COLORS[pp.participant.layer];
      const pg = el("g", { class: "seq-participant" });

      // Dashed vertical lifeline
      pg.appendChild(
        el("line", {
          x1: pp.x,
          y1: pp.lifelineTop,
          x2: pp.x,
          y2: pp.lifelineBottom,
          stroke: `${color}55`,
          "stroke-width": 1.6,
          "stroke-dasharray": "6 5",
        })
      );

      // Header box
      const drawActorCard = (centerY: number) => {
        const left = pp.x - pp.width / 2;
        const top = centerY - pp.height / 2;
        pg.appendChild(
          el("rect", {
            x: left,
            y: top,
            width: pp.width,
            height: pp.height,
            rx: 10,
            class: "node-shape",
            stroke: color,
          })
        );
        pg.appendChild(
          el("rect", {
            x: left,
            y: top,
            width: pp.width,
            height: 4,
            rx: 2,
            fill: color,
          })
        );
        const t = el("text", {
          x: pp.x,
          y: top + 24,
          "text-anchor": "middle",
          class: "node-title",
        });
        t.textContent = truncate(pp.participant.label, 21);
        pg.appendChild(t);

        const sub = el("text", {
          x: pp.x,
          y: top + 40,
          "text-anchor": "middle",
          class: "node-meta",
        });
        sub.textContent = truncate(pp.participant.sublabel, 24);
        pg.appendChild(sub);
      };

      drawActorCard(pp.y);
      drawActorCard(pp.lifelineBottom + pp.height / 2);

      this.viewportG.appendChild(pg);
    }

    // 2. Sequence Messages
    for (const pm of layout.messages) {
      const m = pm.message;
      const isSelected = opts.selectedMessageId === m.id;
      const isReturn = m.kind === "return";
      const color = isSelected
        ? "#38bdf8"
        : m.kind === "http"
        ? "#38bdf8"
        : m.kind === "proxy"
        ? "#f59e0b"
        : m.kind === "sql"
        ? "#10b981"
        : m.kind === "error"
        ? "#f43f5e"
        : isReturn
        ? "#94a3b8"
        : "#a855f7";

      const mg = el("g", {
        class: `seq-message interactive-node${isSelected ? " selected" : ""}`,
      });

      if (pm.isSelf) {
        const d = `M ${pm.fromX} ${pm.y} L ${pm.fromX + 46} ${pm.y} L ${pm.fromX + 46} ${
          pm.y + 24
        } L ${pm.fromX + 4} ${pm.y + 24}`;
        mg.appendChild(
          el("path", {
            d,
            fill: "none",
            stroke: color,
            "stroke-width": isSelected ? 2.6 : 1.8,
            "marker-end": this.markerIdForEdge(m.kind, isSelected),
          })
        );
      } else {
        const dir = pm.toX > pm.fromX ? 1 : -1;
        const x1 = pm.fromX + dir * 4;
        const x2 = pm.toX - dir * 6;
        mg.appendChild(
          el("line", {
            x1,
            y1: pm.y,
            x2,
            y2: pm.y,
            stroke: color,
            "stroke-width": isSelected ? 2.6 : 1.9,
            "stroke-dasharray": isReturn ? "5 4" : "",
            "marker-end": this.markerIdForEdge(m.kind, isSelected),
          })
        );
        // Wide hit area
        mg.appendChild(
          el("line", {
            x1,
            y1: pm.y,
            x2,
            y2: pm.y,
            stroke: "transparent",
            "stroke-width": 18,
          })
        );
      }

      const midX = pm.isSelf ? pm.fromX + 78 : (pm.fromX + pm.toX) / 2;
      // Number circle
      mg.appendChild(
        el("circle", {
          cx: pm.fromX,
          cy: pm.y,
          r: 9,
          fill: color,
        })
      );
      const num = el("text", {
        x: pm.fromX,
        y: pm.y + 3.5,
        "text-anchor": "middle",
        class: "seq-order-num",
      });
      num.textContent = String(m.order);
      mg.appendChild(num);

      // Message label pill
      const textStr = m.badge ? `[${m.badge}] ${m.label}` : m.label;
      const pillW = Math.min(240, Math.max(70, textStr.length * 6.5 + 18));
      mg.appendChild(
        el("rect", {
          x: midX - pillW / 2,
          y: pm.y - 24,
          width: pillW,
          height: 20,
          rx: 10,
          class: "edge-label-bg",
          stroke: color,
        })
      );
      const lbl = el("text", {
        x: midX,
        y: pm.y - 10.5,
        "text-anchor": "middle",
        class: "edge-label-text",
        fill: color,
      });
      lbl.textContent = truncate(textStr, 36);
      mg.appendChild(lbl);

      mg.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.callbacks.onSelectSequenceMessage(m, ev.metaKey || ev.ctrlKey);
      });
      mg.addEventListener("dblclick", (ev) => {
        ev.stopPropagation();
        if (m.functionId) {
          this.callbacks.onDrillDownFunction(m.functionId);
        } else {
          this.callbacks.onSelectSequenceMessage(m, true);
        }
      });

      this.viewportG.appendChild(mg);
    }

    if (!opts.preserveTransform) {
      this.fitToView();
    } else {
      this.applyTransform();
    }
  }
}
