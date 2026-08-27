/**
 * Load and validate environment variables used by the scrapers.
 * Secrets live in `.env` (never commit real keys).
 */
function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(
      `Missing env ${name}. Copy .env.example → .env and fill in the values.`,
    );
  }
  return value;
}

function optional(name: string, fallback = ""): string {
  return process.env[name]?.trim() || fallback;
}

export type AiProvider = "ollama" | "lmstudio" | "openrouter";

export type AppEnv = {
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  r2AccountId: string;
  r2AccessKeyId: string;
  r2SecretAccessKey: string;
  r2Bucket: string;
  r2PublicUrl: string;
  /** Which LLM backend to use for job extraction. */
  aiProvider: AiProvider;
  ollamaHost: string;
  ollamaModel: string;
  /** OpenAI-compatible base URL, e.g. http://localhost:1234/v1 */
  lmStudioBaseUrl: string;
  lmStudioModel: string;
  /** OpenRouter OpenAI-compatible base URL */
  openRouterBaseUrl: string;
  openRouterApiKey: string;
  openRouterModel: string;
  /** Port for the admin UI server. */
  uiPort: number;
  jobMatchCriteria: string;
  telegramBotToken: string;
  telegramUserId: string;
};

const DEFAULT_JOB_MATCH_CRITERIA = `
You are matching jobs for a data science candidate.`.trim();

function parseAiProvider(raw: string): AiProvider {
  const value = raw.toLowerCase();
  if (value === "ollama" || value === "lmstudio" || value === "openrouter") {
    return value;
  }
  throw new Error(
    `Invalid AI_PROVIDER="${raw}". Use "ollama", "lmstudio", or "openrouter".`,
  );
}

/** Active model name for the selected AI_PROVIDER (API calls). */
export function resolveAiModel(env: AppEnv): string {
  if (env.aiProvider === "lmstudio") return env.lmStudioModel;
  if (env.aiProvider === "openrouter") return env.openRouterModel;
  return env.ollamaModel;
}

/** Provider-prefixed model ref for DB logging, e.g. "openrouter/nvidia/...". */
export function resolveAiModelRef(env: AppEnv): string {
  return `${env.aiProvider}/${resolveAiModel(env)}`;
}

export function loadEnv(): AppEnv {
  const r2PublicUrl = required("R2_PUBLIC_URL").replace(/\/+$/, "");
  const aiProvider = parseAiProvider(optional("AI_PROVIDER", "ollama"));

  // Only require the OpenRouter key when that provider is selected.
  const openRouterApiKey =
    aiProvider === "openrouter"
      ? required("OPENROUTER_API_KEY")
      : optional("OPENROUTER_API_KEY");

  return {
    supabaseUrl: required("SUPABASE_URL"),
    supabaseServiceRoleKey: required("SUPABASE_SERVICE_ROLE_KEY"),
    r2AccountId: required("R2_ACCOUNT_ID"),
    r2AccessKeyId: required("R2_ACCESS_KEY_ID"),
    r2SecretAccessKey: required("R2_SECRET_ACCESS_KEY"),
    r2Bucket: optional("R2_BUCKET", "job-scraper"),
    r2PublicUrl,
    aiProvider,
    ollamaHost: optional("OLLAMA_HOST", "http://127.0.0.1:11434"),
    ollamaModel: optional("OLLAMA_MODEL", "gemma3:4b"),
    lmStudioBaseUrl: optional(
      "LM_STUDIO_BASE_URL",
      "http://localhost:1234/v1",
    ).replace(/\/+$/, ""),
    lmStudioModel: optional("LM_STUDIO_MODEL", "mistral-7b-instruct-v0.3"),
    openRouterBaseUrl: optional(
      "OPENROUTER_BASE_URL",
      "https://openrouter.ai/api/v1",
    ).replace(/\/+$/, ""),
    openRouterApiKey,
    openRouterModel: optional(
      "OPENROUTER_MODEL",
      "nvidia/nemotron-3-nano-30b-a3b:free",
    ),
    uiPort: Number(optional("UI_PORT", "3456")),
    jobMatchCriteria: optional(
      "JOB_MATCH_CRITERIA",
      DEFAULT_JOB_MATCH_CRITERIA,
    ),
    telegramBotToken: required("TELEGRAM_BOT_TOKEN"),
    telegramUserId: required("TELEGRAM_USER_ID"),
  };
}
