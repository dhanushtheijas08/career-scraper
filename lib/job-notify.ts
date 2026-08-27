import type { ExtractedJob } from "./job-extract";
import type { ScrapedJobForExtract } from "./supabase";

/**
 * Notify the user about a matching job (Telegram, email, etc.).
 * Wire up TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID here when ready.
 */
export async function notifyJobMatch(
  row: ScrapedJobForExtract,
  extracted: ExtractedJob,
): Promise<void> {
  console.log(
    `[match] ${extracted.title} — ${row.scrape_url} (telegram notification not configured yet)`,
  );
}
