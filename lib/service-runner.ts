import { join } from "node:path";
import {
  createPipelineRun,
  createServiceRun,
  cancelServiceRun,
  finishPipelineRun,
  getActivePipelineRun,
  getRunningServiceRuns,
  updatePipelineStep,
  type ServiceType,
} from "./pipeline-db";

const SERVICE_SCRIPTS: Record<ServiceType, string> = {
  discover: "index.ts",
  scrape: "scrape-pending.ts",
  extract: "extract-pending.ts",
};

export const PIPELINE_STEPS: ServiceType[] = ["discover", "scrape", "extract"];

type RunningService = {
  serviceType: ServiceType;
  serviceRunId: string;
  pipelineRunId: string | null;
  process: ReturnType<typeof Bun.spawn>;
};

let activeService: RunningService | null = null;
let activePipelineId: string | null = null;
let pipelineCancelRequested = false;

const STOP_EXIT_CODES = new Set([130, 143, 137]);

function projectRoot(): string {
  return join(import.meta.dir, "..");
}

function isServiceRunning(): boolean {
  if (!activeService) return false;
  if (activeService.process.exitCode !== null) {
    activeService = null;
    return false;
  }
  return true;
}

async function waitForProcess(
  proc: ReturnType<typeof Bun.spawn>,
): Promise<number> {
  const code = await proc.exited;
  return code ?? 1;
}

function spawnService(
  serviceType: ServiceType,
  serviceRunId: string,
  pipelineRunId?: string,
): ReturnType<typeof Bun.spawn> {
  const script = SERVICE_SCRIPTS[serviceType];
  const cwd = projectRoot();

  return Bun.spawn(["bun", script], {
    cwd,
    env: {
      ...process.env,
      SERVICE_RUN_ID: serviceRunId,
      PIPELINE_RUN_ID: pipelineRunId ?? "",
    },
    stdout: "ignore",
    stderr: "ignore",
    detached: false,
  });
}

function killProcess(proc: ReturnType<typeof Bun.spawn>): void {
  if (proc.exitCode !== null) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    // process may have already exited
  }

  setTimeout(() => {
    if (proc.exitCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }, 4000);
}

/** Run a single service script and wait until it finishes. */
export async function runService(
  serviceType: ServiceType,
  pipelineRunId?: string,
  existingRunId?: string,
): Promise<{ serviceRunId: string; exitCode: number }> {
  if (isServiceRunning()) {
    throw new Error(
      `${activeService!.serviceType} is already running. Wait for it to finish.`,
    );
  }

  const serviceRunId =
    existingRunId ?? (await createServiceRun(serviceType, pipelineRunId));
  const proc = spawnService(serviceType, serviceRunId, pipelineRunId);

  activeService = {
    serviceType,
    serviceRunId,
    pipelineRunId: pipelineRunId ?? null,
    process: proc,
  };

  const exitCode = await waitForProcess(proc);
  activeService = null;

  return { serviceRunId, exitCode };
}

/** Create a service run row and spawn the script without waiting. */
export async function launchService(
  serviceType: ServiceType,
  pipelineRunId?: string,
): Promise<string> {
  if (isServiceRunning()) {
    throw new Error(
      `${activeService!.serviceType} is already running. Wait for it to finish.`,
    );
  }

  const serviceRunId = await createServiceRun(serviceType, pipelineRunId);
  const proc = spawnService(serviceType, serviceRunId, pipelineRunId);

  activeService = {
    serviceType,
    serviceRunId,
    pipelineRunId: pipelineRunId ?? null,
    process: proc,
  };

  void waitForProcess(proc).finally(() => {
    if (activeService?.serviceRunId === serviceRunId) {
      activeService = null;
    }
  });

  return serviceRunId;
}

/** Create pipeline run and execute steps in background. Returns pipelineRunId immediately. */
export async function launchPipeline(): Promise<string> {
  if (isServiceRunning()) {
    throw new Error("A service is already running.");
  }
  if (activePipelineId) {
    throw new Error("A pipeline is already running.");
  }

  const pipelineRunId = await createPipelineRun();
  activePipelineId = pipelineRunId;
  pipelineCancelRequested = false;

  void (async () => {
    try {
      for (const step of PIPELINE_STEPS) {
        if (pipelineCancelRequested) {
          await finishPipelineRun(
            pipelineRunId,
            "cancelled",
            "Stopped by user",
          );
          return;
        }

        await updatePipelineStep(pipelineRunId, step);
        const { exitCode } = await runService(step, pipelineRunId);

        if (pipelineCancelRequested) {
          await finishPipelineRun(
            pipelineRunId,
            "cancelled",
            "Stopped by user",
          );
          return;
        }

        if (exitCode !== 0) {
          const stopped = STOP_EXIT_CODES.has(exitCode);
          await finishPipelineRun(
            pipelineRunId,
            stopped ? "cancelled" : "failed",
            stopped
              ? "Stopped by user"
              : `${step} exited with code ${exitCode}`,
          );
          return;
        }
      }

      if (!pipelineCancelRequested) {
        await finishPipelineRun(pipelineRunId, "success");
      }
    } catch (err) {
      if (pipelineCancelRequested) {
        await finishPipelineRun(pipelineRunId, "cancelled", "Stopped by user");
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      await finishPipelineRun(pipelineRunId, "failed", message);
    } finally {
      activePipelineId = null;
      pipelineCancelRequested = false;
    }
  })();

  return pipelineRunId;
}

export function getRunnerStatus(): {
  serviceRunning: boolean;
  activeServiceType: ServiceType | null;
  activeServiceRunId: string | null;
  pipelineRunning: boolean;
  activePipelineId: string | null;
} {
  return {
    serviceRunning: isServiceRunning(),
    activeServiceType: activeService?.serviceType ?? null,
    activeServiceRunId: activeService?.serviceRunId ?? null,
    pipelineRunning: activePipelineId !== null,
    activePipelineId,
  };
}

/** Fire-and-forget wrapper for API handlers. Returns serviceRunId immediately. */
export async function startServiceInBackground(
  serviceType: ServiceType,
): Promise<string> {
  return launchService(serviceType);
}

export function startPipelineInBackground(): Promise<string> {
  return launchPipeline();
}

/** Stop the currently running service and/or pipeline. */
export async function stopRunning(): Promise<{
  stopped: boolean;
  message: string;
}> {
  const hadService = isServiceRunning();
  const hadPipeline = activePipelineId !== null;

  if (hadService || hadPipeline) {
    pipelineCancelRequested = true;

    if (activeService?.process) {
      killProcess(activeService.process);
    }

    if (hadPipeline && activePipelineId && !hadService) {
      await finishPipelineRun(activePipelineId, "cancelled", "Stopped by user");
      activePipelineId = null;
      pipelineCancelRequested = false;
    }

    return {
      stopped: true,
      message: hadPipeline
        ? "Pipeline stop requested — current step will be interrupted."
        : "Service stop requested — waiting for process to exit.",
    };
  }

  // Fallback when UI server restarted but DB still shows running jobs
  const activePipeline = await getActivePipelineRun();
  const runningRuns = await getRunningServiceRuns();

  if (!activePipeline && runningRuns.length === 0) {
    return { stopped: false, message: "Nothing is running." };
  }

  if (activePipeline) {
    await finishPipelineRun(activePipeline.id, "cancelled", "Stopped by user");
  }

  for (const run of runningRuns) {
    await cancelServiceRun(run.id);
  }

  activePipelineId = null;
  pipelineCancelRequested = false;

  return {
    stopped: true,
    message:
      "Stopped tracked runs in the database. Restart the UI server if a background process is still active.",
  };
}
