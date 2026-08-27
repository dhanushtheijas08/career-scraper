/**
 * AI extraction runner — processes scraped_jobs one at a time.
 *
 * Loop:
 * 1. Fetch next row where extract_status = pending
 * 2. Download HTML from R2 public URL to temp dir → markdown → Ollama JSON
 * 3. Insert jobs row + mark extract_status completed
 * 4. On any error → mark extract_status failed
 * 5. Repeat until no pending rows left
 */
import {
  logHtmlToMarkdownSizeReduction,
  withDownloadedHtml,
} from "./lib/html-download";
import { loadEnv, resolveAiModelRef } from "./lib/env";
import {
  extractJobFromMarkdown,
  htmlToMarkdown,
  parsePostedAt,
} from "./lib/job-extract";
import { notifyJobMatch, startTelegramBot } from "./lib/job-notify";
import { createSupabase, type ScrapedJobForExtract } from "./lib/supabase";
import { withRunReport } from "./lib/run-report";

/** Max jobs per run (0 = no limit, process entire pending queue). */
const MAX_JOBS = Number(process.env.EXTRACT_MAX_JOBS ?? "0");

const supabase = createSupabase();
const env = loadEnv();

async function fetchNextPending(): Promise<ScrapedJobForExtract | null> {
  const { data, error } = await supabase
    .from("scraped_jobs")
    .select("id, company_id, scrape_source_id, scrape_url, html")
    .eq("extract_status", "pending")
    .order("created_at", { ascending: true })
    .limit(1);

  if (error) {
    throw new Error(`Failed to load next pending row: ${error.message}`);
  }

  return (data?.[0] as ScrapedJobForExtract | undefined) ?? null;
}

async function markExtractCompleted(
  scrapedJobId: string,
  extractJson: Record<string, unknown>,
  durationSec: number,
  model: string,
): Promise<void> {
  const { error } = await supabase
    .from("scraped_jobs")
    .update({
      extract_status: "completed",
      extract_at: new Date().toISOString(),
      extract_duration_sec: durationSec,
      extract_json: extractJson,
      model,
      error: null,
    })
    .eq("id", scrapedJobId)
    .eq("extract_status", "pending");

  if (error) {
    throw new Error(
      `Failed to mark extract completed ${scrapedJobId}: ${error.message}`,
    );
  }
}

async function markExtractFailed(
  scrapedJobId: string,
  message: string,
  durationSec: number,
  model: string | null = null,
  extractJson: Record<string, unknown> | null = null,
): Promise<void> {
  const { error } = await supabase
    .from("scraped_jobs")
    .update({
      extract_status: "failed",
      extract_at: new Date().toISOString(),
      extract_duration_sec: durationSec,
      extract_json: extractJson,
      model,
      error: message.slice(0, 2000),
    })
    .eq("id", scrapedJobId)
    .eq("extract_status", "pending");

  if (error) {
    throw new Error(
      `Failed to mark extract failed ${scrapedJobId}: ${error.message}`,
    );
  }
}

async function insertJob(
  row: ScrapedJobForExtract,
  extracted: Awaited<ReturnType<typeof extractJobFromMarkdown>>,
): Promise<string> {
  if (!extracted.title?.trim()) {
    throw new Error("Extracted title is missing");
  }

  const payload = {
    company_id: row.company_id,
    source_id: row.id,
    external_url: row.scrape_url,
    external_job_id: extracted.external_job_id,
    title: extracted.title.trim(),
    description_text: extracted.description_text,
    location: extracted.location,
    is_remote: extracted.is_remote,
    department: extracted.department,
    posted_at: parsePostedAt(extracted.posted_at),
    pay_range: extracted.pay_range,
    experience: extracted.experience,
    skills: extracted.skills,
    is_job_match: extracted.isJobMatch,
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from("jobs")
    .upsert(payload, { onConflict: "source_id" })
    .select("id")
    .single();

  if (error || !data) {
    throw new Error(
      `Failed to insert job for ${row.id}: ${error?.message ?? "no data"}`,
    );
  }

  return data.id;
}

async function processOne(row: ScrapedJobForExtract): Promise<"ok" | "fail"> {
  const startedAt = Date.now();
  // DB format: "provider/model-id" (e.g. openrouter/nvidia/nemotron-...)
  const modelRef = resolveAiModelRef(env);

  try {
    if (!row.html?.trim()) {
      throw new Error("No HTML URL on scraped_jobs row");
    }

    let extracted!: Awaited<ReturnType<typeof extractJobFromMarkdown>>;

    await withDownloadedHtml(
      row.html,
      async ({ html, htmlBytes, filePath }) => {
        console.log(
          `[${row.id.slice(0, 8)}] downloaded ${filePath} (${htmlBytes} bytes)`,
        );

        const markdown = htmlToMarkdown(html);
        logHtmlToMarkdownSizeReduction(htmlBytes, markdown);

        console.log(
          `[${row.id.slice(0, 8)}] markdown ${markdown.length} chars → ${modelRef}…`,
        );

        extracted = await extractJobFromMarkdown(markdown, {
          logDuration: true,
        });
      },
    );

    const jobId = await insertJob(row, extracted);

    if (extracted.isJobMatch) {
      await notifyJobMatch(row, extracted, jobId);
    }

    const durationSec = (Date.now() - startedAt) / 1000;
    await markExtractCompleted(row.id, extracted, durationSec, modelRef);

    console.log(
      `OK [${row.id.slice(0, 8)}] ${durationSec.toFixed(1)}s — ${extracted.title}${extracted.isJobMatch ? " [MATCH]" : ""}`,
    );
    return "ok";
  } catch (err) {
    const durationSec = (Date.now() - startedAt) / 1000;
    const message = err instanceof Error ? err.message : String(err);

    await markExtractFailed(row.id, message, durationSec, modelRef, {
      error: message,
    });
    console.error(
      `FAIL [${row.id.slice(0, 8)}] ${durationSec.toFixed(1)}s: ${message}`,
    );
    return "fail";
  }
}

async function main() {
  startTelegramBot();

  console.log(
    `Extract-pending: model=${resolveAiModelRef(env)}`,
  );
  console.log("Processing one pending row at a time…");

  let ok = 0;
  let fail = 0;
  let processed = 0;

  while (true) {
    if (MAX_JOBS > 0 && processed >= MAX_JOBS) {
      console.log(`Reached EXTRACT_MAX_JOBS=${MAX_JOBS}, stopping.`);
      break;
    }

    const row = await fetchNextPending();
    if (!row) {
      if (processed === 0) {
        console.log("No scraped_jobs with extract_status = pending.");
      }
      break;
    }

    processed += 1;
    console.log(`\n── Job ${processed} ── ${row.scrape_url}`);

    const result = await processOne(row);
    if (result === "ok") ok += 1;
    else fail += 1;
  }

  if (processed > 0) {
    console.log("\n══ Extract-pending done ══");
    console.log(`  processed : ${processed}`);
    console.log(`  success   : ${ok}`);
    console.log(`  failed    : ${fail}`);
  }
}

await withRunReport("extract", main);
