/**
 * Thin OpenAI-compatible client for OpenRouter
 * (POST {baseUrl}/chat/completions).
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

export async function openRouterChat(
  options: OpenRouterChatOptions,
): Promise<OpenRouterChatResult> {
  const env = loadEnv();
  const model = options.model ?? env.openRouterModel;
  const url = `${env.openRouterBaseUrl}/chat/completions`;

  if (!env.openRouterApiKey) {
    throw new Error(
      "Missing OPENROUTER_API_KEY. Set it in .env when AI_PROVIDER=openrouter.",
    );
  }

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.openRouterApiKey}`,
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
