import { Ollama, type Fetch } from "ollama";
import { loadEnv } from "./env";

const OLLAMA_FETCH_TIMEOUT_MS = (() => {
  const raw = process.env.OLLAMA_FETCH_TIMEOUT_MS;
  if (raw === "false" || raw === "0") return null;
  if (raw != null && raw !== "") return Number(raw);
  return 10 * 60 * 1000;
})();

const ollamaFetchImpl = (
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> => {
  const signals: AbortSignal[] = [];
  if (init?.signal) signals.push(init.signal);
  if (OLLAMA_FETCH_TIMEOUT_MS != null) {
    signals.push(AbortSignal.timeout(OLLAMA_FETCH_TIMEOUT_MS));
  }

  return fetch(input, {
    ...init,
    // @ts-expect-error Bun-specific fetch option
    timeout: false,
    signal: signals.length > 0 ? AbortSignal.any(signals) : init?.signal,
  });
};

/** Bun's fetch type includes `preconnect`; Ollama expects `Fetch` (= typeof fetch). */
const ollamaFetch = Object.assign(ollamaFetchImpl, {
  preconnect: (fetch as Fetch).preconnect,
}) as Fetch;

export function createOllama(): Ollama {
  const env = loadEnv();
  return new Ollama({
    host: env.ollamaHost,
    fetch: ollamaFetch,
  });
}
