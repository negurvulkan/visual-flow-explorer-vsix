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

describe("Visual Flow Explorer v1.1.0 — Modern Stacks (Next.js, NestJS, Fastify, Hono, Prisma, Supabase, Drizzle, Vue/Svelte, Nginx)", () => {
  it("traces Vue/Svelte -> Nginx/Next -> Next.js/NestJS/Fastify/Hono -> Prisma/Supabase/Drizzle end-to-end", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vfe-v11-test-"));
    try {
      fs.mkdirSync(path.join(tmpDir, "frontend/src/components"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "src/app/api/users/[id]"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "backend/src/orders"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "backend/src/items"), { recursive: true });

      // 1. Vue SFC calling Next.js App Router API route
      fs.writeFileSync(
        path.join(tmpDir, "frontend/src/components/UserProfile.vue"),
        `<template><div>{{ user }}</div></template>
<script setup lang="ts">
export async function loadUser(id: string) {
  const data = await $fetch(\`/api/users/\${id}\`);
  return data;
}
</script>`,
        "utf8"
      );

      // 2. Next.js App Router API route using Prisma + NextResponse
      fs.writeFileSync(
        path.join(tmpDir, "src/app/api/users/[id]/route.ts"),
        `import { NextResponse } from "next/server";
export async function GET(_req: Request, ctx: { params: { id: string } }) {
  const user = await prisma.user.findUnique({ where: { id: ctx.params.id } });
  if (!user) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return NextResponse.json(user);
}`,
        "utf8"
      );

      // 3. Svelte SFC calling through Nginx proxy to NestJS controller -> service -> Supabase
      fs.writeFileSync(
        path.join(tmpDir, "frontend/src/components/OrderView.svelte"),
        `<script lang="ts">
export async function fetchOrder(id: string) {
  const res = await fetch(\`/gw/orders/\${id}\`);
  return res.json();
}
</script>
<main>Order</main>`,
        "utf8"
      );

      fs.writeFileSync(
        path.join(tmpDir, "nginx.conf"),
        `server {
  location /gw/ {
    proxy_pass http://backend:3000/;
  }
}`,
        "utf8"
      );

      fs.writeFileSync(
        path.join(tmpDir, "backend/src/orders/orders.service.ts"),
        `export class OrdersService {
  async findOrder(id: string) {
    const res = await supabase.from("orders").select("*");
    return res.data;
  }
}`,
        "utf8"
      );

      fs.writeFileSync(
        path.join(tmpDir, "backend/src/orders/orders.controller.ts"),
        `import { OrdersService } from "./orders.service";
@Controller("orders")
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  @Get(":id")
  async getOne(id: string) {
    return await this.ordersService.findOrder(id);
  }
}`,
        "utf8"
      );

      // 4. Hono + Drizzle ORM route
      fs.writeFileSync(
        path.join(tmpDir, "backend/src/items/items.routes.ts"),
        `const app = new Hono();
app.get("/items", async (c) => {
  const rows = await db.select().from(items);
  return c.json(rows, 200);
});`,
        "utf8"
      );

      const project = await analyzeFlowProject(tmpDir);

      // Verify Vue SFC extraction & line accuracy
      const loadUser = Object.values(project.functions).find(
        (f) => f.name === "loadUser" && f.relativePath.endsWith("UserProfile.vue")
      );
      assert.ok(loadUser, "Should extract loadUser from UserProfile.vue");
      assert.equal(loadUser.startLine, 3, "Should preserve exact line number in .vue SFC");

      // Verify Vue -> Next.js App Router -> Prisma E2E trace
      const vueE2E = Object.values(project.endToEndFlows).find(
        (fl) => fl.title === "loadUser"
      );
      assert.ok(vueE2E, "Should build E2E flow for Vue loadUser");
      assert.ok(
        vueE2E.steps.some((s) => s.httpPath === "/api/users/:id"),
        "Should match Next.js App Router route /api/users/:id"
      );
      assert.ok(
        vueE2E.steps.some((s) => s.sqlTable === "user" && s.sqlOp === "SELECT"),
        "Should trace Prisma prisma.user.findUnique to database lane"
      );

      // Verify Svelte -> Nginx Proxy -> NestJS Controller -> Constructor-DI Service -> Supabase E2E trace
      const svelteE2E = Object.values(project.endToEndFlows).find(
        (fl) => fl.title === "fetchOrder"
      );
      assert.ok(svelteE2E, "Should build E2E flow for Svelte fetchOrder");
      assert.ok(
        svelteE2E.steps.some((s) => s.badge === "NGINX PROXY"),
        "Should route through Nginx reverse proxy"
      );
      assert.ok(
        svelteE2E.steps.some((s) => s.title === "OrdersController.getOne"),
        "Should reach NestJS @Controller/@Get handler"
      );
      assert.ok(
        svelteE2E.steps.some((s) => s.title === "OrdersService.findOrder"),
        "Should resolve constructor-injected this.ordersService.findOrder()"
      );
      assert.ok(
        svelteE2E.steps.some((s) => s.sqlTable === "orders" && s.sqlOp === "SELECT"),
        "Should trace Supabase .from('orders').select() to database lane"
      );

      // Verify Hono + Drizzle route
      const honoRoute = project.entryPoints.find(
        (e) => e.kind === "http-route" && e.httpPath === "/items"
      );
      assert.ok(honoRoute, "Should discover Hono GET /items route");
      const honoFlow = honoRoute.endToEndFlowId
        ? project.endToEndFlows[honoRoute.endToEndFlowId]
        : undefined;
      assert.ok(
        honoFlow?.steps.some((s) => s.sqlTable === "items" && s.sqlOp === "SELECT"),
        "Should trace Drizzle db.select().from(items) to database lane"
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Visual Flow Explorer v1.2.0 — Python (FastAPI, Flask, Django, SQLAlchemy, Polyglot E2E)", () => {
  it("builds Python CFGs (if/elif/else, loops, match/case, try/except/finally) and traces React -> Vite -> FastAPI -> SQLAlchemy & Django/Flask", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vfe-py-test-"));
    try {
      fs.mkdirSync(path.join(tmpDir, "frontend/src"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "backend/app/routers"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "backend/app/services"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "backend/django_app"), { recursive: true });

      // React/TS Frontend calling Python FastAPI via Vite Proxy
      fs.writeFileSync(
        path.join(tmpDir, "frontend/vite.config.ts"),
        `export default { server: { proxy: { "/api": { target: "http://backend:8000", rewrite: (p) => p.replace(/^\\/api/, "") } } } };`
      );
      fs.writeFileSync(
        path.join(tmpDir, "frontend/src/api.ts"),
        `export async function fetchPyUser(id: number) {
  const res = await fetch(\`/api/users/\${id}\`);
  return res.json();
}`
      );

      // FastAPI main.py mounting router
      fs.writeFileSync(
        path.join(tmpDir, "backend/app/main.py"),
        `from fastapi import FastAPI
from .routers import users

app = FastAPI()
app.include_router(users.router)
`
      );

      // FastAPI router with if/try/except/raise HTTPException
      fs.writeFileSync(
        path.join(tmpDir, "backend/app/routers/users.py"),
        `from fastapi import APIRouter, HTTPException
from ..services.user_service import get_user_by_id

router = APIRouter(prefix="/users")

@router.get("/{user_id}")
async def read_user(user_id: int):
    try:
        if user_id <= 0:
            raise HTTPException(status_code=400, detail="Invalid ID")
        user = await get_user_by_id(user_id)
        if not user:
            raise HTTPException(status_code=404, detail="Not found")
        return user
    except ValueError as exc:
        raise HTTPException(status_code=500, detail=str(exc))
`
      );

      // Python service with SQLAlchemy + rich control flow (elif, for, match without _, dead code, stub)
      fs.writeFileSync(
        path.join(tmpDir, "backend/app/services/user_service.py"),
        `from sqlalchemy import select

async def get_user_by_id(user_id: int):
    result = await session.execute(select(User).where(User.id == user_id))
    return result.scalars().first()

def classify_scores(scores: list[int], tier: str) -> int:
    total = 0
    for s in scores:
        if s < 0:
            continue
        elif s > 100:
            break
        else:
            total += s
    match tier:
        case "gold":
            return total * 2
            unreachable_x = 1
        case "silver":
            return total
    return total

def unimplemented_stub():
    pass
`
      );

      // Django urls.py + views.py with Django ORM
      fs.writeFileSync(
        path.join(tmpDir, "backend/django_app/views.py"),
        `def get_post(request, post_id):
    post = Post.objects.get(id=post_id)
    return JsonResponse({"id": post.id})
`
      );
      fs.writeFileSync(
        path.join(tmpDir, "backend/django_app/urls.py"),
        `from . import views
urlpatterns = [
    path("posts/<int:post_id>/", views.get_post),
]
`
      );

      const project = await analyzeFlowProject(tmpDir);

      // 1. Polyglot E2E: TS fetchPyUser -> Vite Proxy -> FastAPI read_user -> user_service.get_user_by_id -> DB user
      const polyE2E = Object.values(project.endToEndFlows).find(
        (fl) => fl.title === "fetchPyUser"
      );
      assert.ok(polyE2E, "Should build polyglot E2E flow from TS api.ts to Python FastAPI");
      assert.ok(polyE2E.layers.includes("frontend"));
      assert.ok(polyE2E.layers.includes("proxy"));
      assert.ok(polyE2E.layers.includes("backend"));
      assert.ok(polyE2E.layers.includes("database"));
      assert.ok(
        polyE2E.steps.some((s) => s.title === "read_user"),
        "Should trace into FastAPI read_user handler"
      );
      assert.ok(
        polyE2E.steps.some((s) => s.title === "get_user_by_id"),
        "Should trace into Python user_service.get_user_by_id"
      );
      assert.ok(
        polyE2E.steps.some((s) => s.sqlTable === "user" && s.sqlOp === "SELECT"),
        "Should trace SQLAlchemy select(User) to database lane"
      );

      // 2. Python CFG: classify_scores (FOR loop, IF/ELIF, MATCH, unreachable code, missing wildcard)
      const classifyFn = Object.values(project.functions).find(
        (f) => f.name === "classify_scores"
      );
      assert.ok(classifyFn, "Should extract Python classify_scores");
      assert.ok(classifyFn.nodes.some((n) => n.badge === "FOR"));
      assert.ok(classifyFn.nodes.some((n) => n.badge === "ELIF"));
      assert.ok(classifyFn.nodes.some((n) => n.badge === "MATCH"));
      assert.ok(classifyFn.edges.some((e) => e.kind === "loop-back"));
      assert.ok(
        project.diagnostics.some(
          (d) => d.category === "unreachable-code" && d.functionId === classifyFn.id
        ),
        "Should detect unreachable statement in Python match case"
      );
      assert.ok(
        project.diagnostics.some(
          (d) => d.category === "missing-switch-default" && d.functionId === classifyFn.id
        ),
        "Should detect Python match without wildcard `_`"
      );

      // 3. Python stub detection
      assert.ok(
        project.diagnostics.some(
          (d) => d.category === "stub-function" && d.title.includes("unimplemented_stub")
        ),
        "Should detect Python pass stub function"
      );

      // 4. Django route -> view -> Post.objects.get
      const djRoute = project.entryPoints.find(
        (e) => e.kind === "http-route" && e.httpPath === "/posts/:post_id"
      );
      assert.ok(djRoute, "Should discover Django route /posts/:post_id");
      const djFlow = djRoute.endToEndFlowId
        ? project.endToEndFlows[djRoute.endToEndFlowId]
        : undefined;
      assert.ok(
        djFlow?.steps.some((s) => s.sqlTable === "post" && s.sqlOp === "SELECT"),
        "Should trace Django Post.objects.get() to database lane"
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Visual Flow Explorer v1.3.0 — Go (Gin/GORM/net-http) & Java (Spring Boot/JPA)", () => {
  it("builds Go & Java CFGs and traces polyglot Frontend -> Proxy -> Go Gin/GORM & Java Spring Boot -> DB", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vfe-go-java-test-"));
    try {
      fs.mkdirSync(path.join(tmpDir, "frontend/src"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "go-backend/handler"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "go-backend/service"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "java-backend/src/main/java/com/acme/controller"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "java-backend/src/main/java/com/acme/service"), { recursive: true });

      // Shared Frontend + Vite Proxy
      fs.writeFileSync(
        path.join(tmpDir, "frontend/vite.config.ts"),
        `export default {
  server: {
    proxy: {
      "/api": { target: "http://backend:8080", rewrite: (p) => p.replace(/^\\/api/, "") }
    }
  }
};`
      );
      fs.writeFileSync(
        path.join(tmpDir, "frontend/src/api.ts"),
        `export async function loadBook(id: number) {
  const res = await fetch(\`/api/books/\${id}\`);
  return res.json();
}
export async function loadCustomer(id: number) {
  const res = await fetch(\`/api/customers/\${id}\`);
  return res.json();
}`
      );

      // Go Gin + GORM backend
      fs.writeFileSync(
        path.join(tmpDir, "go-backend/service/books.go"),
        `package service

func FindBook(id int, tags []string, mode string) (Book, error) {
    var book Book
    for _, t := range tags {
        if t == "" {
            continue
        }
    }
    switch mode {
    case "fast":
        db.First(&book, id)
    case "full":
        db.Find(&book)
    }
    return book, nil
}
`
      );
      fs.writeFileSync(
        path.join(tmpDir, "go-backend/handler/books.go"),
        `package handler

import (
    "net/http"
    "myapp/go-backend/service"
)

func GetBook(c *gin.Context) {
    defer logClose()
    go auditEvent()
    book, err := service.FindBook(1, nil, "fast")
    if err != nil {
        c.JSON(http.StatusNotFound, gin.H{"error": "missing"})
        return
    }
    c.JSON(http.StatusOK, book)
}
`
      );
      fs.writeFileSync(
        path.join(tmpDir, "go-backend/main.go"),
        `package main

import (
    "github.com/gin-gonic/gin"
    "myapp/go-backend/handler"
)

func main() {
    r := gin.Default()
    books := r.Group("/books")
    books.GET("/:id", handler.GetBook)
    r.Run(":8080")
}
`
      );

      // Java Spring Boot backend
      fs.writeFileSync(
        path.join(tmpDir, "java-backend/src/main/java/com/acme/service/CustomerService.java"),
        `package com.acme.service;

@Service
public class CustomerService {
    private final CustomerRepository customerRepository;

    public Customer findCustomer(Long id) {
        if (id == null) {
            throw new IllegalArgumentException("id required");
        }
        return customerRepository.findById(id).orElse(null);
    }
}
`
      );
      fs.writeFileSync(
        path.join(tmpDir, "java-backend/src/main/java/com/acme/controller/CustomerController.java"),
        `package com.acme.controller;

import com.acme.service.CustomerService;

@RestController
@RequestMapping("/customers")
public class CustomerController {
    private final CustomerService customerService;

    @GetMapping("/{id}")
    public ResponseEntity<Customer> getById(@PathVariable Long id) {
        try {
            Customer c = customerService.findCustomer(id);
            if (c == null) {
                return ResponseEntity.notFound().build();
            }
            return ResponseEntity.ok(c);
        } catch (Exception ex) {
            return ResponseEntity.badRequest().build();
        }
    }
}
`
      );

      const project = await analyzeFlowProject(tmpDir);

      // 1. Go E2E: loadBook -> Vite Proxy -> Gin GET /books/:id -> handler.GetBook -> service.FindBook -> GORM DB book
      const goE2E = Object.values(project.endToEndFlows).find(
        (fl) => fl.title === "loadBook"
      );
      assert.ok(goE2E, "Should build polyglot E2E flow for Go Gin loadBook");
      assert.ok(goE2E.layers.includes("frontend"));
      assert.ok(goE2E.layers.includes("proxy"));
      assert.ok(goE2E.layers.includes("backend"));
      assert.ok(goE2E.layers.includes("database"));
      assert.ok(goE2E.steps.some((s) => s.title === "GetBook"), "Should trace into Go handler GetBook");
      assert.ok(goE2E.steps.some((s) => s.title === "FindBook"), "Should trace into Go service FindBook");
      assert.ok(
        goE2E.steps.some((s) => s.sqlTable === "book" && s.sqlOp === "SELECT"),
        "Should trace GORM db.First(&book) to database lane"
      );

      // Verify Go CFG nodes (DEFER, GOROUTINE, FOR RANGE, SWITCH without default)
      const getBookFn = Object.values(project.functions).find((f) => f.name === "GetBook");
      assert.ok(getBookFn?.nodes.some((n) => n.badge === "DEFER"), "Should emit DEFER node");
      assert.ok(getBookFn?.nodes.some((n) => n.badge === "GOROUTINE"), "Should emit GOROUTINE node");
      assert.ok(getBookFn?.nodes.some((n) => n.badge === "RES 404"), "Should classify http.StatusNotFound as RES 404");

      const findBookFn = Object.values(project.functions).find((f) => f.name === "FindBook");
      assert.ok(findBookFn?.nodes.some((n) => n.badge === "FOR RANGE"), "Should emit FOR RANGE loop node");
      assert.ok(
        project.diagnostics.some(
          (d) => d.category === "missing-switch-default" && d.functionId === findBookFn?.id
        ),
        "Should flag Go switch without default"
      );

      // 2. Java Spring Boot E2E: loadCustomer -> Vite Proxy -> CustomerController.getById -> CustomerService.findCustomer -> JPA customer
      const javaE2E = Object.values(project.endToEndFlows).find(
        (fl) => fl.title === "loadCustomer"
      );
      assert.ok(javaE2E, "Should build polyglot E2E flow for Java Spring Boot loadCustomer");
      assert.ok(javaE2E.layers.includes("frontend"));
      assert.ok(javaE2E.layers.includes("proxy"));
      assert.ok(javaE2E.layers.includes("backend"));
      assert.ok(javaE2E.layers.includes("database"));
      assert.ok(
        javaE2E.steps.some((s) => s.title === "CustomerController.getById"),
        "Should trace into Spring Boot CustomerController.getById"
      );
      assert.ok(
        javaE2E.steps.some((s) => s.title === "CustomerService.findCustomer"),
        "Should resolve injected customerService.findCustomer()"
      );
      assert.ok(
        javaE2E.steps.some((s) => s.sqlTable === "customer" && s.sqlOp === "SELECT"),
        "Should trace Spring Data JPA customerRepository.findById() to database lane"
      );

      const ctrlFn = Object.values(project.functions).find(
        (f) => f.qualifiedName === "CustomerController.getById"
      );
      assert.ok(ctrlFn?.nodes.some((n) => n.kind === "try"));
      assert.ok(ctrlFn?.nodes.some((n) => n.kind === "catch"));
      assert.ok(ctrlFn?.nodes.some((n) => n.badge === "RES 404"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
