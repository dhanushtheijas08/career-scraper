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
  isJobMatch: boolean;
};

function buildJobJsonSchema() {
  return {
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
      isJobMatch: { type: "boolean" },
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
      "isJobMatch",
    ],
  } as const;
}

function buildJobMatchRules(jobMatchCriteria: string): string {
  return `
- isJobMatch: boolean — whether this posting fits the candidate. Evaluate ONLY using the criteria below (from env JOB_MATCH_CRITERIA). Never guess beyond these rules.

${jobMatchCriteria.trim()}
`;
}

/** Shared extraction rules used by Ollama, LM Studio, and OpenRouter. */
function buildExtractionRules(jobMatchCriteria: string): string {
  return `
STRICT RULES (must follow all):
- Fill every field from the posting when possible. Never invent values not present in the text.
- Never return an empty object {}.
- Use null only when a value is truly absent. Required keys must still be present.
- If the job does not have job title you can give based on the description. 
- is_remote: true ONLY if Remote, Hybrid, WFH, or Flexible Location is explicitly stated; otherwise false. Never guess.
- skills: array of distinct technical/domain skills only (can be empty []). No soft skills fluff unless listed as requirements.
- description_text HARD LIMIT: absolute maximum ${DESCRIPTION_MAX_CHARS} characters (count every character including spaces and punctuation). Never exceed this.
  - Prefer a concise summary of role purpose, responsibilities, and requirements — not a dump of the page.
  - If the posting is longer than the limit, summarize tightly until length <= ${DESCRIPTION_MAX_CHARS}. Do not cut mid-word if avoidable.
  - Exclude nav, cookies, headers, footers, share UI, apply buttons, form/template junk, and HTML/markdown chrome.
  - Use plain prose. No bullet-spam longer than needed.
${buildJobMatchRules(jobMatchCriteria)}
`;
}

function buildOllamaSystemPrompt(jobMatchCriteria: string): string {
  return `
You are an expert job posting parser.

Read the job posting markdown from the user and extract exactly one JSON object that matches the provided schema. No extra keys. No commentary.

${buildExtractionRules(jobMatchCriteria)}
- Output JSON only (response format is enforced).
`;
}

function buildJsonPromptSystem(jobMatchCriteria: string): string {
  return `
You are an expert job posting parser.

Read the job posting markdown from the user and extract exactly one JSON object.

${buildExtractionRules(jobMatchCriteria)}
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
  "external_job_id": string | null,
  "isJobMatch": boolean
}
`;
}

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

  if (typeof parsed.isJobMatch !== "boolean") {
    parsed.isJobMatch = false;
  }

  return parsed;
}

async function extractWithOllama(
  markdown: string,
  options: { logStream?: boolean },
): Promise<ExtractedJob> {
  const env = loadEnv();

  const stream = await ollama.chat({
    model: env.ollamaModel,
    stream: true,
    format: buildJobJsonSchema(),
    options: {
      temperature: 0,
      num_ctx: 16384,
    },
    messages: [
      {
        role: "system",
        content: buildOllamaSystemPrompt(env.jobMatchCriteria),
      },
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
  const prompt = `${buildJsonPromptSystem(env.jobMatchCriteria).trim()}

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
      {
        role: "system",
        content: buildJsonPromptSystem(env.jobMatchCriteria).trim(),
      },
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
