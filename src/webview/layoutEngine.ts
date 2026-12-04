import type {
  CfgEdge,
  CfgNode,
  DetailLevel,
  EndToEndFlow,
  FlowProject,
  FunctionFlow,
  LayerKind,
  LayoutDirection,
  SequenceMessage,
  SequenceParticipant,
  SwimlaneEdge,
  SwimlaneStep,
} from "../shared/flowTypes";

export interface PositionedCfgNode {
  node: CfgNode;
  x: number; // center x
  y: number; // center y
  width: number;
  height: number;
  inlineContainerId?: string;
}

export interface PositionedEdge {
  id: string;
  source: string;
  target: string;
  kind: string;
  label?: string;
  path: string;
  labelX: number;
  labelY: number;
  isBackEdge?: boolean;
}

export interface GroupBox {
  id: string;
  title: string;
  subtitle?: string;
  kind: "try" | "inline-fn";
  x: number;
  y: number;
  width: number;
  height: number;
  functionId?: string;
  sourceCallNodeId?: string;
}

export interface FlowchartLayoutResult {
  width: number;
  height: number;
  nodes: PositionedCfgNode[];
  edges: PositionedEdge[];
  groups: GroupBox[];
  preparedNodes: CfgNode[];
  preparedEdges: CfgEdge[];
}

export interface SwimlaneBand {
  layer: LayerKind;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PositionedSwimlaneStep {
  step: SwimlaneStep;
  x: number; // center x
  y: number; // center y
  width: number;
  height: number;
}

export interface SwimlaneLayoutResult {
  width: number;
  height: number;
  lanes: SwimlaneBand[];
  steps: PositionedSwimlaneStep[];
  edges: PositionedEdge[];
  inlineBoxes: GroupBox[];
  inlineNodes: PositionedCfgNode[];
  inlineEdges: PositionedEdge[];
}

export interface PositionedParticipant {
  participant: SequenceParticipant;
  x: number; // center x
  y: number; // top header center y
  width: number;
  height: number;
  lifelineTop: number;
  lifelineBottom: number;
}

export interface PositionedSeqMessage {
  message: SequenceMessage;
  fromX: number;
  toX: number;
  y: number;
  isSelf: boolean;
}

export interface SequenceLayoutResult {
  width: number;
  height: number;
  participants: PositionedParticipant[];
  messages: PositionedSeqMessage[];
}

/**
 * Applies Compact / Smart / Detailed grouping to a FunctionFlow's CFG.
 */
export function prepareCfgForDetail(
  nodes: CfgNode[],
  edges: CfgEdge[],
  detail: DetailLevel
): { nodes: CfgNode[]; edges: CfgEdge[] } {
  if (detail === "detailed") {
    return {
      nodes: nodes.map((n) => ({ ...n })),
      edges: edges.map((e) => ({ ...e })),
    };
  }

  let curNodes = nodes.map((n) => ({ ...n }));
  let curEdges = edges.map((e) => ({ ...e }));

  if (detail === "compact") {
    // Bypass simple statements that have no warnings and aren't unreachable
    const removableIds = new Set(
      curNodes
        .filter(
          (n) =>
            n.isSimpleStatement &&
            !n.hasWarning &&
            !n.isUnreachable &&
            !n.targetFunctionId &&
            n.kind === "process"
        )
        .map((n) => n.id)
    );

    for (const rid of removableIds) {
      const incoming = curEdges.filter((e) => e.target === rid);
      const outgoing = curEdges.filter((e) => e.source === rid);
      if (outgoing.length === 1) {
        const outEdge = outgoing[0];
        const bridged: CfgEdge[] = [];
        for (const inEdge of incoming) {
          if (inEdge.source === outEdge.target) continue;
          bridged.push({
            id: `${inEdge.id}__c_${outEdge.target}`,
            source: inEdge.source,
            target: outEdge.target,
            kind: inEdge.kind !== "normal" ? inEdge.kind : outEdge.kind,
            label: inEdge.label ?? outEdge.label,
          });
        }
        curEdges = [
          ...curEdges.filter((e) => e.source !== rid && e.target !== rid),
          ...bridged,
        ];
        curNodes = curNodes.filter((n) => n.id !== rid);
      }
    }
    return { nodes: curNodes, edges: curEdges };
  }

  // Smart mode: merge consecutive simple linear statements into grouped process blocks
  let changed = true;
  let guard = 0;
  while (changed && guard < 100) {
    changed = false;
    guard++;

    const inMap = new Map<string, CfgEdge[]>();
    const outMap = new Map<string, CfgEdge[]>();
    for (const e of curEdges) {
      const il = inMap.get(e.target) ?? [];
      il.push(e);
      inMap.set(e.target, il);
      const ol = outMap.get(e.source) ?? [];
      ol.push(e);
      outMap.set(e.source, ol);
    }

    const nodeById = new Map(curNodes.map((n) => [n.id, n]));

    for (const node of curNodes) {
      if (
        !node.isSimpleStatement ||
        node.kind !== "process" ||
        node.hasWarning ||
        node.isUnreachable ||
        node.targetFunctionId
      ) {
        continue;
      }
      const outs = outMap.get(node.id) ?? [];
      if (outs.length !== 1 || outs[0].kind !== "normal") continue;

      const nextNode = nodeById.get(outs[0].target);
      if (
        !nextNode ||
        nextNode.id === node.id ||
        !nextNode.isSimpleStatement ||
        nextNode.kind !== "process" ||
        nextNode.hasWarning ||
        nextNode.isUnreachable ||
        nextNode.targetFunctionId ||
        nextNode.tryGroupId !== node.tryGroupId
      ) {
        continue;
      }

      const nextIns = inMap.get(nextNode.id) ?? [];
      if (nextIns.length !== 1) continue;

      // Merge nextNode into node
      const prevLines = node.fullCode.split("\n").length;
      const nextLines = nextNode.fullCode.split("\n").length;
      const totalStmts = prevLines + nextLines;
      node.badge = `${Math.max(2, totalStmts)} STEPS`;
      node.semanticLabel = `${node.semanticLabel.split(" · ")[0]} + ${Math.max(
        1,
        totalStmts - 1
      )} more`;
      node.codeLabel = `${node.codeLabel.split(";")[0]}; … (${totalStmts} lines)`;
      node.fullCode = `${node.fullCode}\n${nextNode.fullCode}`;
      node.endLine = Math.max(node.endLine, nextNode.endLine);

      // Rewire outgoing edges of nextNode to come from node
      curEdges = curEdges
        .filter((e) => !(e.source === node.id && e.target === nextNode.id))
        .map((e) => (e.source === nextNode.id ? { ...e, source: node.id } : e));
      curNodes = curNodes.filter((n) => n.id !== nextNode.id);
      changed = true;
      break;
    }
  }

  return { nodes: curNodes, edges: curEdges };
}

function getNodeSize(node: CfgNode): { width: number; height: number } {
  switch (node.kind) {
    case "start":
    case "end":
      return { width: 172, height: 42 };
    case "decision":
      return { width: 224, height: 90 };
    case "loop":
      return { width: 224, height: 64 };
    default:
      return { width: 236, height: 64 };
  }
}

/**
 * Deterministic hierarchical Sugiyama-style layout for Function Flowcharts (supports TD & LR, loop back-edges, and inline-expanded callees).
 */
export function layoutFlowchart(
  fn: FunctionFlow,
  project: FlowProject,
  detail: DetailLevel,
  direction: LayoutDirection,
  expandedCallNodeIds: Set<string>
): FlowchartLayoutResult {
  const base = prepareCfgForDetail(fn.nodes, fn.edges, detail);
  const allNodes: CfgNode[] = [...base.nodes];
  let allEdges: CfgEdge[] = [...base.edges];
  const inlineMembership = new Map<
    string,
    { containerId: string; title: string; subtitle: string; functionId: string; callNodeId: string }
  >();

  // Inline-expand any expanded call nodes
  for (const callNode of base.nodes) {
    if (!callNode.targetFunctionId || !expandedCallNodeIds.has(callNode.id)) {
      continue;
    }
    const targetFn = project.functions[callNode.targetFunctionId];
    if (!targetFn) continue;

    const sub = prepareCfgForDetail(targetFn.nodes, targetFn.edges, "compact");
    const subPrefix = `inline::${callNode.id}::`;
    const subStart = sub.nodes.find((n) => n.kind === "start");
    const subEnd = sub.nodes.find((n) => n.kind === "end");
    const innerNodes = sub.nodes.filter((n) => n.kind !== "start" && n.kind !== "end");
    if (innerNodes.length === 0) continue;

    const containerId = `box::${callNode.id}`;
    const renamedNodes: CfgNode[] = innerNodes.map((n) => ({
      ...n,
      id: `${subPrefix}${n.id}`,
      tryGroupId: undefined,
    }));

    for (const rn of renamedNodes) {
      allNodes.push(rn);
      inlineMembership.set(rn.id, {
        containerId,
        title: targetFn.qualifiedName,
        subtitle: targetFn.relativePath,
        functionId: targetFn.id,
        callNodeId: callNode.id,
      });
    }

    // Rewire: callNode -> subStart's targets; subEnd's sources -> callNode's original outgoing targets
    const origOuts = allEdges.filter((e) => e.source === callNode.id);
    allEdges = allEdges.filter((e) => e.source !== callNode.id);

    const firstIds = subStart
      ? sub.edges.filter((e) => e.source === subStart.id).map((e) => e.target)
      : [innerNodes[0].id];

    for (const fid of firstIds) {
      if (fid === subEnd?.id) continue;
      allEdges.push({
        id: `${subPrefix}enter_${fid}`,
        source: callNode.id,
        target: `${subPrefix}${fid}`,
        kind: "normal",
        label: "Enter",
      });
    }

    for (const se of sub.edges) {
      if (se.source === subStart?.id) continue;
      if (se.target === subEnd?.id) {
        // Connect inner exits to callNode's original outgoing edges
        for (const oo of origOuts) {
          allEdges.push({
            id: `${subPrefix}exit_${se.source}_${oo.target}`,
            source: `${subPrefix}${se.source}`,
            target: oo.target,
            kind: oo.kind,
            label: oo.label,
          });
        }
        continue;
      }
      allEdges.push({
        ...se,
        id: `${subPrefix}${se.id}`,
        source: `${subPrefix}${se.source}`,
        target: `${subPrefix}${se.target}`,
      });
    }
  }

  // Assign topological ranks ignoring loop-back edges
  const nodeIds = new Set(allNodes.map((n) => n.id));
  const forwardEdges = allEdges.filter(
    (e) =>
      e.kind !== "loop-back" && nodeIds.has(e.source) && nodeIds.has(e.target)
  );

  const rank = new Map<string, number>();
  const startNode = allNodes.find((n) => n.kind === "start") ?? allNodes[0];
  if (startNode) {
    rank.set(startNode.id, 0);
  }

  // Relax longest path up to |V| times safely (cycle-proof)
  for (let iter = 0; iter < allNodes.length; iter++) {
    let updated = false;
    for (const e of forwardEdges) {
      const sr = rank.get(e.source);
      if (sr === undefined) continue;
      const tr = rank.get(e.target);
      const nextRank = sr + 1;
      if (tr === undefined || (nextRank > tr && nextRank <= allNodes.length + 2)) {
        rank.set(e.target, nextRank);
        updated = true;
      }
    }
    if (!updated) break;
  }

  // Place unreachable nodes cleanly off to the side at rank matching their line order
  let maxRank = 0;
  for (const r of rank.values()) {
    if (r > maxRank) maxRank = r;
  }
  for (const n of allNodes) {
    if (!rank.has(n.id)) {
      maxRank++;
      rank.set(n.id, maxRank);
    }
  }

  // Ensure end node is always at the bottom/rightmost rank
  const endNode = allNodes.find((n) => n.kind === "end");
  if (endNode) {
    let highestNonEnd = 0;
    for (const n of allNodes) {
      if (n.id === endNode.id) continue;
      const r = rank.get(n.id) ?? 0;
      if (r > highestNonEnd) highestNonEnd = r;
    }
    rank.set(endNode.id, highestNonEnd + 1);
  }

  // Group nodes by rank
  const layers = new Map<number, CfgNode[]>();
  for (const n of allNodes) {
    const r = rank.get(n.id) ?? 0;
    const list = layers.get(r) ?? [];
    list.push(n);
    layers.set(r, list);
  }

  const sortedRanks = [...layers.keys()].sort((a, b) => a - b);

  // Simple barycenter ordering to reduce crossings & keep True on left, False on right
  const orderInLayer = new Map<string, number>();
  for (const r of sortedRanks) {
    const row = layers.get(r) ?? [];
    row.sort((a, b) => {
      // Check incoming edge preference (true left, false right, error far right)
      const inA = forwardEdges.filter((e) => e.target === a.id);
      const inB = forwardEdges.filter((e) => e.target === b.id);
      const avgA =
        inA.length > 0
          ? inA.reduce((s, e) => s + (orderInLayer.get(e.source) ?? 0) + edgeBias(e.kind), 0) /
            inA.length
          : a.line;
      const avgB =
        inB.length > 0
          ? inB.reduce((s, e) => s + (orderInLayer.get(e.source) ?? 0) + edgeBias(e.kind), 0) /
            inB.length
          : b.line;
      if (avgA !== avgB) return avgA - avgB;
      return a.line - b.line;
    });
    row.forEach((n, idx) => orderInLayer.set(n.id, idx));
  }

  // Compute coordinates
  const PAD_X = 96;
  const PAD_Y = 84;
  const GAP_PRIMARY = direction === "TD" ? 64 : 88;
  const GAP_CROSS = direction === "TD" ? 54 : 44;

  // Measure each layer's primary thickness & total cross span
  const layerMeta = sortedRanks.map((r) => {
    const row = layers.get(r) ?? [];
    const sizes = row.map((n) => getNodeSize(n));
    const maxPrimary = Math.max(
      ...sizes.map((s) => (direction === "TD" ? s.height : s.width)),
      48
    );
    const totalCross =
      sizes.reduce((sum, s) => sum + (direction === "TD" ? s.width : s.height), 0) +
      Math.max(0, row.length - 1) * GAP_CROSS;
    return { rank: r, row, sizes, maxPrimary, totalCross };
  });

  const maxCross = Math.max(...layerMeta.map((l) => l.totalCross), 320);
  const positionedNodes: PositionedCfgNode[] = [];
  const posMap = new Map<string, PositionedCfgNode>();

  let cursorPrimary = direction === "TD" ? PAD_Y : PAD_X;
  for (const lm of layerMeta) {
    let cursorCross =
      (direction === "TD" ? PAD_X : PAD_Y) + (maxCross - lm.totalCross) / 2;

    lm.row.forEach((node, idx) => {
      const sz = lm.sizes[idx];
      const crossSize = direction === "TD" ? sz.width : sz.height;
      const centerPrimary = cursorPrimary + lm.maxPrimary / 2;
      const centerCross = cursorCross + crossSize / 2;

      const pn: PositionedCfgNode = {
        node,
        x: direction === "TD" ? centerCross : centerPrimary,
        y: direction === "TD" ? centerPrimary : centerCross,
        width: sz.width,
        height: sz.height,
        inlineContainerId: inlineMembership.get(node.id)?.containerId,
      };
      positionedNodes.push(pn);
      posMap.set(node.id, pn);
      cursorCross += crossSize + GAP_CROSS;
    });

    cursorPrimary += lm.maxPrimary + GAP_PRIMARY;
  }

  const totalWidth =
    direction === "TD" ? maxCross + PAD_X * 2 + 80 : cursorPrimary + PAD_X;
  const totalHeight =
    direction === "TD" ? cursorPrimary + PAD_Y : maxCross + PAD_Y * 2 + 60;

  // Build smooth SVG edge paths
  const positionedEdges: PositionedEdge[] = [];
  for (const e of allEdges) {
    const src = posMap.get(e.source);
    const tgt = posMap.get(e.target);
    if (!src || !tgt) continue;

    const isBack =
      e.kind === "loop-back" ||
      (direction === "TD" ? tgt.y <= src.y : tgt.x <= src.x);

    if (isBack) {
      if (direction === "TD") {
        const sx = src.x - src.width / 2;
        const sy = src.y;
        const tx = tgt.x - tgt.width / 2;
        const ty = tgt.y;
        const gutterX = Math.min(sx, tx) - 48;
        const path = `M ${sx} ${sy} C ${gutterX} ${sy}, ${gutterX} ${ty}, ${tx} ${ty}`;
        positionedEdges.push({
          id: e.id,
          source: e.source,
          target: e.target,
          kind: e.kind,
          label: e.label,
          path,
          labelX: gutterX - 8,
          labelY: (sy + ty) / 2,
          isBackEdge: true,
        });
      } else {
        const sx = src.x;
        const sy = src.y - src.height / 2;
        const tx = tgt.x;
        const ty = tgt.y - tgt.height / 2;
        const gutterY = Math.min(sy, ty) - 42;
        const path = `M ${sx} ${sy} C ${sx} ${gutterY}, ${tx} ${gutterY}, ${tx} ${ty}`;
        positionedEdges.push({
          id: e.id,
          source: e.source,
          target: e.target,
          kind: e.kind,
          label: e.label,
          path,
          labelX: (sx + tx) / 2,
          labelY: gutterY - 8,
          isBackEdge: true,
        });
      }
      continue;
    }

    if (direction === "TD") {
      // For decisions, exit from side corners if target is horizontally displaced
      let sx = src.x;
      let sy = src.y + src.height / 2;
      const tx = tgt.x;
      const ty = tgt.y - tgt.height / 2;

      if (src.node.kind === "decision" && Math.abs(tx - sx) > 55) {
        sx = tx < sx ? src.x - src.width / 2 : src.x + src.width / 2;
        sy = src.y;
      }

      const dy = Math.max(24, (ty - sy) * 0.5);
      const path = `M ${sx} ${sy} C ${sx} ${sy + dy}, ${tx} ${ty - dy}, ${tx} ${ty}`;
      positionedEdges.push({
        id: e.id,
        source: e.source,
        target: e.target,
        kind: e.kind,
        label: e.label,
        path,
        labelX: (sx + tx) / 2 + (tx > sx ? 10 : tx < sx ? -10 : 0),
        labelY: sy + (ty - sy) * 0.38,
      });
    } else {
      let sx = src.x + src.width / 2;
      let sy = src.y;
      const tx = tgt.x - tgt.width / 2;
      const ty = tgt.y;
      const dx = Math.max(24, (tx - sx) * 0.5);
      const path = `M ${sx} ${sy} C ${sx + dx} ${sy}, ${tx - dx} ${ty}, ${tx} ${ty}`;
      positionedEdges.push({
        id: e.id,
        source: e.source,
        target: e.target,
        kind: e.kind,
        label: e.label,
        path,
        labelX: sx + (tx - sx) * 0.42,
        labelY: (sy + ty) / 2 - 8,
      });
    }
  }

  // Compute bounding boxes for inline-expanded functions
  const groups: GroupBox[] = [];
  const boxNodesMap = new Map<
    string,
    {
      meta: { title: string; subtitle: string; functionId: string; callNodeId: string };
      items: PositionedCfgNode[];
    }
  >();
  for (const pn of positionedNodes) {
    const mem = inlineMembership.get(pn.node.id);
    if (!mem) continue;
    const entry = boxNodesMap.get(mem.containerId) ?? { meta: mem, items: [] };
    entry.items.push(pn);
    boxNodesMap.set(mem.containerId, entry);
  }
  for (const [containerId, data] of boxNodesMap.entries()) {
    const minX = Math.min(...data.items.map((p) => p.x - p.width / 2)) - 22;
    const maxX = Math.max(...data.items.map((p) => p.x + p.width / 2)) + 22;
    const minY = Math.min(...data.items.map((p) => p.y - p.height / 2)) - 34;
    const maxY = Math.max(...data.items.map((p) => p.y + p.height / 2)) + 20;
    groups.push({
      id: containerId,
      title: `Expanded: ${data.meta.title}()`,
      subtitle: data.meta.subtitle,
      kind: "inline-fn",
      x: minX,
      y: minY,
      width: maxX - minX,
      height: maxY - minY,
      functionId: data.meta.functionId,
      sourceCallNodeId: data.meta.callNodeId,
    });
  }

  return {
    width: totalWidth,
    height: totalHeight,
    nodes: positionedNodes,
    edges: positionedEdges,
    groups,
    preparedNodes: allNodes,
    preparedEdges: allEdges,
  };
}

function edgeBias(kind: string): number {
  if (kind === "true" || kind === "loop-body") return -0.35;
  if (kind === "false" || kind === "loop-exit") return 0.35;
  if (kind === "error") return 0.7;
  return 0;
}

/**
 * Deterministic Swimlane Layout for End-to-End cross-file flows.
 */
export function layoutSwimlane(
  flow: EndToEndFlow,
  project: FlowProject,
  direction: LayoutDirection,
  expandedStepIds: Set<string>
): SwimlaneLayoutResult {
  const CARD_W = 248;
  const CARD_H = 74;
  const LANE_PAD = 34;
  const HEADER_H = 44;
  const STEP_GAP = 42;
  const LANE_GAP = 22;
  const OUTER_PAD = 44;

  const laneTitles: Record<LayerKind, string> = {
    frontend: "Frontend / UI",
    proxy: "API Proxy",
    backend: "Backend / API",
    database: "Database",
    shared: "Shared / Utils",
  };

  const activeLayers: LayerKind[] =
    flow.layers.length > 0 ? flow.layers : ["backend"];

  const stepsByLayer = new Map<LayerKind, SwimlaneStep[]>();
  for (const l of activeLayers) stepsByLayer.set(l, []);
  for (const s of flow.steps) {
    const arr = stepsByLayer.get(s.layer) ?? [];
    arr.push(s);
    stepsByLayer.set(s.layer, arr);
  }

  const lanes: SwimlaneBand[] = [];
  const positionedSteps: PositionedSwimlaneStep[] = [];
  const stepPosMap = new Map<string, PositionedSwimlaneStep>();
  const inlineBoxes: GroupBox[] = [];
  const inlineNodes: PositionedCfgNode[] = [];
  const inlineEdges: PositionedEdge[] = [];

  // Precompute inline sub-CFGs for any expanded swimlane steps
  const expandedLayouts = new Map<string, FlowchartLayoutResult>();
  for (const step of flow.steps) {
    if (step.functionId && expandedStepIds.has(step.id)) {
      const fn = project.functions[step.functionId];
      if (fn) {
        expandedLayouts.set(
          step.id,
          layoutFlowchart(fn, project, "compact", "TD", new Set())
        );
      }
    }
  }

  if (direction === "LR") {
    // Vertical columns per Layer (left -> right across architecture tiers!)
    let cursorX = OUTER_PAD;
    let maxColHeight = 280;

    // First compute column widths and heights
    const colSpecs = activeLayers.map((layer) => {
      const list = stepsByLayer.get(layer) ?? [];
      let colW = CARD_W + LANE_PAD * 2;
      let colH = HEADER_H + LANE_PAD;

      for (const s of list) {
        colH += CARD_H + STEP_GAP;
        const exp = expandedLayouts.get(s.id);
        if (exp) {
          colW = Math.max(colW, exp.width * 0.78 + LANE_PAD * 2);
          colH += exp.height * 0.78 + 44;
        }
      }
      colH += LANE_PAD;
      if (colH > maxColHeight) maxColHeight = colH;
      return { layer, list, colW, colH };
    });

    for (const spec of colSpecs) {
      lanes.push({
        layer: spec.layer,
        title: laneTitles[spec.layer],
        x: cursorX,
        y: OUTER_PAD,
        width: spec.colW,
        height: maxColHeight,
      });

      let cursorY = OUTER_PAD + HEADER_H + LANE_PAD;
      const centerX = cursorX + spec.colW / 2;

      for (const step of spec.list) {
        const ps: PositionedSwimlaneStep = {
          step,
          x: centerX,
          y: cursorY + CARD_H / 2,
          width: CARD_W,
          height: CARD_H,
        };
        positionedSteps.push(ps);
        stepPosMap.set(step.id, ps);
        cursorY += CARD_H + STEP_GAP;

        const exp = expandedLayouts.get(step.id);
        if (exp) {
          const scale = 0.78;
          const boxW = exp.width * scale;
          const boxH = exp.height * scale;
          const boxX = centerX - boxW / 2;
          const boxY = cursorY - 22;
          inlineBoxes.push({
            id: `sw-inline::${step.id}`,
            title: `${step.title} — Control Flow`,
            subtitle: step.relativePath,
            kind: "inline-fn",
            x: boxX,
            y: boxY,
            width: boxW,
            height: boxH + 26,
            functionId: step.functionId,
            sourceCallNodeId: step.id,
          });
          for (const n of exp.nodes) {
            inlineNodes.push({
              ...n,
              x: boxX + n.x * scale,
              y: boxY + 26 + n.y * scale,
              width: n.width * scale,
              height: n.height * scale,
              inlineContainerId: `sw-inline::${step.id}`,
            });
          }
          for (const e of exp.edges) {
            const transformed = scaleSvgPath(e.path, boxX, boxY + 26, scale);
            inlineEdges.push({
              ...e,
              id: `sw-ie::${step.id}::${e.id}`,
              path: transformed,
              labelX: boxX + e.labelX * scale,
              labelY: boxY + 26 + e.labelY * scale,
            });
          }
          cursorY += boxH + 44;
        }
      }

      cursorX += spec.colW + LANE_GAP;
    }

    const totalWidth = cursorX + OUTER_PAD - LANE_GAP;
    const totalHeight = maxColHeight + OUTER_PAD * 2;
    const edges = routeSwimlaneEdges(flow.edges, stepPosMap, "LR");
    return {
      width: totalWidth,
      height: totalHeight,
      lanes,
      steps: positionedSteps,
      edges,
      inlineBoxes,
      inlineNodes,
      inlineEdges,
    };
  }

  // Top-Down: Horizontal swimlane rows per Layer (Frontend at top -> DB at bottom)
  let cursorY = OUTER_PAD;
  let maxRowWidth = 520;
  const rowSpecs = activeLayers.map((layer) => {
    const list = stepsByLayer.get(layer) ?? [];
    const rowW =
      150 +
      LANE_PAD +
      list.length * CARD_W +
      Math.max(0, list.length - 1) * STEP_GAP +
      LANE_PAD;
    if (rowW > maxRowWidth) maxRowWidth = rowW;
    let rowH = CARD_H + LANE_PAD * 2;
    for (const s of list) {
      const exp = expandedLayouts.get(s.id);
      if (exp) {
        rowH = Math.max(rowH, CARD_H + exp.height * 0.72 + LANE_PAD * 2 + 44);
      }
    }
    return { layer, list, rowH };
  });

  for (const spec of rowSpecs) {
    lanes.push({
      layer: spec.layer,
      title: laneTitles[spec.layer],
      x: OUTER_PAD,
      y: cursorY,
      width: maxRowWidth,
      height: spec.rowH,
    });

    let cursorX = OUTER_PAD + 150 + LANE_PAD;
    const baseY = cursorY + LANE_PAD + CARD_H / 2;

    for (const step of spec.list) {
      const ps: PositionedSwimlaneStep = {
        step,
        x: cursorX + CARD_W / 2,
        y: baseY,
        width: CARD_W,
        height: CARD_H,
      };
      positionedSteps.push(ps);
      stepPosMap.set(step.id, ps);

      const exp = expandedLayouts.get(step.id);
      if (exp) {
        const scale = 0.72;
        const boxW = exp.width * scale;
        const boxH = exp.height * scale;
        const boxX = ps.x - boxW / 2;
        const boxY = ps.y + CARD_H / 2 + 16;
        inlineBoxes.push({
          id: `sw-inline::${step.id}`,
          title: `${step.title} — Control Flow`,
          subtitle: step.relativePath,
          kind: "inline-fn",
          x: boxX,
          y: boxY,
          width: boxW,
          height: boxH + 24,
          functionId: step.functionId,
          sourceCallNodeId: step.id,
        });
        for (const n of exp.nodes) {
          inlineNodes.push({
            ...n,
            x: boxX + n.x * scale,
            y: boxY + 24 + n.y * scale,
            width: n.width * scale,
            height: n.height * scale,
            inlineContainerId: `sw-inline::${step.id}`,
          });
        }
        for (const e of exp.edges) {
          inlineEdges.push({
            ...e,
            id: `sw-ie::${step.id}::${e.id}`,
            path: scaleSvgPath(e.path, boxX, boxY + 24, scale),
            labelX: boxX + e.labelX * scale,
            labelY: boxY + 24 + e.labelY * scale,
          });
        }
      }

      cursorX += CARD_W + STEP_GAP;
    }

    cursorY += spec.rowH + LANE_GAP;
  }

  const totalWidth = maxRowWidth + OUTER_PAD * 2;
  const totalHeight = cursorY + OUTER_PAD - LANE_GAP;
  const edges = routeSwimlaneEdges(flow.edges, stepPosMap, "TD");

  return {
    width: totalWidth,
    height: totalHeight,
    lanes,
    steps: positionedSteps,
    edges,
    inlineBoxes,
    inlineNodes,
    inlineEdges,
  };
}

function scaleSvgPath(
  d: string,
  offsetX: number,
  offsetY: number,
  scale: number
): string {
  const tokens = d.match(/[MC]|-?\d*\.?\d+/g);
  if (!tokens) return d;
  const out: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t === "M" || t === "C") {
      out.push(t);
      i++;
      const pairs = t === "M" ? 1 : 3;
      for (let p = 0; p < pairs; p++) {
        const x = Number(tokens[i++]) * scale + offsetX;
        const y = Number(tokens[i++]) * scale + offsetY;
        out.push(`${x.toFixed(1)} ${y.toFixed(1)}`);
        if (t === "C" && p < 2) out.push(",");
      }
    } else {
      i++;
    }
  }
  return out.join(" ");
}

function routeSwimlaneEdges(
  edges: SwimlaneEdge[],
  stepPosMap: Map<string, PositionedSwimlaneStep>,
  direction: LayoutDirection
): PositionedEdge[] {
  const out: PositionedEdge[] = [];
  for (const e of edges) {
    const src = stepPosMap.get(e.source);
    const tgt = stepPosMap.get(e.target);
    if (!src || !tgt) continue;

    if (direction === "LR") {
      if (Math.abs(src.x - tgt.x) < 10) {
        // Same lane vertical step
        const sx = src.x;
        const sy = src.y + src.height / 2;
        const tx = tgt.x;
        const ty = tgt.y - tgt.height / 2;
        out.push({
          id: e.id,
          source: e.source,
          target: e.target,
          kind: e.kind,
          label: e.label,
          path: `M ${sx} ${sy} L ${tx} ${ty}`,
          labelX: sx + 8,
          labelY: (sy + ty) / 2,
        });
      } else {
        const forward = tgt.x > src.x;
        const sx = forward ? src.x + src.width / 2 : src.x - src.width / 2;
        const sy = src.y;
        const tx = forward ? tgt.x - tgt.width / 2 : tgt.x + tgt.width / 2;
        const ty = tgt.y;
        const dx = Math.max(36, Math.abs(tx - sx) * 0.45);
        const c1x = forward ? sx + dx : sx - dx;
        const c2x = forward ? tx - dx : tx + dx;
        out.push({
          id: e.id,
          source: e.source,
          target: e.target,
          kind: e.kind,
          label: e.label,
          path: `M ${sx} ${sy} C ${c1x} ${sy}, ${c2x} ${ty}, ${tx} ${ty}`,
          labelX: (sx + tx) / 2,
          labelY: (sy + ty) / 2 - 10,
        });
      }
    } else {
      if (Math.abs(src.y - tgt.y) < 10) {
        const sx = src.x + src.width / 2;
        const sy = src.y;
        const tx = tgt.x - tgt.width / 2;
        const ty = tgt.y;
        out.push({
          id: e.id,
          source: e.source,
          target: e.target,
          kind: e.kind,
          label: e.label,
          path: `M ${sx} ${sy} L ${tx} ${ty}`,
          labelX: (sx + tx) / 2,
          labelY: sy - 10,
        });
      } else {
        const sx = src.x;
        const sy = src.y + src.height / 2;
        const tx = tgt.x;
        const ty = tgt.y - tgt.height / 2;
        const dy = Math.max(32, Math.abs(ty - sy) * 0.48);
        out.push({
          id: e.id,
          source: e.source,
          target: e.target,
          kind: e.kind,
          label: e.label,
          path: `M ${sx} ${sy} C ${sx} ${sy + dy}, ${tx} ${ty - dy}, ${tx} ${ty}`,
          labelX: (sx + tx) / 2,
          labelY: (sy + ty) / 2 - 6,
        });
      }
    }
  }
  return out;
}

/**
 * Deterministic UML Sequence Diagram Layout.
 */
export function layoutSequence(flow: EndToEndFlow): SequenceLayoutResult {
  const PART_W = 166;
  const PART_H = 52;
  const PART_GAP = 54;
  const MSG_ROW_H = 58;
  const PAD_X = 64;
  const PAD_Y = 56;

  const parts = flow.sequence.participants;
  const msgs = flow.sequence.messages;

  const lifelineTop = PAD_Y + PART_H;
  const lifelineBottom =
    lifelineTop + Math.max(msgs.length, 1) * MSG_ROW_H + 56;

  const positionedParts: PositionedParticipant[] = [];
  const xById = new Map<string, number>();

  parts.forEach((p, idx) => {
    const cx = PAD_X + idx * (PART_W + PART_GAP) + PART_W / 2;
    xById.set(p.id, cx);
    positionedParts.push({
      participant: p,
      x: cx,
      y: PAD_Y + PART_H / 2,
      width: PART_W,
      height: PART_H,
      lifelineTop,
      lifelineBottom,
    });
  });

  const positionedMsgs: PositionedSeqMessage[] = [];
  msgs.forEach((m, idx) => {
    const fx = xById.get(m.from) ?? PAD_X;
    const tx = xById.get(m.to) ?? PAD_X;
    positionedMsgs.push({
      message: m,
      fromX: fx,
      toX: tx,
      y: lifelineTop + 34 + idx * MSG_ROW_H,
      isSelf: m.from === m.to,
    });
  });

  const width =
    Math.max(1, parts.length) * (PART_W + PART_GAP) - PART_GAP + PAD_X * 2;
  const height = lifelineBottom + PART_H + PAD_Y;

  return {
    width,
    height,
    participants: positionedParts,
    messages: positionedMsgs,
  };
}
