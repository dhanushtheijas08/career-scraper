/**
 * Thin OpenAI-compatible client for LM Studio's local server
 * (POST {baseUrl}/chat/completions).
 */
import { loadEnv } from "./env";

export type LmStudioChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type LmStudioChatOptions = {
  model?: string;
  messages: LmStudioChatMessage[];
  temperature?: number;
  stream?: boolean;
};

export type LmStudioChatResult = {
  content: string;
  raw: unknown;
};

export async function lmStudioChat(
  options: LmStudioChatOptions,
): Promise<LmStudioChatResult> {
  const env = loadEnv();
  const model = options.model ?? env.lmStudioModel;
  const url = `${env.lmStudioBaseUrl}/chat/completions`;

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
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
    throw new Error(`LM Studio error: ${errMsg}`);
  }

  if (typeof raw.error === "string" && raw.error) {
    throw new Error(`LM Studio error: ${raw.error}`);
  }
  if (raw.error && typeof raw.error === "object" && raw.error.message) {
    throw new Error(`LM Studio error: ${raw.error.message}`);
  }

  const content = raw.choices?.[0]?.message?.content ?? "";
  return { content, raw };
}
