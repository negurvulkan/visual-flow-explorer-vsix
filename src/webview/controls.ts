import type {
  DetailLevel,
  FlowProject,
  LabelMode,
  LayoutDirection,
  ViewMode,
} from "../shared/flowTypes";

export interface BreadcrumbItem {
  label: string;
  viewMode: ViewMode;
  functionId?: string;
  flowId?: string;
}

export interface SimChoice {
  edgeId: string;
  label: string;
  targetLabel: string;
  kind: string;
}

export interface HudState {
  project: FlowProject | null;
  viewMode: ViewMode;
  selectedFunctionId: string | null;
  selectedFlowId: string | null;
  detailLevel: DetailLevel;
  labelMode: LabelMode;
  direction: LayoutDirection;
  autoFollow: boolean;
  breadcrumbs: BreadcrumbItem[];
  inspectorOpen: boolean;
  simActive: boolean;
  simCurrentLabel: string;
  simCanBack: boolean;
  simChoices: SimChoice[];
  simFinished: boolean;
  statsSummary: string;
}

export interface HudHandlers {
  onViewModeChange: (mode: ViewMode) => void;
  onSelectFunction: (functionId: string) => void;
  onSelectFlow: (flowId: string) => void;
  onDetailChange: (detail: DetailLevel) => void;
  onLabelModeChange: (mode: LabelMode) => void;
  onDirectionToggle: () => void;
  onAutoFollowToggle: () => void;
  onBreadcrumbClick: (index: number) => void;
  onToggleSim: () => void;
  onSimBack: () => void;
  onSimStep: (edgeId?: string) => void;
  onSimReset: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitView: () => void;
  onRefresh: () => void;
  onExport: (format: "svg" | "png" | "mermaid") => void;
  onToggleInspector: () => void;
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderHud(
  topHost: HTMLElement,
  bottomLeftHost: HTMLElement,
  bottomRightHost: HTMLElement,
  state: HudState,
  handlers: HudHandlers
): void {
  const project = state.project;

  // Build dropdown options depending on active ViewMode
  let pickerOptions = "";
  if (project) {
    if (state.viewMode === "flowchart") {
      for (const id of project.functionOrder) {
        const fn = project.functions[id];
        if (!fn) continue;
        const selected = id === state.selectedFunctionId ? " selected" : "";
        pickerOptions += `<option value="${esc(id)}"${selected}>${esc(
          fn.qualifiedName
        )} (${esc(fn.relativePath)}:${fn.startLine})</option>`;
      }
    } else {
      const flows = Object.values(project.endToEndFlows);
      // Prioritize HTTP routes & UI handlers first
      const rank = (k: string) =>
        k === "http-route"
          ? 0
          : k === "ui-handler"
          ? 1
          : k === "api-client"
          ? 2
          : k === "react-effect"
          ? 3
          : 4;
      flows.sort(
        (a, b) =>
          rank(a.entryKind) - rank(b.entryKind) ||
          b.steps.length - a.steps.length ||
          a.title.localeCompare(b.title)
      );
      for (const fl of flows) {
        const selected = fl.id === state.selectedFlowId ? " selected" : "";
        pickerOptions += `<option value="${esc(fl.id)}"${selected}>${esc(
          fl.title
        )} · ${fl.steps.length} steps (${esc(fl.subtitle)})</option>`;
      }
    }
  }

  const crumbHtml =
    state.breadcrumbs.length > 1
      ? `<div class="hud-card breadcrumb-bar">
          ${state.breadcrumbs
            .map((c, idx) => {
              const isLast = idx === state.breadcrumbs.length - 1;
              return `<button class="crumb-btn${isLast ? " active" : ""}" data-crumb="${idx}">${esc(
                c.label
              )}</button>${isLast ? "" : '<span class="crumb-sep">›</span>'}`;
            })
            .join("")}
        </div>`
      : "";

  const simBarHtml =
    state.simActive && state.viewMode === "flowchart"
      ? `<div class="hud-card sim-bar">
          <span class="sim-pill">STEP-THROUGH</span>
          <span class="sim-status">${esc(state.simCurrentLabel)}</span>
          <div class="sim-actions">
            <button class="hud-btn" id="btn-sim-back" ${
              state.simCanBack ? "" : "disabled"
            }>← Back</button>
            ${
              state.simFinished
                ? `<span class="sim-done">Reached End</span>`
                : state.simChoices.length === 1
                ? `<button class="hud-btn primary" id="btn-sim-next" data-edge="${esc(
                    state.simChoices[0].edgeId
                  )}">Next Step →</button>`
                : state.simChoices
                    .map(
                      (ch) =>
                        `<button class="hud-btn branch-${esc(
                          ch.kind
                        )}" data-sim-edge="${esc(ch.edgeId)}" title="${esc(
                          ch.targetLabel
                        )}">Take: ${esc(ch.label)}</button>`
                    )
                    .join("")
            }
            <button class="hud-btn" id="btn-sim-reset">Reset</button>
            <button class="hud-btn" id="btn-sim-exit">Exit</button>
          </div>
        </div>`
      : "";

  topHost.innerHTML = `
    <div class="hud-card toolbar-main">
      <div class="segmented" role="tablist">
        <button class="seg-btn${
          state.viewMode === "flowchart" ? " active" : ""
        }" data-view="flowchart" title="Function Control-Flow Chart">Flowchart</button>
        <button class="seg-btn${
          state.viewMode === "swimlane" ? " active" : ""
        }" data-view="swimlane" title="End-to-End Swimlane Flow">Swimlane E2E</button>
        <button class="seg-btn${
          state.viewMode === "sequence" ? " active" : ""
        }" data-view="sequence" title="UML Sequence Diagram">Sequence</button>
      </div>

      <select id="flow-picker" class="flow-picker" aria-label="Select flow">
        ${pickerOptions || '<option value="">No flows analyzed yet</option>'}
      </select>

      ${
        state.viewMode === "flowchart"
          ? `<div class="segmented compact-seg" title="Node Detail Level">
              <button class="seg-btn${
                state.detailLevel === "compact" ? " active" : ""
              }" data-detail="compact">Compact</button>
              <button class="seg-btn${
                state.detailLevel === "smart" ? " active" : ""
              }" data-detail="smart">Smart</button>
              <button class="seg-btn${
                state.detailLevel === "detailed" ? " active" : ""
              }" data-detail="detailed">Lines</button>
            </div>`
          : ""
      }

      ${
        state.viewMode !== "sequence"
          ? `<button class="hud-btn" id="btn-label-mode" title="Toggle Semantic Badges vs Raw Code">${
              state.labelMode === "semantic" ? "Semantic" : "Raw Code"
            }</button>
            <button class="hud-btn" id="btn-direction" title="Toggle Top-Down / Left-Right Layout">${
              state.direction === "TD" ? "↓ TD" : "→ LR"
            }</button>`
          : ""
      }

      ${
        state.viewMode === "flowchart"
          ? `<button class="hud-btn${
              state.simActive ? " active-accent" : ""
            }" id="btn-toggle-sim" title="Interactive Step-Through Branch Simulation">${
              state.simActive ? "■ Stop Sim" : "▶ Step-Through"
            }</button>
            <button class="hud-btn${
              state.autoFollow ? " active-soft" : ""
            }" id="btn-auto-follow" title="Follow Active Editor Cursor">Follow: ${
              state.autoFollow ? "ON" : "OFF"
            }</button>`
          : ""
      }
    </div>
    ${crumbHtml}
    ${simBarHtml}
  `;

  bottomLeftHost.innerHTML = `
    <div class="hud-card legend-card">
      <div class="legend-items">
        <span class="leg"><i style="background:#10b981"></i>Start / SQL</span>
        <span class="leg"><i style="background:#f59e0b"></i>Decision / Proxy</span>
        <span class="leg"><i style="background:#06b6d4"></i>Loop</span>
        <span class="leg"><i style="background:#a855f7"></i>Call / Backend</span>
        <span class="leg"><i style="background:#38bdf8"></i>HTTP / Frontend</span>
        <span class="leg"><i style="background:#f43f5e"></i>Error / Catch</span>
      </div>
      <div class="legend-stats">${esc(state.statsSummary)}</div>
    </div>
  `;

  bottomRightHost.innerHTML = `
    <div class="hud-card controls-right">
      <button class="hud-btn" id="btn-zoom-out" title="Zoom Out">−</button>
      <button class="hud-btn" id="btn-fit" title="Fit Diagram to View">Fit</button>
      <button class="hud-btn" id="btn-zoom-in" title="Zoom In">+</button>
      <span class="divider"></span>
      <button class="hud-btn" id="btn-export-svg" title="Export SVG">SVG</button>
      <button class="hud-btn" id="btn-export-png" title="Export PNG">PNG</button>
      <button class="hud-btn" id="btn-export-mmd" title="Export Mermaid">Mermaid</button>
      <span class="divider"></span>
      <button class="hud-btn" id="btn-refresh" title="Refresh Static Analysis">↻</button>
      <button class="hud-btn${
        state.inspectorOpen ? " active-soft" : ""
      }" id="btn-inspector" title="Toggle Inspector Panel">Inspector</button>
    </div>
  `;

  // Bind events
  topHost.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      handlers.onViewModeChange(btn.dataset.view as ViewMode);
    });
  });

  topHost.querySelectorAll<HTMLButtonElement>("[data-detail]").forEach((btn) => {
    btn.addEventListener("click", () => {
      handlers.onDetailChange(btn.dataset.detail as DetailLevel);
    });
  });

  const picker = topHost.querySelector<HTMLSelectElement>("#flow-picker");
  picker?.addEventListener("change", () => {
    if (!picker.value) return;
    if (state.viewMode === "flowchart") {
      handlers.onSelectFunction(picker.value);
    } else {
      handlers.onSelectFlow(picker.value);
    }
  });

  topHost
    .querySelector<HTMLButtonElement>("#btn-label-mode")
    ?.addEventListener("click", () => {
      handlers.onLabelModeChange(
        state.labelMode === "semantic" ? "code" : "semantic"
      );
    });

  topHost
    .querySelector<HTMLButtonElement>("#btn-direction")
    ?.addEventListener("click", handlers.onDirectionToggle);

  topHost
    .querySelector<HTMLButtonElement>("#btn-auto-follow")
    ?.addEventListener("click", handlers.onAutoFollowToggle);

  topHost
    .querySelector<HTMLButtonElement>("#btn-toggle-sim")
    ?.addEventListener("click", handlers.onToggleSim);

  topHost.querySelectorAll<HTMLButtonElement>("[data-crumb]").forEach((btn) => {
    btn.addEventListener("click", () => {
      handlers.onBreadcrumbClick(Number(btn.dataset.crumb));
    });
  });

  topHost
    .querySelector<HTMLButtonElement>("#btn-sim-back")
    ?.addEventListener("click", handlers.onSimBack);
  topHost
    .querySelector<HTMLButtonElement>("#btn-sim-next")
    ?.addEventListener("click", (e) => {
      const edgeId = (e.currentTarget as HTMLButtonElement).dataset.edge;
      handlers.onSimStep(edgeId);
    });
  topHost
    .querySelectorAll<HTMLButtonElement>("[data-sim-edge]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        handlers.onSimStep(btn.dataset.simEdge);
      });
    });
  topHost
    .querySelector<HTMLButtonElement>("#btn-sim-reset")
    ?.addEventListener("click", handlers.onSimReset);
  topHost
    .querySelector<HTMLButtonElement>("#btn-sim-exit")
    ?.addEventListener("click", handlers.onToggleSim);

  bottomRightHost
    .querySelector("#btn-zoom-out")
    ?.addEventListener("click", handlers.onZoomOut);
  bottomRightHost
    .querySelector("#btn-fit")
    ?.addEventListener("click", handlers.onFitView);
  bottomRightHost
    .querySelector("#btn-zoom-in")
    ?.addEventListener("click", handlers.onZoomIn);
  bottomRightHost
    .querySelector("#btn-export-svg")
    ?.addEventListener("click", () => handlers.onExport("svg"));
  bottomRightHost
    .querySelector("#btn-export-png")
    ?.addEventListener("click", () => handlers.onExport("png"));
  bottomRightHost
    .querySelector("#btn-export-mmd")
    ?.addEventListener("click", () => handlers.onExport("mermaid"));
  bottomRightHost
    .querySelector("#btn-refresh")
    ?.addEventListener("click", handlers.onRefresh);
  bottomRightHost
    .querySelector("#btn-inspector")
    ?.addEventListener("click", handlers.onToggleInspector);
}
