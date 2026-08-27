import { createSupabase } from "./supabase";

export type ServiceType = "discover" | "scrape" | "extract";
export type RunOutcome = "running" | "success" | "failed" | "partial";
export type PipelineStatus = "running" | "success" | "failed" | "cancelled";

export type ServiceRunRow = {
  id: string;
  pipeline_run_id: string | null;
  service_type: ServiceType;
  outcome: RunOutcome;
  started_at: string;
  finished_at: string | null;
  log_content: string;
  r2_url: string | null;
  line_count: number;
  error: string | null;
};

export type PipelineRunRow = {
  id: string;
  status: PipelineStatus;
  current_step: ServiceType | null;
  started_at: string;
  finished_at: string | null;
  error: string | null;
};

function getFirst20Lines(logContent: string): string {
  return logContent.split("\n").slice(0, 20).join("\n");
}

/** Map run-report kind → DB service_type. */
export function reportKindToServiceType(
  kind: "jobs" | "job-listing" | "extract",
): ServiceType {
  if (kind === "jobs") return "discover";
  if (kind === "job-listing") return "scrape";
  return "extract";
}

export async function createServiceRun(
  serviceType: ServiceType,
  pipelineRunId?: string,
): Promise<string> {
  const supabase = createSupabase();
  const { data, error } = await supabase
    .from("service_runs")
    .insert({
      service_type: serviceType,
      pipeline_run_id: pipelineRunId ?? null,
      outcome: "running",
    })
    .select("id")
    .single();

  if (error || !data) {
    throw new Error(
      `Failed to create service run: ${error?.message ?? "no data"}`,
    );
  }
  return data.id;
}

export async function finishServiceRun(
  runId: string,
  payload: {
    outcome: RunOutcome;
    logContent: string;
    r2Url?: string | null;
    lineCount: number;
    error?: string | null;
  },
): Promise<void> {
  const supabase = createSupabase();
  const { error } = await supabase
    .from("service_runs")
    .update({
      outcome: payload.outcome,
      finished_at: new Date().toISOString(),
      log_content: getFirst20Lines(payload.logContent),
      r2_url: payload.r2Url ?? null,
      line_count: payload.lineCount,
      error: payload.error ?? null,
    })
    .eq("id", runId);

  if (error) {
    console.error(`Failed to update service run ${runId}: ${error.message}`);
  }
}

/** Mark a running service as stopped from the UI. */
export async function cancelServiceRun(
  runId: string,
  reason = "Stopped by user",
): Promise<void> {
  const supabase = createSupabase();
  const { data } = await supabase
    .from("service_runs")
    .select("log_content, line_count")
    .eq("id", runId)
    .maybeSingle();

  const { error } = await supabase
    .from("service_runs")
    .update({
      outcome: "failed",
      finished_at: new Date().toISOString(),
      log_content: getFirst20Lines(data?.log_content ?? ""),
      line_count: data?.line_count ?? 0,
      error: reason,
    })
    .eq("id", runId)
    .eq("outcome", "running");

  if (error) {
    console.error(`Failed to cancel service run ${runId}: ${error.message}`);
  }
}

export async function getRunningServiceRuns(): Promise<ServiceRunRow[]> {
  const supabase = createSupabase();
  const { data, error } = await supabase
    .from("service_runs")
    .select("*")
    .eq("outcome", "running")
    .order("started_at", { ascending: false });

  if (error) throw new Error(error.message);
  return (data ?? []) as ServiceRunRow[];
}

/** Push in-progress log content while a service is still running. */
export async function updateServiceRunLog(
  runId: string,
  logContent: string,
  lineCount: number,
): Promise<void> {
  const supabase = createSupabase();
  const { error } = await supabase
    .from("service_runs")
    .update({
      log_content: getFirst20Lines(logContent),
      line_count: lineCount,
    })
    .eq("id", runId)
    .eq("outcome", "running");

  if (error) {
    console.error(`Failed to flush live log for ${runId}: ${error.message}`);
  }
}

export async function createPipelineRun(): Promise<string> {
  const supabase = createSupabase();
  const { data, error } = await supabase
    .from("pipeline_runs")
    .insert({
      status: "running",
      current_step: "discover",
    })
    .select("id")
    .single();

  if (error || !data) {
    throw new Error(
      `Failed to create pipeline run: ${error?.message ?? "no data"}`,
    );
  }
  return data.id;
}

export async function updatePipelineStep(
  pipelineRunId: string,
  step: ServiceType,
): Promise<void> {
  const supabase = createSupabase();
  await supabase
    .from("pipeline_runs")
    .update({ current_step: step })
    .eq("id", pipelineRunId);
}

export async function finishPipelineRun(
  pipelineRunId: string,
  status: PipelineStatus,
  error?: string,
): Promise<void> {
  const supabase = createSupabase();
  await supabase
    .from("pipeline_runs")
    .update({
      status,
      finished_at: new Date().toISOString(),
      current_step: null,
      error: error ?? null,
    })
    .eq("id", pipelineRunId);
}

export async function listServiceRuns(limit = 50): Promise<ServiceRunRow[]> {
  const supabase = createSupabase();
  const { data, error } = await supabase
    .from("service_runs")
    .select("*")
    .order("started_at", { ascending: false })
    .limit(limit);

  if (error) throw new Error(error.message);
  return (data ?? []) as ServiceRunRow[];
}

export async function getServiceRun(id: string): Promise<ServiceRunRow | null> {
  const supabase = createSupabase();
  const { data, error } = await supabase
    .from("service_runs")
    .select("*")
    .eq("id", id)
    .maybeSingle();

  if (error) throw new Error(error.message);
  return data as ServiceRunRow | null;
}

export async function getActivePipelineRun(): Promise<PipelineRunRow | null> {
  const supabase = createSupabase();
  const { data, error } = await supabase
    .from("pipeline_runs")
    .select("*")
    .eq("status", "running")
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(error.message);
  return data as PipelineRunRow | null;
}

export async function getPipelineRun(
  id: string,
): Promise<PipelineRunRow | null> {
  const supabase = createSupabase();
  const { data, error } = await supabase
    .from("pipeline_runs")
    .select("*")
    .eq("id", id)
    .maybeSingle();

  if (error) throw new Error(error.message);
  return data as PipelineRunRow | null;
}

export async function getPipelineServiceRuns(
  pipelineRunId: string,
): Promise<ServiceRunRow[]> {
  const supabase = createSupabase();
  const { data, error } = await supabase
    .from("service_runs")
    .select("*")
    .eq("pipeline_run_id", pipelineRunId)
    .order("started_at", { ascending: true });

  if (error) throw new Error(error.message);
  return (data ?? []) as ServiceRunRow[];
}

export async function listPipelineRuns(limit = 20): Promise<PipelineRunRow[]> {
  const supabase = createSupabase();
  const { data, error } = await supabase
    .from("pipeline_runs")
    .select("*")
    .order("started_at", { ascending: false })
    .limit(limit);

  if (error) throw new Error(error.message);
  return (data ?? []) as PipelineRunRow[];
}
