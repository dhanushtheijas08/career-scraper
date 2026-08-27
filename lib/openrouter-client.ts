/**
 * Thin OpenAI-compatible client for OpenRouter
 * (POST {baseUrl}/chat/completions).
 *
 * OPENROUTER_API_KEY may contain multiple keys separated by "@@".
 * After 3 consecutive API errors the client rotates to the next key.
 */
import { loadEnv } from "./env";

export type OpenRouterChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type OpenRouterChatOptions = {
  model?: string;
  messages: OpenRouterChatMessage[];
  temperature?: number;
  stream?: boolean;
};

export type OpenRouterChatResult = {
  content: string;
  raw: unknown;
};

const KEY_SEPARATOR = "@@";
const ROTATE_AFTER_CONSECUTIVE_ERRORS = Number(
  process.env.OPENROUTER_KEY_ROTATE_AFTER ?? "3",
);

/** Split env value into one or more API keys. */
export function parseOpenRouterApiKeys(raw: string): string[] {
  return raw
    .split(KEY_SEPARATOR)
    .map((key) => key.trim())
    .filter(Boolean);
}

function maskApiKey(key: string): string {
  if (key.length <= 12) return "***";
  return `${key.slice(0, 8)}…${key.slice(-4)}`;
}

class OpenRouterKeyPool {
  private keys: string[] = [];
  private index = 0;
  private consecutiveErrors = 0;

  load(raw: string): void {
    const parsed = parseOpenRouterApiKeys(raw);
    if (parsed.length === 0) {
      throw new Error(
        "Missing OPENROUTER_API_KEY. Set it in .env when AI_PROVIDER=openrouter.",
      );
    }

    // Reload only when the key list changes (e.g. env hot-reload in dev).
    const sameKeys =
      parsed.length === this.keys.length &&
      parsed.every((key, i) => key === this.keys[i]);
    if (!sameKeys) {
      this.keys = parsed;
      this.index = 0;
      this.consecutiveErrors = 0;
    }
  }

  currentKey(): string {
    return this.keys[this.index]!;
  }

  label(): string {
    return `key ${this.index + 1}/${this.keys.length} (${maskApiKey(this.currentKey())})`;
  }

  onSuccess(): void {
    this.consecutiveErrors = 0;
  }

  /** Returns true when the pool rotated to the next key. */
  onError(): boolean {
    this.consecutiveErrors += 1;

    if (
      this.keys.length <= 1 ||
      this.consecutiveErrors < ROTATE_AFTER_CONSECUTIVE_ERRORS
    ) {
      return false;
    }

    this.index = (this.index + 1) % this.keys.length;
    this.consecutiveErrors = 0;
    console.warn(
      `[openrouter] ${ROTATE_AFTER_CONSECUTIVE_ERRORS} consecutive errors — rotated to ${this.label()}`,
    );
    return true;
  }
}

const keyPool = new OpenRouterKeyPool();

async function openRouterChatRequest(
  apiKey: string,
  options: OpenRouterChatOptions,
): Promise<OpenRouterChatResult> {
  const env = loadEnv();
  const model = options.model ?? env.openRouterModel;
  const url = `${env.openRouterBaseUrl}/chat/completions`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: options.messages,
      temperature: options.temperature ?? 0,
      stream: options.stream ?? false,
    }),
  });

  const raw = (await response.json()) as {
    error?: { message?: string } | string;
    choices?: Array<{ message?: { content?: string } }>;
  };

  if (!response.ok) {
    const errMsg =
      typeof raw.error === "string"
        ? raw.error
        : (raw.error?.message ?? `HTTP ${response.status}`);
    throw new Error(`OpenRouter error: ${errMsg}`);
  }

  if (typeof raw.error === "string" && raw.error) {
    throw new Error(`OpenRouter error: ${raw.error}`);
  }
  if (raw.error && typeof raw.error === "object" && raw.error.message) {
    throw new Error(`OpenRouter error: ${raw.error.message}`);
  }

  const content = raw.choices?.[0]?.message?.content ?? "";
  return { content, raw };
}

export async function openRouterChat(
  options: OpenRouterChatOptions,
): Promise<OpenRouterChatResult> {
  const env = loadEnv();
  keyPool.load(env.openRouterApiKey);

  try {
    const result = await openRouterChatRequest(keyPool.currentKey(), options);
    keyPool.onSuccess();
    return result;
  } catch (firstErr) {
    if (!keyPool.onError()) {
      throw firstErr;
    }

    try {
      const result = await openRouterChatRequest(keyPool.currentKey(), options);
      keyPool.onSuccess();
      return result;
    } catch (retryErr) {
      keyPool.onError();
      throw retryErr;
    }
  }
}
