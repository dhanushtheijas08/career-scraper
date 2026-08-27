import { Bot, InlineKeyboard } from "grammy";
import { loadEnv } from "./env";
import type { ExtractedJob } from "./job-extract";
import { createSupabase, type ScrapedJobForExtract } from "./supabase";

const TELEGRAM_DESC_PREVIEW = 30;

let bot: Bot | null = null;
let chatId: string | null = null;

export function startTelegramBot(): void {
  const env = loadEnv();
  bot = new Bot(env.telegramBotToken);
  chatId = env.telegramUserId;
  console.log("[telegram] ready for job match notifications");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatField(label: string, value: string | null | undefined): string {
  const text = value?.trim();
  if (!text) return "";
  return `${label}: ${escapeHtml(text)}\n`;
}

function formatPostedDate(postedAt: string | null | undefined): string {
  const raw = postedAt?.trim();
  if (!raw) return "No date";

  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return raw;

  return new Date(ms).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function formatDescriptionPreview(
  description: string | null | undefined,
  readMoreUrl: string,
): string {
  const text = description?.trim();
  if (!text) return "Not specified";

  if (text.length <= TELEGRAM_DESC_PREVIEW) {
    return escapeHtml(text);
  }

  const preview = escapeHtml(text.slice(0, TELEGRAM_DESC_PREVIEW).trimEnd());
  const safeUrl = readMoreUrl
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;");
  return `${preview}… <a href="${safeUrl}">Read more</a>`;
}

function buildJobMessage(
  jobId: string,
  row: ScrapedJobForExtract,
  extracted: ExtractedJob,
  companyName: string | null,
): string {
  const title = escapeHtml(extracted.title?.trim() ?? "Untitled role");
  const skills =
    extracted.skills.length > 0
      ? escapeHtml(extracted.skills.join(" • "))
      : "Not specified";

  const location = extracted.is_remote
    ? extracted.location?.trim()
      ? `${extracted.location.trim()} (Remote)`
      : "Remote"
    : (extracted.location?.trim() ?? "Not specified");

  const descBlock = formatDescriptionPreview(
    extracted.description_text,
    row.scrape_url,
  );

  return `<b>🔥 ${title}</b>

${formatField("🏢 <b>Company</b>", companyName ?? "Unknown")}
${formatField("📍 <b>Location</b>", location)}
${formatField("📅 <b>Posted</b>", formatPostedDate(extracted.posted_at))}
${formatField("💼 <b>Experience</b>", extracted.experience)}
${formatField("🏷️ <b>Department</b>", extracted.department)}

<b>🧰 Skills:</b>
${skills}

<b>📝 Description:</b>
${descBlock}

${formatField("💰 <b>Salary</b>", extracted.pay_range ?? "Not specified")}
<b>🆔 Job ID:</b> <code>${escapeHtml(jobId)}</code>`;
}

async function fetchCompanyName(companyId: string): Promise<string | null> {
  const supabase = createSupabase();
  const { data, error } = await supabase
    .from("companies")
    .select("name")
    .eq("id", companyId)
    .maybeSingle();

  if (error) {
    console.warn(`[telegram] company lookup failed: ${error.message}`);
    return null;
  }

  return data?.name ?? null;
}

/**
 * Send a Telegram alert for a matching job (after DB insert).
 */
export async function notifyJobMatch(
  row: ScrapedJobForExtract,
  extracted: ExtractedJob,
  jobId: string,
): Promise<void> {
  if (!bot || !chatId) {
    console.warn(
      `[match] ${extracted.title} — ${row.scrape_url} (telegram not started; call startTelegramBot first)`,
    );
    return;
  }

  const companyName = await fetchCompanyName(row.company_id);
  const message = buildJobMessage(jobId, row, extracted, companyName);

  const keyboard = new InlineKeyboard().url("🔗 Apply", row.scrape_url);

  try {
    await bot.api.sendMessage(chatId, message, {
      parse_mode: "HTML",
      reply_markup: keyboard,
      link_preview_options: { is_disabled: true },
    });
    console.log(`[telegram] sent match: ${extracted.title} (${jobId})`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[telegram] failed to send match for ${jobId}: ${message}`);
  }
}
