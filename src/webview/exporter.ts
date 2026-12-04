import type {
  CfgEdge,
  CfgNode,
  EndToEndFlow,
  LabelMode,
  LayoutDirection,
} from "../shared/flowTypes";

function sanitizeMermaidLabel(text: string): string {
  return text.replace(/"/g, "'").replace(/\r?\n/g, " ").trim();
}

function safeId(id: string): string {
  return "n_" + id.replace(/[^a-zA-Z0-9_]/g, "_");
}

export function exportFlowchartToMermaid(
  nodes: CfgNode[],
  edges: CfgEdge[],
  direction: LayoutDirection,
  labelMode: LabelMode
): string {
  const lines: string[] = [`flowchart ${direction}`];

  for (const n of nodes) {
    const id = safeId(n.id);
    const label = sanitizeMermaidLabel(
      labelMode === "code" ? n.codeLabel : n.semanticLabel
    );
    if (n.kind === "start" || n.kind === "end") {
      lines.push(`  ${id}(["${label}"])`);
    } else if (n.kind === "decision") {
      lines.push(`  ${id}{"${label}"}`);
    } else if (n.kind === "loop") {
      lines.push(`  ${id}{{"${label}"}}`);
    } else if (n.kind === "call") {
      lines.push(`  ${id}[["${label}"]]`);
    } else if (n.kind === "sql") {
      lines.push(`  ${id}[("${label}")]`);
    } else {
      lines.push(`  ${id}["${n.badge}: ${label}"]`);
    }
  }

  for (const e of edges) {
    const s = safeId(e.source);
    const t = safeId(e.target);
    const arrow = e.kind === "error" || e.kind === "loop-back" ? "-.->" : "-->";
    if (e.label) {
      lines.push(`  ${s} ${arrow}|"${sanitizeMermaidLabel(e.label)}"| ${t}`);
    } else {
      lines.push(`  ${s} ${arrow} ${t}`);
    }
  }

  return lines.join("\n") + "\n";
}

export function exportSwimlaneToMermaid(
  flow: EndToEndFlow,
  direction: LayoutDirection
): string {
  const lines: string[] = [`flowchart ${direction}`];

  for (const layer of flow.layers) {
    const steps = flow.steps.filter((s) => s.layer === layer);
    if (steps.length === 0) continue;
    lines.push(`  subgraph ${layer}["${steps[0].laneTitle}"]`);
    for (const st of steps) {
      const id = safeId(st.id);
      const lbl = sanitizeMermaidLabel(`${st.badge}: ${st.title}`);
      if (st.nodeKind === "sql") {
        lines.push(`    ${id}[("${lbl}")]`);
      } else {
        lines.push(`    ${id}["${lbl}"]`);
      }
    }
    lines.push("  end");
  }

  for (const e of flow.edges) {
    const s = safeId(e.source);
    const t = safeId(e.target);
    if (e.label) {
      lines.push(`  ${s} -->|"${sanitizeMermaidLabel(e.label)}"| ${t}`);
    } else {
      lines.push(`  ${s} --> ${t}`);
    }
  }

  return lines.join("\n") + "\n";
}

export function exportSequenceToMermaid(flow: EndToEndFlow): string {
  const lines: string[] = ["sequenceDiagram"];
  for (const p of flow.sequence.participants) {
    lines.push(`  participant ${safeId(p.id)} as ${sanitizeMermaidLabel(p.label)}`);
  }
  for (const m of flow.sequence.messages) {
    const arrow = m.kind === "return" ? "-->>" : "->>";
    const lbl = sanitizeMermaidLabel(m.badge ? `[${m.badge}] ${m.label}` : m.label);
    lines.push(`  ${safeId(m.from)}${arrow}${safeId(m.to)}: ${lbl}`);
  }
  return lines.join("\n") + "\n";
}

/**
 * Produces a standalone, self-styled SVG string ready for saving or PNG rasterization.
 */
export function serializeStandaloneSvg(
  liveSvg: SVGSVGElement,
  width: number,
  height: number
): string {
  const clone = liveSvg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("width", String(Math.ceil(width)));
  clone.setAttribute("height", String(Math.ceil(height)));
  clone.setAttribute("viewBox", `0 0 ${Math.ceil(width)} ${Math.ceil(height)}`);

  const vp = clone.querySelector(".flow-viewport-g");
  if (vp) {
    vp.setAttribute("transform", "translate(0, 0) scale(1)");
  }

  // Embed essential inline styles so exported SVG/PNG looks identical outside VS Code
  const style = document.createElementNS("http://www.w3.org/2000/svg", "style");
  style.textContent = `
    svg { background: #14161b; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    .node-shape { fill: #1b1e26; stroke-width: 1.6; }
    .node-title { fill: #e5e7eb; font-size: 12px; font-weight: 600; }
    .node-badge { font-size: 9.5px; font-weight: 700; letter-spacing: 0.04em; }
    .node-meta { fill: #9ca3af; font-size: 10px; }
    .edge-label-bg { fill: #14161b; stroke-width: 1; }
    .edge-label-text { font-size: 10px; font-weight: 600; }
    .swimlane-header-text { font-size: 12px; font-weight: 700; }
    .group-box-rect { fill: rgba(168,85,247,0.06); stroke: rgba(168,85,247,0.45); stroke-dasharray: 5 4; stroke-width: 1.3; }
    .group-box-title { fill: #c084fc; font-size: 11px; font-weight: 600; }
    .node-action-pill { fill: #262b38; stroke: rgba(148,163,184,0.35); }
    .node-action-text { fill: #e5e7eb; font-size: 11px; font-weight: 700; }
    .seq-order-num { fill: #0f172a; font-size: 10px; font-weight: 700; }
    .warn-bang { fill: #14161b; font-size: 9px; font-weight: 800; }
  `;
  clone.insertBefore(style, clone.firstChild);

  const bg = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  bg.setAttribute("x", "0");
  bg.setAttribute("y", "0");
  bg.setAttribute("width", String(Math.ceil(width)));
  bg.setAttribute("height", String(Math.ceil(height)));
  bg.setAttribute("fill", "#14161b");
  clone.insertBefore(bg, style.nextSibling);

  return new XMLSerializer().serializeToString(clone);
}

export async function rasterizeSvgToPng(
  svgString: string,
  width: number,
  height: number
): Promise<string> {
  const scale = 2;
  const blob = new Blob([svgString], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);

  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = Math.min(4800, Math.ceil(width * scale));
        canvas.height = Math.min(4800, Math.ceil(height * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          reject(new Error("Canvas 2D context unavailable"));
          return;
        }
        ctx.fillStyle = "#14161b";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        resolve(canvas.toDataURL("image/png"));
      } catch (err) {
        URL.revokeObjectURL(url);
        reject(err);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Failed to rasterize SVG to PNG"));
    };
    img.src = url;
  });
}
