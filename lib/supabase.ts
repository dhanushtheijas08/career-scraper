import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { loadEnv } from "./env";

/** Supabase service-role client (bypasses RLS for scraper workers). */
export function createSupabase(): SupabaseClient {
  const env = loadEnv();
  return createClient(env.supabaseUrl, env.supabaseServiceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

export type PaginationMode = "none" | "url_param" | "click_next";

export type ScrapeSourceRow = {
  id: string;
  company_id: string;
  name: string;
  listing_url: string;
  job_pattern: string;
  job_flags: string;
  timeout_ms: number | null;
  max_jobs: number;
  pagination_mode: PaginationMode;
  pagination_config: Record<string, unknown>;
  max_pages: number;
  status: "active" | "disabled";
  ats_type: string;
  companies: {
    id: string;
    slug: string;
    name: string;
  };
};

export type ScrapedJobPending = {
  id: string;
  company_id: string;
  scrape_source_id: string;
  scrape_url: string;
  companies: {
    slug: string;
  };
  scrape_sources: {
    timeout_ms: number | null;
  } | null;
};

export type ScrapedJobForExtract = {
  id: string;
  company_id: string;
  scrape_source_id: string;
  scrape_url: string;
  html: string | null;
};
