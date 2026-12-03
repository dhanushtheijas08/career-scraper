/**
 * Discovery runner (default entrypoint).
 *
 * Flow (Crawlee PlaywrightCrawler):
 * 1. Load scrape_sources with status = active (+ company slug)
 * 2. Enqueue each listing_url with source config in userData
 * 3. Collect job links (main page + iframes), cap at max_jobs
 * 4. Skip scrape_url already in scraped_jobs
 * 5. Insert new rows as scrape_status = pending
 * 6. Sources with pagination_mode != none may visit up to max_pages (default 3)
 *    when a page has no new jobs to insert
 *
 * All console + crawler logs are written to
 *   storage/reports/{DD-MM-YY}/jobs-{HH-MM-SS}.txt
 * and uploaded to the same R2 bucket at
 *   reports/{DD-MM-YY}/jobs-{HH-MM-SS}.txt
 * (always, success or failure).
 *
 * Page HTML is scraped later by: bun scrape-pending.ts
 */
import { PlaywrightCrawler } from "crawlee";
import {
  buildListingUrlForPage,
  canGoToNextListingPage,
  goToNextListingPage,
  isSameJobUrlSet,
  parseUrlParamConfig,
  resolveMaxPages,
  type PaginationMode,
} from "./lib/listing-pagination";
import { createSupabase, type ScrapeSourceRow } from "./lib/supabase";
import { waitForPage } from "./lib/page-utils";
import { withRunReport } from "./lib/run-report";

/** Concurrent listing crawls. */
const MAX_CONCURRENCY = Number(process.env.DISCOVER_CONCURRENCY ?? "2");

const supabase = createSupabase();

type ListingUserData = {
  sourceId: string;
  companyId: string;
  companySlug: string;
  listingUrl: string;
  jobPattern: string;
  jobFlags: string;
  timeoutMs: number | null;
  maxJobs: number;
  paginationMode: PaginationMode;
  paginationConfig: Record<string, unknown>;
  maxPages: number;
};

async function fetchActiveSources(): Promise<ScrapeSourceRow[]> {
  const { data, error } = await supabase
    .from("scrape_sources")
    .select(
      `
      id,
      company_id,
      name,
      listing_url,
      job_pattern,
      job_flags,
      timeout_ms,
      max_jobs,
      pagination_mode,
      pagination_config,
      max_pages,
      status,
      ats_type,
      companies!inner (
        id,
        slug,
        name
      )
    `,
    )
    .eq("status", "active");

  if (error) {
    throw new Error(`Failed to load scrape_sources: ${error.message}`);
  }

  return (data ?? []).map((row) => {
    const companies = Array.isArray(row.companies)
      ? row.companies[0]
      : row.companies;
    return { ...row, companies } as ScrapeSourceRow;
  });
}

async function existingScrapeUrls(urls: string[]): Promise<Set<string>> {
  if (urls.length === 0) return new Set();

  const { data, error } = await supabase
    .from("scraped_jobs")
    .select("scrape_url")
    .in("scrape_url", urls);

  if (error) {
    throw new Error(`Failed to check existing scrape_url: ${error.message}`);
  }

  return new Set((data ?? []).map((r) => r.scrape_url as string));
}

async function insertPendingJobs(
  rows: Array<{
    company_id: string;
    scrape_source_id: string;
    scrape_url: string;
  }>,
): Promise<number> {
  if (rows.length === 0) return 0;

  const payload = rows.map((r) => ({
    company_id: r.company_id,
    scrape_source_id: r.scrape_source_id,
    scrape_url: r.scrape_url,
    scrape_status: "pending" as const,
    extract_status: "pending" as const,
  }));

  // ignoreDuplicates: true → skip if scrape_url already exists (unique)
  const { data, error } = await supabase
    .from("scraped_jobs")
    .upsert(payload, {
      onConflict: "scrape_url",
      ignoreDuplicates: true,
    })
    .select("id");

  if (error) {
    throw new Error(`Failed to insert pending scraped_jobs: ${error.message}`);
  }

  return data?.length ?? 0;
}

async function collectJobUrlsFromPage(
  page: import("playwright").Page,
  jobPattern: string,
  jobFlags: string,
  maxJobs: number,
): Promise<string[]> {
  const regex = new RegExp(jobPattern, jobFlags || "i");

  // Trigger lazy lists
  for (let i = 0; i < 4; i++) {
    await page.evaluate(() => window.scrollBy(0, window.innerHeight));
    await page.waitForTimeout(500);
  }

  const hrefs: string[] = [];
  for (const frame of page.frames()) {
    try {
      const frameHrefs = await frame.$$eval("a[href]", (els) =>
        els.map((e) => (e as HTMLAnchorElement).href),
      );
      hrefs.push(...frameHrefs);
    } catch {
      // inaccessible frame
    }
  }

  const matched = [...new Set(hrefs.filter((h) => regex.test(h)))];
  return matched.slice(0, maxJobs);
}

type DiscoverStats = {
  found: number;
  inserted: number;
  skipped: number;
};

async function processListingPage(
  page: import("playwright").Page,
  userData: ListingUserData,
  log: import("crawlee").Log,
  pageIndex: number,
): Promise<{ freshCount: number; jobUrls: string[]; stats: DiscoverStats }> {
  const {
    sourceId,
    companyId,
    companySlug,
    jobPattern,
    jobFlags,
    maxJobs,
    paginationMode,
    maxPages,
  } = userData;

  const pageLabel =
    paginationMode === "none" ? "" : ` page ${pageIndex + 1}/${maxPages}`;

  const jobUrls = await collectJobUrlsFromPage(
    page,
    jobPattern,
    jobFlags,
    maxJobs,
  );

  log.info(
    `[${companySlug}]${pageLabel} matched ${jobUrls.length} job URL(s) (max ${maxJobs})`,
  );

  const stats: DiscoverStats = {
    found: jobUrls.length,
    inserted: 0,
    skipped: 0,
  };

  if (jobUrls.length === 0) {
    return { freshCount: 0, jobUrls, stats };
  }

  const existing = await existingScrapeUrls(jobUrls);
  const fresh = jobUrls.filter((url) => !existing.has(url));
  stats.skipped = jobUrls.length - fresh.length;

  if (stats.skipped > 0) {
    log.info(`[${companySlug}]${pageLabel} skip existing: ${stats.skipped}`);
  }

  if (fresh.length === 0) {
    log.info(`[${companySlug}]${pageLabel} nothing new to insert`);
    return { freshCount: 0, jobUrls, stats };
  }

  const inserted = await insertPendingJobs(
    fresh.map((scrape_url) => ({
      company_id: companyId,
      scrape_source_id: sourceId,
      scrape_url,
    })),
  );

  stats.inserted = inserted;
  log.info(`[${companySlug}]${pageLabel} inserted pending: ${inserted}`);
  return { freshCount: fresh.length, jobUrls, stats };
}

async function discoverListingSource(
  page: import("playwright").Page,
  userData: ListingUserData,
  log: import("crawlee").Log,
): Promise<DiscoverStats> {
  const {
    companySlug,
    listingUrl,
    timeoutMs,
    paginationMode,
    paginationConfig,
    maxPages,
  } = userData;

  log.info(`Listing [${companySlug}] ${listingUrl}`);

  if (paginationMode === "url_param") {
    const urlConfig = parseUrlParamConfig(paginationConfig);
    if (!urlConfig) {
      log.warning(
        `[${companySlug}] pagination_mode=url_param but pagination_config is invalid; using single page`,
      );
    } else {
      const firstUrl = buildListingUrlForPage(listingUrl, 0, urlConfig);
      if (firstUrl !== page.url()) {
        await page.goto(firstUrl, { waitUntil: "domcontentloaded" });
      }
    }
  }

  await waitForPage(page, timeoutMs);

  const totals: DiscoverStats = { found: 0, inserted: 0, skipped: 0 };
  let previousJobUrls: string[] = [];

  const pageLimit = paginationMode === "none" ? 1 : maxPages;

  for (let pageIndex = 0; pageIndex < pageLimit; pageIndex++) {
    if (pageIndex > 0) {
      const moved = await goToNextListingPage(
        page,
        listingUrl,
        pageIndex - 1,
        paginationMode,
        paginationConfig,
        timeoutMs,
      );
      if (!moved) {
        log.info(
          `[${companySlug}] no further listing page after page ${pageIndex}`,
        );
        break;
      }
      await waitForPage(page, timeoutMs);
    }

    const { freshCount, jobUrls, stats } = await processListingPage(
      page,
      userData,
      log,
      pageIndex,
    );

    totals.found += stats.found;
    totals.skipped += stats.skipped;
    totals.inserted += stats.inserted;

    if (paginationMode === "none") {
      break;
    }

    if (freshCount > 0) {
      break;
    }

    if (isSameJobUrlSet(previousJobUrls, jobUrls)) {
      log.info(
        `[${companySlug}] pagination stopped: repeated job URLs on page ${pageIndex + 1}`,
      );
      break;
    }
    previousJobUrls = jobUrls;

    const hasNext = await canGoToNextListingPage(
      page,
      paginationMode,
      paginationConfig,
    );
    if (!hasNext) {
      log.info(
        `[${companySlug}] no next listing page after page ${pageIndex + 1}`,
      );
      break;
    }

    if (pageIndex >= pageLimit - 1) {
      log.info(`[${companySlug}] reached max_pages (${pageLimit})`);
      break;
    }
  }

  return totals;
}

async function main() {
  console.log("Discovery: loading active scrape_sources…");
  const sources = await fetchActiveSources();

  if (sources.length === 0) {
    console.log(
      "No active scrape_sources found. Insert companies + scrape_sources first.",
    );
    return;
  }

  console.log(
    `Found ${sources.length} active source(s). Starting PlaywrightCrawler (concurrency=${MAX_CONCURRENCY})…`,
  );

  let totalFound = 0;
  let totalInserted = 0;
  let totalSkipped = 0;

  const maxHandlerSecs = Math.max(
    120,
    ...sources.map((s) => resolveMaxPages(s.max_pages) * 45),
  );

  const crawler = new PlaywrightCrawler({
    headless: false,
    maxConcurrency: MAX_CONCURRENCY,
    maxRequestsPerCrawl: sources.length,
    maxRequestRetries: 1,
    requestHandlerTimeoutSecs: maxHandlerSecs,

    async requestHandler({ request, page, log }) {
      const userData = request.userData as ListingUserData;
      const stats = await discoverListingSource(page, userData, log);
      totalFound += stats.found;
      totalInserted += stats.inserted;
      totalSkipped += stats.skipped;
    },

    async failedRequestHandler({ request, error, log }) {
      const userData = request.userData as ListingUserData;
      const message = error instanceof Error ? error.message : String(error);
      log.error(
        `Listing failed [${userData.companySlug}] ${request.url}: ${message}`,
      );
    },
  });

  await crawler.run(
    sources.map((source) => {
      const companySlug = source.companies?.slug ?? source.name;
      const maxJobs = source.max_jobs > 0 ? source.max_jobs : 15;
      const paginationMode = (source.pagination_mode ??
        "none") as PaginationMode;
      const paginationConfig =
        source.pagination_config && typeof source.pagination_config === "object"
          ? (source.pagination_config as Record<string, unknown>)
          : {};
      const maxPages = resolveMaxPages(source.max_pages);

      return {
        url: source.listing_url,
        uniqueKey: `discover:${source.id}:${source.listing_url}`,
        userData: {
          sourceId: source.id,
          companyId: source.company_id,
          companySlug,
          listingUrl: source.listing_url,
          jobPattern: source.job_pattern,
          jobFlags: source.job_flags || "i",
          timeoutMs: source.timeout_ms,
          maxJobs,
          paginationMode,
          paginationConfig,
          maxPages,
        } satisfies ListingUserData,
      };
    }),
  );

  console.log("\n══ Discovery done ══");
  console.log(`  sources : ${sources.length}`);
  console.log(`  found   : ${totalFound}`);
  console.log(`  skipped : ${totalSkipped} (already in scraped_jobs)`);
  console.log(`  pending : ${totalInserted} rows inserted`);
  console.log(
    "\nNext: run  bun scrape-pending.ts  to scrape pages → R2 → update status",
  );
  console.log(
    "Then: run  bun extract-pending.ts  to extract jobs → jobs table",
  );
}

await withRunReport("jobs", main);
