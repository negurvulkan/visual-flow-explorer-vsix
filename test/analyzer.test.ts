import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { analyzeFlowProject } from "../src/analyzer";
import {
  exportFlowchartToMermaid,
  exportSequenceToMermaid,
  exportSwimlaneToMermaid,
} from "../src/webview/exporter";
import {
  layoutFlowchart,
  layoutSequence,
  layoutSwimlane,
  prepareCfgForDetail,
} from "../src/webview/layoutEngine";

const SAMPLE_PROJECT =
  "/Users/hanjowinter/Developer/Backend/gruppenprojekt-gruppe-1";

describe("Visual Flow Explorer Analyzer — Real Full-Stack Project (gruppenprojekt-gruppe-1)", () => {
  it("analyzes functions, CFGs, cross-file calls, HTTP/Proxy/SQL E2E flows, and diagnostics", async () => {
    assert.ok(
      fs.existsSync(SAMPLE_PROJECT),
      `Expected sample project at ${SAMPLE_PROJECT}`
    );

    const project = await analyzeFlowProject(SAMPLE_PROJECT);
    assert.ok(project.stats.totalFiles >= 10, "Should scan TS/TSX files");
    assert.ok(project.stats.totalFunctions >= 15, "Should extract functions & nested handlers");
    assert.ok(project.stats.httpRoutes >= 4, "Should discover Express routes");

    // 1. Verify countries.controller.ts::getById detailed CFG
    const getById = Object.values(project.functions).find(
      (f) => f.name === "getById" && f.relativePath.endsWith("countries.controller.ts")
    );
    assert.ok(getById, "Should find countries.controller.ts::getById");
    assert.ok(getById.isAsync);
    assert.ok(getById.cyclomaticComplexity >= 3, `Expected CC >= 3, got ${getById.cyclomaticComplexity}`);
    assert.ok(getById.nodes.some((n) => n.kind === "try"), "Should have TRY node");
    assert.ok(getById.nodes.some((n) => n.kind === "catch"), "Should have CATCH node");
    assert.ok(
      getById.nodes.filter((n) => n.kind === "decision").length >= 2,
      "Should have >= 2 IF decision nodes"
    );
    assert.ok(
      getById.nodes.some((n) => n.badge === "RES 404"),
      "Should classify res.status(404).json as RES 404"
    );
    assert.ok(
      getById.nodes.some((n) => n.targetFunctionName === "getCountryById"),
      "Should resolve call to service.getCountryById"
    );

    // 2. Verify End-to-End Swimlane & Sequence Trace from Frontend UI -> Proxy -> Backend -> DB
    const openDetailFlow = Object.values(project.endToEndFlows).find(
      (fl) => fl.title === "App.openDetail" || fl.title === "GET /countries/:id"
    );
    assert.ok(openDetailFlow, "Should build End-to-End flow for detail request");
    assert.ok(openDetailFlow.layers.includes("backend"), "Should include backend lane");
    assert.ok(openDetailFlow.layers.includes("database"), "Should include database lane");
    assert.ok(
      openDetailFlow.steps.some((s) => s.sqlTable === "countries"),
      "Should trace all the way down to SQL table 'countries'"
    );
    assert.ok(
      openDetailFlow.sequence.participants.length >= 4,
      "Sequence diagram should include full participant chain"
    );
    assert.ok(
      openDetailFlow.sequence.messages.length >= 6,
      "Sequence diagram should include request and return arrows"
    );

    // 3. Verify Layout Engine & Mermaid Export produce valid output
    const fcLayout = layoutFlowchart(getById, project, "smart", "TD", new Set());
    assert.ok(fcLayout.width > 0 && fcLayout.height > 0);
    assert.ok(fcLayout.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y)));

    const swLayout = layoutSwimlane(openDetailFlow, project, "LR", new Set());
    assert.equal(swLayout.lanes.length, openDetailFlow.layers.length);
    assert.ok(swLayout.edges.length >= 3);

    const seqLayout = layoutSequence(openDetailFlow);
    assert.equal(seqLayout.participants.length, openDetailFlow.sequence.participants.length);

    const mmdFlow = exportFlowchartToMermaid(
      fcLayout.preparedNodes,
      fcLayout.preparedEdges,
      "TD",
      "semantic"
    );
    assert.ok(mmdFlow.startsWith("flowchart TD"));

    const mmdSwim = exportSwimlaneToMermaid(openDetailFlow, "LR");
    assert.ok(mmdSwim.includes("subgraph backend"));

    const mmdSeq = exportSequenceToMermaid(openDetailFlow);
    assert.ok(mmdSeq.startsWith("sequenceDiagram"));
  });
});

describe("Visual Flow Explorer Analyzer — Synthetic Edge Cases", () => {
  it("detects loops, switch without default, dead code, unprotected await, complexity, and detail grouping", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-explorer-test-"));
    try {
      const sampleFile = path.join(tmpDir, "edgeCases.ts");
      fs.writeFileSync(
        sampleFile,
        `
export async function complexPipeline(items: string[], mode: string) {
  const a = 1;
  const b = 2;
  const c = a + b;
  let total = c;

  for (const item of items) {
    if (item === "skip") {
      continue;
    }
    if (item === "stop") {
      break;
    }
    total += item.length;
  }

  switch (mode) {
    case "fast":
      total *= 2;
      break;
    case "slow":
      total += 10;
      break;
  }

  let tries = 0;
  while (tries < 3) {
    tries++;
  }

  const fetched = await Promise.resolve(total);
  if (fetched > 100 && mode !== "none" || total < 0) {
    return fetched;
    const deadVar = 42;
  }

  return total;
}
`,
        "utf8"
      );

      const project = await analyzeFlowProject(tmpDir);
      const fn = Object.values(project.functions).find(
        (f) => f.name === "complexPipeline"
      );
      assert.ok(fn, "Should extract complexPipeline");

      // Loops
      assert.ok(fn.nodes.some((n) => n.badge === "FOR..OF"), "Should build FOR..OF loop node");
      assert.ok(fn.nodes.some((n) => n.badge === "WHILE"), "Should build WHILE loop node");
      assert.ok(
        fn.edges.some((e) => e.kind === "loop-back"),
        "Should wire loop-back edges"
      );

      // Detail level compression: Detailed > Smart >= Compact
      const detailed = prepareCfgForDetail(fn.nodes, fn.edges, "detailed");
      const smart = prepareCfgForDetail(fn.nodes, fn.edges, "smart");
      const compact = prepareCfgForDetail(fn.nodes, fn.edges, "compact");
      assert.ok(
        smart.nodes.length < detailed.nodes.length,
        `Smart grouping (${smart.nodes.length}) should reduce consecutive simple statements vs detailed (${detailed.nodes.length})`
      );
      assert.ok(
        compact.nodes.length <= smart.nodes.length,
        `Compact (${compact.nodes.length}) should have <= Smart (${smart.nodes.length}) nodes`
      );

      // Diagnostics
      assert.ok(
        project.diagnostics.some((d) => d.category === "unreachable-code"),
        "Should detect unreachable statement after return"
      );
      assert.ok(
        project.diagnostics.some((d) => d.category === "missing-switch-default"),
        "Should detect switch without default clause"
      );
      assert.ok(
        project.diagnostics.some((d) => d.category === "unprotected-await"),
        "Should detect unprotected await outside try/catch"
      );
      assert.ok(
        project.diagnostics.some((d) => d.category === "high-complexity"),
        `Should flag high cyclomatic complexity (CC=${fn.cyclomaticComplexity})`
      );

      // Verify layout with cycles & LR orientation does not infinite-loop or produce NaN
      const lrLayout = layoutFlowchart(fn, project, "smart", "LR", new Set());
      assert.ok(lrLayout.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y)));
      assert.ok(lrLayout.edges.some((e) => e.isBackEdge));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
