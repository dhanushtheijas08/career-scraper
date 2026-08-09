/**
 * Page-scrape runner for scraped_jobs with scrape_status = pending.
 *
 * Uses Crawlee PlaywrightCrawler:
 * 1. Load pending rows from Supabase
 * 2. Enqueue scrape_url with job metadata in userData
 * 3. Clean HTML → upload R2 `{companySlug}/{hash}.html`
 * 4. Update row: html URL, scrape_status success|failed, duration, scraped_at
 *
 * extract_status stays pending until a later extraction worker runs.
 *
 * All console + crawler logs are written to
 *   storage/reports/{DD-MM-YY}/job-listing-{HH-MM-SS}.txt
 * and uploaded to the same R2 bucket at
 *   reports/{DD-MM-YY}/job-listing-{HH-MM-SS}.txt
 * (always, success or failure).
 */
import { PlaywrightCrawler } from "crawlee";
import { createSupabase, type ScrapedJobPending } from "./lib/supabase";
import { uploadJobHtml } from "./lib/r2";
import { cleanHtmlInPage, waitForPage } from "./lib/page-utils";
import { withRunReport } from "./lib/run-report";

/** How many pending jobs to process per run. */
const BATCH_SIZE = Number(process.env.SCRAPE_BATCH_SIZE ?? "500");

/** Concurrent browser tabs inside Crawlee. */
const MAX_CONCURRENCY = Number(process.env.SCRAPE_CONCURRENCY ?? "2");

const supabase = createSupabase();

type JobUserData = {
  scrapedJobId: string;
  companySlug: string;
  timeoutMs: number | null;
  scrapeStartedAt: number;
};

async function fetchPendingJobs(limit: number): Promise<ScrapedJobPending[]> {
  const { data, error } = await supabase
    .from("scraped_jobs")
    .select(
      `
      id,
      company_id,
      scrape_source_id,
      scrape_url,
      companies!inner ( slug ),
      scrape_sources ( timeout_ms )
    `,
    )
    .eq("scrape_status", "pending")
    .order("created_at", { ascending: true })
    .limit(limit);

  if (error) {
    throw new Error(`Failed to load pending scraped_jobs: ${error.message}`);
  }

  return (data ?? []).map((row) => {
    const companies = Array.isArray(row.companies)
      ? row.companies[0]
      : row.companies;
    const scrape_sources = Array.isArray(row.scrape_sources)
      ? row.scrape_sources[0]
      : row.scrape_sources;
    return { ...row, companies, scrape_sources } as ScrapedJobPending;
  });
}

async function markSuccess(
  id: string,
  htmlUrl: string,
  scrapeDurationMs: number,
): Promise<void> {
  const { error } = await supabase
    .from("scraped_jobs")
    .update({
      html: htmlUrl,
      scrape_status: "success",
      scrape_duration_ms: scrapeDurationMs,
      scraped_at: new Date().toISOString(),
      error: null,
      extract_status: "pending",
    })
    .eq("id", id);

  if (error) {
    throw new Error(`Failed to mark success ${id}: ${error.message}`);
  }
}

async function markFailed(
  id: string,
  message: string,
  scrapeDurationMs: number,
): Promise<void> {
  const { error } = await supabase
    .from("scraped_jobs")
    .update({
      scrape_status: "failed",
      scrape_duration_ms: scrapeDurationMs,
      scraped_at: new Date().toISOString(),
      error: message.slice(0, 2000),
      extract_status: "skipped",
    })
    .eq("id", id);

  if (error) {
    throw new Error(`Failed to mark failed ${id}: ${error.message}`);
  }
}

function durationMs(userData: JobUserData): number {
  return Date.now() - userData.scrapeStartedAt;
}

async function main() {
  console.log(`Scrape-pending: loading up to ${BATCH_SIZE} pending job(s)…`);
  const jobs = await fetchPendingJobs(BATCH_SIZE);

  if (jobs.length === 0) {
    console.log("No pending scraped_jobs. Run discovery first: bun index.ts");
    return;
  }

  console.log(
    `Queuing ${jobs.length} job(s) on PlaywrightCrawler (concurrency=${MAX_CONCURRENCY})…`,
  );

  let ok = 0;
  let fail = 0;

  const crawler = new PlaywrightCrawler({
    headless: true,
    maxConcurrency: MAX_CONCURRENCY,
    maxRequestsPerCrawl: jobs.length,
    maxRequestRetries: 1,
    requestHandlerTimeoutSecs: 120,

    async requestHandler({ request, page, log }) {
      const userData = request.userData as JobUserData;
      const { scrapedJobId, companySlug, timeoutMs } = userData;

      // Race-safe: only scrape if still pending
      const { data: current } = await supabase
        .from("scraped_jobs")
        .select("scrape_status")
        .eq("id", scrapedJobId)
        .maybeSingle();

      if (!current || current.scrape_status !== "pending") {
        log.info(`Skip (no longer pending): ${request.url}`);
        return;
      }

      userData.scrapeStartedAt = Date.now();

      try {
        await waitForPage(page, timeoutMs);

        const html = await page.evaluate(cleanHtmlInPage);
        const publicUrl = await uploadJobHtml(
          companySlug,
          request.loadedUrl ?? request.url,
          html,
        );
        const ms = durationMs(userData);

        await markSuccess(scrapedJobId, publicUrl, ms);
        ok += 1;
        log.info(`OK [${companySlug}] ${ms}ms → ${publicUrl}`);
      } catch (err) {
        // Non-throwing mark so Crawlee does not infinite-retry business failures;
        // still rethrow once so failedRequestHandler / stats see the error path
        // only if not already marked (retries: 1 max).
        const ms = durationMs(userData);
        const message = err instanceof Error ? err.message : String(err);

        // If still pending, mark failed here (covers navigate/upload/evaluate)
        const { data: still } = await supabase
          .from("scraped_jobs")
          .select("scrape_status")
          .eq("id", scrapedJobId)
          .maybeSingle();

        if (still?.scrape_status === "pending") {
          await markFailed(scrapedJobId, message, ms);
          fail += 1;
          log.error(`FAIL [${companySlug}] ${ms}ms: ${message}`);
        }

        // Do not rethrow — status is final on this attempt after marking
      }
    },

    async failedRequestHandler({ request, error, log }) {
      const userData = request.userData as JobUserData;
      const message = error instanceof Error ? error.message : String(error);
      const ms = durationMs(userData);

      try {
        const { data: current } = await supabase
          .from("scraped_jobs")
          .select("scrape_status")
          .eq("id", userData.scrapedJobId)
          .maybeSingle();

        // Only update if requestHandler did not already mark success/failed
        if (current?.scrape_status === "pending") {
          await markFailed(userData.scrapedJobId, message, ms);
          fail += 1;
          log.error(
            `FAIL [${userData.companySlug}] ${ms}ms: ${message} — ${request.url}`,
          );
        }
      } catch (updateErr) {
        log.error(
          `Could not mark failed for ${userData.scrapedJobId}: ${
            updateErr instanceof Error ? updateErr.message : updateErr
          }`,
        );
      }
    },
  });

  const startedAt = Date.now();
  const requests = jobs.map((job) => {
    const companySlug = job.companies?.slug ?? "unknown";
    const timeoutMs = job.scrape_sources?.timeout_ms ?? null;

    return {
      url: job.scrape_url,
      uniqueKey: `scrape-pending:${job.id}`,
      userData: {
        scrapedJobId: job.id,
        companySlug,
        timeoutMs,
        scrapeStartedAt: startedAt,
      } satisfies JobUserData,
    };
  });

  await crawler.run(requests);

  console.log("\n══ Scrape-pending done ══");
  console.log(`  success : ${ok}`);
  console.log(`  failed  : ${fail}`);
  console.log(
    "  html    : public R2 URL saved in scraped_jobs.html (per company folder)",
  );
  console.log(
    "\nNext: run  bun extract-pending.ts  to extract jobs → jobs table",
  );
}

await withRunReport("job-listing", main);
