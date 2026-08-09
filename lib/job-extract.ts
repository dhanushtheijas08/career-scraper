import { NodeHtmlMarkdown } from "node-html-markdown";
import { loadEnv, resolveAiModel } from "./env";
import { lmStudioChat } from "./lmstudio-client";
import { createOllama } from "./ollama-client";
import { openRouterChat } from "./openrouter-client";

export const DESCRIPTION_MAX_CHARS = 1500;

export type ExtractedJob = {
  title: string | null;
  description_text: string | null;
  location: string | null;
  is_remote: boolean;
  department: string | null;
  posted_at: string | null;
  pay_range: string | null;
  experience: string | null;
  skills: string[];
  external_job_id: string | null;
};

const JOB_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    title: { anyOf: [{ type: "string" }, { type: "null" }] },
    description_text: {
      anyOf: [
        { type: "string", maxLength: DESCRIPTION_MAX_CHARS },
        { type: "null" },
      ],
    },
    location: { anyOf: [{ type: "string" }, { type: "null" }] },
    is_remote: { type: "boolean" },
    department: { anyOf: [{ type: "string" }, { type: "null" }] },
    posted_at: { anyOf: [{ type: "string" }, { type: "null" }] },
    pay_range: { anyOf: [{ type: "string" }, { type: "null" }] },
    experience: { anyOf: [{ type: "string" }, { type: "null" }] },
    skills: { type: "array", items: { type: "string" } },
    external_job_id: { anyOf: [{ type: "string" }, { type: "null" }] },
  },
  required: [
    "title",
    "description_text",
    "location",
    "is_remote",
    "department",
    "posted_at",
    "pay_range",
    "experience",
    "skills",
    "external_job_id",
  ],
} as const;

/** Shared extraction rules used by Ollama, LM Studio, and OpenRouter. */
const EXTRACTION_RULES = `
STRICT RULES (must follow all):
- Fill every field from the posting when possible. Never invent values not present in the text.
- Never return an empty object {}.
- Use null only when a value is truly absent. Required keys must still be present.
- is_remote: true ONLY if Remote, Hybrid, WFH, or Flexible Location is explicitly stated; otherwise false. Never guess.
- skills: array of distinct technical/domain skills only (can be empty []). No soft skills fluff unless listed as requirements.
- description_text HARD LIMIT: absolute maximum ${DESCRIPTION_MAX_CHARS} characters (count every character including spaces and punctuation). Never exceed this.
  - Prefer a concise summary of role purpose, responsibilities, and requirements — not a dump of the page.
  - If the posting is longer than the limit, summarize tightly until length <= ${DESCRIPTION_MAX_CHARS}. Do not cut mid-word if avoidable.
  - Exclude nav, cookies, headers, footers, share UI, apply buttons, form/template junk, and HTML/markdown chrome.
  - Use plain prose. No bullet-spam longer than needed.
`;

/** Ollama path: schema is enforced via API `format`. */
const OLLAMA_SYSTEM_PROMPT = `
You are an expert job posting parser.

Read the job posting markdown from the user and extract exactly one JSON object that matches the provided schema. No extra keys. No commentary.

${EXTRACTION_RULES}
- Output JSON only (response format is enforced).
`;

/**
 * Prompt-based JSON extraction (LM Studio / OpenRouter):
 * no Ollama-style schema `format` param, so the field list is in the prompt.
 */
const JSON_PROMPT_SYSTEM = `
You are an expert job posting parser.

Read the job posting markdown from the user and extract exactly one JSON object.

${EXTRACTION_RULES}
- Return exactly one JSON object.
- No markdown.
- No \`\`\`json.
- No commentary.
- No extra text.

Return exactly these JSON fields:

{
  "title": string | null,
  "description_text": string | null,
  "location": string | null,
  "is_remote": boolean,
  "department": string | null,
  "posted_at": string | null,
  "pay_range": string | null,
  "experience": string | null,
  "skills": string[],
  "external_job_id": string | null
}
`;

const LMSTUDIO_SYSTEM_PROMPT = JSON_PROMPT_SYSTEM;

const ollama = createOllama();

export function htmlToMarkdown(html: string): string {
  return NodeHtmlMarkdown.translate(html);
}

function trimDescription(text: string | null | undefined): string | null {
  if (text == null) return null;
  if (text.length <= DESCRIPTION_MAX_CHARS) return text;
  return text
    .slice(0, DESCRIPTION_MAX_CHARS)
    .replace(/\s+\S*$/, "")
    .trimEnd();
}

/** Strip optional markdown fences some local models still wrap around JSON. */
function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced?.[1]?.trim() ?? trimmed;
}

function normalizeExtracted(content: string): ExtractedJob {
  if (!content.trim() || content.trim() === "{}") {
    throw new Error(
      `Model returned empty JSON. content=${JSON.stringify(content)}`,
    );
  }

  const parsed = JSON.parse(stripJsonFences(content)) as ExtractedJob;
  parsed.description_text = trimDescription(parsed.description_text);

  if (!Array.isArray(parsed.skills)) {
    parsed.skills = [];
  }

  return parsed;
}

async function extractWithOllama(
  markdown: string,
  options: { logStream?: boolean },
): Promise<ExtractedJob> {
  const stream = await ollama.chat({
    model: loadEnv().ollamaModel,
    stream: true,
    format: JOB_JSON_SCHEMA,
    options: {
      temperature: 0,
      num_ctx: 16384,
    },
    messages: [
      { role: "system", content: OLLAMA_SYSTEM_PROMPT },
      {
        role: "user",
        content: `Extract the job fields from this posting:\n\n${markdown}`,
      },
    ],
  });

  let content = "";
  for await (const part of stream) {
    const chunk = part.message?.content ?? "";
    if (chunk && options.logStream) process.stdout.write(chunk);
    content += chunk;
  }
  if (options.logStream) process.stdout.write("\n");

  return normalizeExtracted(content);
}

async function extractWithLmStudio(
  markdown: string,
  options: { logStream?: boolean },
): Promise<ExtractedJob> {
  const env = loadEnv();

  // mistral-7b in LM Studio rejects role:"system" ("Only user and assistant roles
  // are supported"). Match test-script.sh: one user message with rules + posting.
  const prompt = `${LMSTUDIO_SYSTEM_PROMPT.trim()}

---

Extract the job fields from this posting:

${markdown}`;

  const { content } = await lmStudioChat({
    model: env.lmStudioModel,
    temperature: 0,
    stream: false,
    messages: [{ role: "user", content: prompt }],
  });

  if (options.logStream && content) {
    process.stdout.write(content);
    process.stdout.write("\n");
  }

  return normalizeExtracted(content);
}

async function extractWithOpenRouter(
  markdown: string,
  options: { logStream?: boolean },
): Promise<ExtractedJob> {
  const env = loadEnv();

  const { content } = await openRouterChat({
    model: env.openRouterModel,
    temperature: 0,
    stream: false,
    messages: [
      { role: "system", content: JSON_PROMPT_SYSTEM.trim() },
      {
        role: "user",
        content: `Extract the job fields from this posting:\n\n${markdown}`,
      },
    ],
  });

  if (options.logStream && content) {
    process.stdout.write(content);
    process.stdout.write("\n");
  }

  return normalizeExtracted(content);
}

export async function extractJobFromMarkdown(
  markdown: string,
  options: { logStream?: boolean; logDuration?: boolean } = {},
): Promise<ExtractedJob> {
  const startedAt = Date.now();
  const env = loadEnv();

  let extracted: ExtractedJob;
  if (env.aiProvider === "lmstudio") {
    extracted = await extractWithLmStudio(markdown, options);
  } else if (env.aiProvider === "openrouter") {
    extracted = await extractWithOpenRouter(markdown, options);
  } else {
    extracted = await extractWithOllama(markdown, options);
  }

  if (options.logDuration) {
    const durationMs = Date.now() - startedAt;
    const model = resolveAiModel(env);
    console.log(
      `[ai:${env.aiProvider}/${model}] JSON generated in ${(durationMs / 1000).toFixed(2)}s (${durationMs}ms)`,
    );
  }

  return extracted;
}

/** Parse model date strings into ISO timestamps for Postgres timestamptz. */
export function parsePostedAt(value: string | null | undefined): string | null {
  if (value == null || value.trim() === "") return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString();
}
