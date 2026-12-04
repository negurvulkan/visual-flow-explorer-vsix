import type {
  CfgNode,
  EndToEndFlow,
  FlowDiagnostic,
  FlowProject,
  FunctionFlow,
  SequenceMessage,
  SwimlaneStep,
} from "../shared/flowTypes";

export type InspectorSelection =
  | { kind: "cfg-node"; fn: FunctionFlow; node: CfgNode }
  | { kind: "function"; fn: FunctionFlow }
  | { kind: "swimlane-step"; flow: EndToEndFlow; step: SwimlaneStep }
  | { kind: "seq-message"; flow: EndToEndFlow; message: SequenceMessage }
  | { kind: "flow"; flow: EndToEndFlow }
  | null;

export interface InspectorCallbacks {
  onClose: () => void;
  onOpenLocation: (filePath: string, line: number, endLine?: number) => void;
  onDrillDownFunction: (functionId: string) => void;
  onToggleInlineExpand: (nodeId: string) => void;
  onOpenEndToEnd: (flowId: string, mode: "swimlane" | "sequence") => void;
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderDiagnosticsSection(
  diagnostics: FlowDiagnostic[]
): string {
  if (diagnostics.length === 0) {
    return `<div class="ins-section">
      <h4>Flow Diagnostics</h4>
      <div class="ins-empty">No issues detected in this flow.</div>
    </div>`;
  }
  return `<div class="ins-section">
    <h4>Flow Diagnostics (${diagnostics.length})</h4>
    <div class="ins-list">
      ${diagnostics
        .map(
          (d) => `
        <button class="ins-diag ${d.severity}" data-open-file="${esc(
            d.location.filePath
          )}" data-open-line="${d.location.line}" data-open-end="${d.location.endLine}">
          <div class="ins-diag-title">${esc(d.title)}</div>
          <div class="ins-diag-msg">${esc(d.message)}</div>
        </button>`
        )
        .join("")}
    </div>
  </div>`;
}

export function renderInspector(
  host: HTMLElement,
  open: boolean,
  project: FlowProject | null,
  selection: InspectorSelection,
  expandedIds: Set<string>,
  callbacks: InspectorCallbacks
): void {
  if (!open || !project) {
    host.classList.add("collapsed");
    host.innerHTML = "";
    return;
  }

  host.classList.remove("collapsed");

  let bodyHtml = `<div class="ins-empty">Click any node, step, or message to inspect code, branches, and call targets.</div>`;

  if (selection?.kind === "cfg-node") {
    const { fn, node } = selection;
    const diags = project.diagnostics.filter(
      (d) => d.functionId === fn.id && (!d.nodeId || d.nodeId === node.id)
    );
    const isExpanded = expandedIds.has(node.id);

    bodyHtml = `
      <div class="ins-header-meta">
        <span class="ins-badge">${esc(node.badge)}</span>
        <span class="ins-file">${esc(fn.relativePath)}:${node.line}${
          node.endLine > node.line ? `–${node.endLine}` : ""
        }</span>
      </div>
      <h3 class="ins-title">${esc(node.semanticLabel)}</h3>

      <div class="ins-btn-row">
        <button class="hud-btn primary" data-open-file="${esc(
          fn.filePath
        )}" data-open-line="${node.line}" data-open-end="${node.endLine}">Open in Editor</button>
        ${
          node.targetFunctionId
            ? `<button class="hud-btn" data-drill="${esc(
                node.targetFunctionId
              )}">Drill Down ↗</button>
               <button class="hud-btn" data-expand="${esc(node.id)}">${
                isExpanded ? "Collapse Inline" : "Expand Inline +"
              }</button>`
            : ""
        }
      </div>

      ${
        node.warningMessage
          ? `<div class="ins-alert">⚠ ${esc(node.warningMessage)}</div>`
          : ""
      }

      <div class="ins-section">
        <h4>Code Snippet</h4>
        <pre class="ins-code">${esc(node.fullCode)}</pre>
      </div>

      ${renderFunctionMeta(fn, project)}
      ${renderDiagnosticsSection(diags)}
    `;
  } else if (selection?.kind === "function") {
    const fn = selection.fn;
    const diags = project.diagnostics.filter((d) => d.functionId === fn.id);
    const matchingE2E = Object.values(project.endToEndFlows).find(
      (f) => f.startFunctionId === fn.id
    );

    bodyHtml = `
      <div class="ins-header-meta">
        <span class="ins-badge">${esc(fn.kind.toUpperCase())}</span>
        <span class="ins-file">${esc(fn.relativePath)}:${fn.startLine}–${fn.endLine}</span>
      </div>
      <h3 class="ins-title">${esc(fn.qualifiedName)}</h3>

      <div class="ins-btn-row">
        <button class="hud-btn primary" data-open-file="${esc(
          fn.filePath
        )}" data-open-line="${fn.startLine}" data-open-end="${fn.endLine}">Open in Editor</button>
        ${
          matchingE2E
            ? `<button class="hud-btn" data-e2e="${esc(matchingE2E.id)}" data-e2e-mode="swimlane">Swimlane E2E</button>
               <button class="hud-btn" data-e2e="${esc(matchingE2E.id)}" data-e2e-mode="sequence">Sequence</button>`
            : ""
        }
      </div>

      <div class="ins-section">
        <h4>Signature</h4>
        <pre class="ins-code">${esc(fn.signature)}</pre>
      </div>

      ${renderFunctionMeta(fn, project)}
      ${renderDiagnosticsSection(diags)}
    `;
  } else if (selection?.kind === "swimlane-step") {
    const { step } = selection;
    const fn = step.functionId ? project.functions[step.functionId] : undefined;
    const isExpanded = expandedIds.has(step.id);

    bodyHtml = `
      <div class="ins-header-meta">
        <span class="ins-badge">${esc(step.badge)}</span>
        <span class="ins-file">${esc(step.relativePath ?? step.moduleLabel)}${
          step.line ? `:${step.line}` : ""
        }</span>
      </div>
      <h3 class="ins-title">${esc(step.title)}</h3>

      <div class="ins-btn-row">
        ${
          step.filePath && step.line
            ? `<button class="hud-btn primary" data-open-file="${esc(
                step.filePath
              )}" data-open-line="${step.line}" data-open-end="${
                step.endLine ?? step.line
              }">Open in Editor</button>`
            : ""
        }
        ${
          step.functionId
            ? `<button class="hud-btn" data-drill="${esc(
                step.functionId
              )}">Open Flowchart ↗</button>
               <button class="hud-btn" data-expand="${esc(step.id)}">${
                isExpanded ? "Collapse Inline" : "Expand CFG +"
              }</button>`
            : ""
        }
      </div>

      <div class="ins-section">
        <h4>Detail</h4>
        <pre class="ins-code">${esc(step.fullCode)}</pre>
      </div>

      ${fn ? renderFunctionMeta(fn, project) : ""}
    `;
  } else if (selection?.kind === "seq-message") {
    const { message } = selection;
    bodyHtml = `
      <div class="ins-header-meta">
        <span class="ins-badge">STEP #${message.order} · ${esc(
          message.kind.toUpperCase()
        )}</span>
      </div>
      <h3 class="ins-title">${esc(message.label)}</h3>

      <div class="ins-btn-row">
        ${
          message.filePath && message.line
            ? `<button class="hud-btn primary" data-open-file="${esc(
                message.filePath
              )}" data-open-line="${message.line}">Open in Editor</button>`
            : ""
        }
        ${
          message.functionId
            ? `<button class="hud-btn" data-drill="${esc(
                message.functionId
              )}">Open Target Flowchart ↗</button>`
            : ""
        }
      </div>

      ${
        message.detail
          ? `<div class="ins-section"><h4>Payload / Query</h4><pre class="ins-code">${esc(
              message.detail
            )}</pre></div>`
          : ""
      }
    `;
  } else if (selection?.kind === "flow") {
    const fl = selection.flow;
    bodyHtml = `
      <div class="ins-header-meta">
        <span class="ins-badge">END-TO-END FLOW</span>
        <span class="ins-file">${fl.steps.length} steps · ${fl.layers.length} layers</span>
      </div>
      <h3 class="ins-title">${esc(fl.title)}</h3>
      <p class="ins-sub">${esc(fl.subtitle)}</p>

      <div class="ins-section">
        <h4>Execution Steps</h4>
        <div class="ins-list">
          ${fl.steps
            .map(
              (s, i) => `
            <button class="ins-chip-row" ${
              s.functionId
                ? `data-drill="${esc(s.functionId)}"`
                : s.filePath && s.line
                ? `data-open-file="${esc(s.filePath)}" data-open-line="${s.line}"`
                : ""
            }>
              <span class="ins-step-num">${i + 1}</span>
              <span class="ins-step-text"><b>${esc(s.title)}</b><small>${esc(
                s.moduleLabel
              )}</small></span>
            </button>`
            )
            .join("")}
        </div>
      </div>
    `;
  }

  host.innerHTML = `
    <div class="inspector-top">
      <span class="inspector-heading">Inspector</span>
      <button class="icon-close" id="btn-ins-close" title="Close Inspector">✕</button>
    </div>
    <div class="inspector-body">${bodyHtml}</div>
  `;

  host
    .querySelector("#btn-ins-close")
    ?.addEventListener("click", callbacks.onClose);

  host
    .querySelectorAll<HTMLElement>("[data-open-file]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        const fp = btn.dataset.openFile;
        const ln = Number(btn.dataset.openLine ?? "1");
        const eln = btn.dataset.openEnd ? Number(btn.dataset.openEnd) : undefined;
        if (fp) callbacks.onOpenLocation(fp, ln, eln);
      });
    });

  host.querySelectorAll<HTMLElement>("[data-drill]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.drill) callbacks.onDrillDownFunction(btn.dataset.drill);
    });
  });

  host.querySelectorAll<HTMLElement>("[data-expand]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.expand) callbacks.onToggleInlineExpand(btn.dataset.expand);
    });
  });

  host.querySelectorAll<HTMLElement>("[data-e2e]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const fid = btn.dataset.e2e;
      const mode = (btn.dataset.e2eMode as "swimlane" | "sequence") ?? "swimlane";
      if (fid) callbacks.onOpenEndToEnd(fid, mode);
    });
  });
}

function renderFunctionMeta(fn: FunctionFlow, project: FlowProject): string {
  const ccClass =
    fn.cyclomaticComplexity >= 8
      ? "warn"
      : fn.cyclomaticComplexity >= 5
      ? "mid"
      : "good";

  const callers = fn.callerIds
    .map((id) => project.functions[id])
    .filter((f): f is FunctionFlow => Boolean(f));
  const callees = fn.calleeIds
    .map((id) => project.functions[id])
    .filter((f): f is FunctionFlow => Boolean(f));

  return `
    <div class="ins-section">
      <h4>Metrics & Metadata</h4>
      <div class="ins-metrics">
        <div class="metric-card">
          <span class="metric-label">Complexity (CC)</span>
          <span class="metric-val ${ccClass}">${fn.cyclomaticComplexity}</span>
        </div>
        <div class="metric-card">
          <span class="metric-label">CFG Nodes</span>
          <span class="metric-val">${fn.nodes.length}</span>
        </div>
        <div class="metric-card">
          <span class="metric-label">Layer</span>
          <span class="metric-val">${esc(fn.layer)}</span>
        </div>
      </div>
    </div>
    ${
      callers.length > 0
        ? `<div class="ins-section">
            <h4>Called By (${callers.length})</h4>
            <div class="ins-chips">
              ${callers
                .map(
                  (c) =>
                    `<button class="chip-btn" data-drill="${esc(c.id)}">${esc(
                      c.qualifiedName
                    )}()</button>`
                )
                .join("")}
            </div>
          </div>`
        : ""
    }
    ${
      callees.length > 0
        ? `<div class="ins-section">
            <h4>Calls (${callees.length})</h4>
            <div class="ins-chips">
              ${callees
                .map(
                  (c) =>
                    `<button class="chip-btn" data-drill="${esc(c.id)}">${esc(
                      c.qualifiedName
                    )}()</button>`
                )
                .join("")}
            </div>
          </div>`
        : ""
    }
  `;
}
