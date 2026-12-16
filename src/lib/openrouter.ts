// OpenRouter: model catalog + OAuth (PKCE) key exchange.

export interface ModelInfo {
  id: string;
  name: string;
  created: number;
  contextLength: number;
  promptPrice: number; // USD per 1M input tokens
  completionPrice: number; // USD per 1M output tokens
  vision: boolean; // accepts image input (screenshots of the preview)
}

interface RawModel {
  id: string;
  name: string;
  created?: number;
  context_length?: number;
  pricing?: { prompt?: string; completion?: string };
  supported_parameters?: string[];
  architecture?: { input_modalities?: string[]; modality?: string };
}

/** Models that support tool calling (the agent needs it), from the public catalog. */
export async function fetchModels(): Promise<ModelInfo[]> {
  const res = await fetch("https://openrouter.ai/api/v1/models");
  if (!res.ok) throw new Error(`Could not load models (${res.status})`);
  const { data } = (await res.json()) as { data: RawModel[] };
  return data
    .filter((m) => m.supported_parameters?.includes("tools"))
    .map((m) => ({
      id: m.id,
      name: m.name,
      created: m.created ?? 0,
      contextLength: m.context_length ?? 0,
      promptPrice: Number(m.pricing?.prompt ?? 0) * 1e6,
      completionPrice: Number(m.pricing?.completion ?? 0) * 1e6,
      vision: m.architecture?.input_modalities
        ? m.architecture.input_modalities.includes("image")
        : /image/.test(m.architecture?.modality?.split("->")[0] ?? ""),
    }))
    .filter((m) => m.promptPrice >= 0 && m.completionPrice >= 0);
}

/** Curated families: the newest model in each family is shown under "Suggested". */
const FAMILIES: { label: string; pattern: RegExp }[] = [
  { label: "Claude Haiku", pattern: /^anthropic\/claude-.*haiku/ },
  { label: "Claude Sonnet", pattern: /^anthropic\/claude-.*sonnet/ },
  { label: "Claude Opus", pattern: /^anthropic\/claude-.*opus/ },
  { label: "Gemini Flash", pattern: /^google\/gemini-[\d.]+-flash$/ },
  { label: "Gemini Pro", pattern: /^google\/gemini-[\d.]+-pro$/ },
  { label: "GPT mini", pattern: /^openai\/gpt-[\d.]+-mini$/ },
  { label: "GPT", pattern: /^openai\/gpt-[\d.]+$/ },
  { label: "Qwen Coder", pattern: /^qwen\/qwen[\d.]*-coder/ },
  { label: "DeepSeek", pattern: /^deepseek\/deepseek-(chat|v)/ },
  { label: "Kimi", pattern: /^moonshotai\/kimi/ },
  { label: "GLM", pattern: /^z-ai\/glm/ },
];

export function suggestedModels(models: ModelInfo[]): (ModelInfo & { family: string })[] {
  const out: (ModelInfo & { family: string })[] = [];
  for (const f of FAMILIES) {
    const match = models
      .filter((m) => f.pattern.test(m.id) && !m.id.includes(":"))
      .sort((a, b) => b.created - a.created)[0];
    if (match) out.push({ ...match, family: f.label });
  }
  return out;
}

/** Inexpensive default: newest Claude Haiku, else the cheapest suggested model. */
export function defaultModel(models: ModelInfo[]): string {
  const suggested = suggestedModels(models);
  const haiku = suggested.find((m) => m.family === "Claude Haiku");
  if (haiku) return haiku.id;
  const cheapest = [...suggested].sort((a, b) => a.promptPrice - b.promptPrice)[0];
  return cheapest?.id ?? models[0]?.id ?? "";
}

export function formatPrice(perMillion: number): string {
  if (perMillion === 0) return "free";
  if (perMillion < 0.1) return `$${perMillion.toFixed(3)}`;
  return `$${perMillion.toFixed(2)}`;
}

// ---- OAuth PKCE: https://openrouter.ai/docs/use-cases/oauth-pkce ----

const VERIFIER_KEY = "app-builder:pkce-verifier";

function base64url(bytes: Uint8Array): string {
  let s = "";
  bytes.forEach((b) => (s += String.fromCharCode(b)));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function startOAuth() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = base64url(new Uint8Array(digest));
  sessionStorage.setItem(VERIFIER_KEY, verifier);
  const callback = window.location.origin + window.location.pathname;
  window.location.href =
    `https://openrouter.ai/auth?callback_url=${encodeURIComponent(callback)}` +
    `&code_challenge=${challenge}&code_challenge_method=S256`;
}

/** If we just came back from OpenRouter with ?code=…, exchange it for a key. */
export async function completeOAuthIfPresent(): Promise<string | null> {
  const url = new URL(window.location.href);
  const code = url.searchParams.get("code");
  if (!code) return null;
  url.searchParams.delete("code");
  window.history.replaceState(null, "", url.toString());
  const verifier = sessionStorage.getItem(VERIFIER_KEY);
  sessionStorage.removeItem(VERIFIER_KEY);
  if (!verifier) throw new Error("OAuth verifier missing; please try connecting again.");
  const res = await fetch("https://openrouter.ai/api/v1/auth/keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
  });
  if (!res.ok) throw new Error(`OpenRouter key exchange failed (${res.status})`);
  const { key } = (await res.json()) as { key: string };
  return key;
}
