/**
 * Admin UI server — trigger pipeline services, view logs from Supabase.
 *
 * Run: bun ui/server.ts  (or `bun run ui`)
 */
import { join } from "node:path";
import { loadEnv } from "../lib/env";
import {
  getActivePipelineRun,
  getPipelineRun,
  getPipelineServiceRuns,
  getServiceRun,
  listPipelineRuns,
  listServiceRuns,
  type ServiceType,
} from "../lib/pipeline-db";
import {
  getRunnerStatus,
  PIPELINE_STEPS,
  startPipelineInBackground,
  startServiceInBackground,
  stopRunning,
} from "../lib/service-runner";

const env = loadEnv();
const publicDir = join(import.meta.dir, "public");

const SERVICE_LABELS: Record<ServiceType, string> = {
  discover: "Discover Jobs",
  scrape: "Scrape Pages",
  extract: "Extract with AI",
};

const STEP_LABELS: Record<ServiceType, string> = {
  discover: "Discover",
  scrape: "Scrape",
  extract: "Extract",
};

function stepIndex(step: ServiceType | null): number {
  if (!step) return 0;
  return PIPELINE_STEPS.indexOf(step) + 1;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function error(message: string, status = 400): Response {
  return json({ error: message }, status);
}

async function serveStatic(pathname: string): Promise<Response | null> {
  const safePath = pathname === "/" ? "/index.html" : pathname;
  const filePath = join(publicDir, safePath.replace(/^\//, ""));

  if (!filePath.startsWith(publicDir)) return null;

  const file = Bun.file(filePath);
  if (!(await file.exists())) return null;

  const ext = safePath.split(".").pop() ?? "";
  const types: Record<string, string> = {
    html: "text/html; charset=utf-8",
    css: "text/css; charset=utf-8",
    js: "application/javascript; charset=utf-8",
  };

  return new Response(file, {
    headers: { "Content-Type": types[ext] ?? "application/octet-stream" },
  });
}

async function handleApi(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  // CORS preflight for cross-origin (e.g. localhost vs 127.0.0.1)
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      },
    });
  }

  // GET /api/status
  if (req.method === "GET" && path === "/api/status") {
    const runner = getRunnerStatus();
    const activePipeline = await getActivePipelineRun();

    let pipelineSteps: Awaited<ReturnType<typeof getPipelineServiceRuns>> = [];
    if (activePipeline) {
      pipelineSteps = await getPipelineServiceRuns(activePipeline.id);
    }

    let activeRun = null;
    if (runner.activeServiceRunId) {
      activeRun = await getServiceRun(runner.activeServiceRunId);
    }

    const currentStep = activePipeline?.current_step ?? runner.activeServiceType;
    const inPipeline = Boolean(activePipeline && runner.pipelineRunning);

    return json({
      runner,
      activePipeline,
      pipelineSteps,
      activeRun,
      live: {
        isRunning: runner.serviceRunning || runner.pipelineRunning,
        serviceType: runner.activeServiceType,
        serviceRunId: runner.activeServiceRunId,
        inPipeline,
        currentStep,
        stepNumber: inPipeline ? stepIndex(currentStep) : null,
        totalSteps: inPipeline ? PIPELINE_STEPS.length : null,
        stepLabel: currentStep ? STEP_LABELS[currentStep] : null,
        serviceLabel: runner.activeServiceType
          ? SERVICE_LABELS[runner.activeServiceType]
          : null,
      },
    });
  }

  // GET /api/runs
  if (req.method === "GET" && path === "/api/runs") {
    const limit = Number(url.searchParams.get("limit") ?? "50");
    const runs = await listServiceRuns(limit);
    return json({ runs });
  }

  // GET /api/runs/:id
  const runMatch = path.match(/^\/api\/runs\/([0-9a-f-]+)$/);
  if (req.method === "GET" && runMatch) {
    const run = await getServiceRun(runMatch[1]!);
    if (!run) return error("Run not found", 404);
    return json({ run });
  }

  // GET /api/runs/:id/download
  const downloadMatch = path.match(/^\/api\/runs\/([0-9a-f-]+)\/download$/);
  if (req.method === "GET" && downloadMatch) {
    const run = await getServiceRun(downloadMatch[1]!);
    if (!run) return error("Run not found", 404);

    const filename = `${run.service_type}-${run.started_at.replace(/[:.]/g, "-")}.txt`;
    return new Response(run.log_content, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    });
  }

  // POST /api/services/:type
  const serviceMatch = path.match(/^\/api\/services\/(discover|scrape|extract)$/);
  if (req.method === "POST" && serviceMatch) {
    const serviceType = serviceMatch[1] as ServiceType;
    const runner = getRunnerStatus();
    if (runner.serviceRunning || runner.pipelineRunning) {
      return error("Another service or pipeline is already running.", 409);
    }

    const serviceRunId = await startServiceInBackground(serviceType);

    return json({
      message: `${SERVICE_LABELS[serviceType]} started`,
      serviceType,
      serviceRunId,
    });
  }

  // POST /api/pipeline/run
  if (req.method === "POST" && path === "/api/pipeline/run") {
    const runner = getRunnerStatus();
    if (runner.serviceRunning || runner.pipelineRunning) {
      return error("Another service or pipeline is already running.", 409);
    }

    const pipelineRunId = await startPipelineInBackground();

    return json({
      message: "Full pipeline started (discover → scrape → extract)",
      pipelineRunId,
    });
  }

  // POST or GET /api/stop
  if ((req.method === "POST" || req.method === "GET") && path === "/api/stop") {
    const result = await stopRunning();
    if (!result.stopped) {
      return error(result.message, 409);
    }
    return json(result);
  }

  // GET /api/pipelines
  if (req.method === "GET" && path === "/api/pipelines") {
    const pipelines = await listPipelineRuns(20);
    return json({ pipelines });
  }

  // GET /api/pipelines/:id
  const pipelineMatch = path.match(/^\/api\/pipelines\/([0-9a-f-]+)$/);
  if (req.method === "GET" && pipelineMatch) {
    const pipeline = await getPipelineRun(pipelineMatch[1]!);
    if (!pipeline) return error("Pipeline not found", 404);
    const steps = await getPipelineServiceRuns(pipeline.id);
    return json({ pipeline, steps });
  }

  return error("Not found", 404);
}

const server = Bun.serve({
  port: env.uiPort,
  async fetch(req) {
    const url = new URL(req.url);

    if (url.pathname.startsWith("/api/")) {
      try {
        const response = await handleApi(req);
        response.headers.set("Access-Control-Allow-Origin", "*");
        return response;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("API error:", message);
        const errResponse = error(message, 500);
        errResponse.headers.set("Access-Control-Allow-Origin", "*");
        return errResponse;
      }
    }

    const staticResponse = await serveStatic(url.pathname);
    if (staticResponse) return staticResponse;

    return new Response("Not found", { status: 404 });
  },
});

console.log(`Career Scraper UI → http://localhost:${server.port}`);
console.log(`Stop endpoint → POST http://localhost:${server.port}/api/stop`);
