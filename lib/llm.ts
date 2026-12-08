// lib/llm.ts — SERVER-SIDE ONLY. Never import this from a 'use client' file.
//
// Calls a free LLM and returns structured JSON (by forcing a single tool call).
// Provider order, using whichever keys are set in Vercel:
//   1. Groq free tier (GROQ_API_KEY): openai/gpt-oss-120b, then openai/gpt-oss-20b
//      if the first model hits its daily/minute limit (each model has its own quota).
//   2. Claude (ANTHROPIC_API_KEY) — optional, paid; only used if you ever set the key.
// Plain fetch, no SDK.

export interface LLMJSONOptions {
  system: string;
  user: string;
  toolName: string;
  toolDescription: string;
  schema: Record<string, unknown>;
  maxTokens: number;
  /** Optional Groq model order for this call (each model has its own free quota) */
  models?: string[];
}

export interface LLMJSONResult<T> {
  data: T | null;
  provider?: string;
  error?: string;
}

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';

function groqModels(): string[] {
  const primary = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
  const fallback = process.env.GROQ_FALLBACK_MODEL || 'openai/gpt-oss-20b';
  return primary === fallback ? [primary] : [primary, fallback];
}

async function post(url: string, headers: Record<string, string>, body: unknown) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25_000);
  try {
    return await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  } finally {
    clearTimeout(timeout);
  }
}

function parseJSON(text: string | undefined | null): any {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
      return JSON.parse(m[0]);
    } catch {
      return null;
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function callGroq<T>(opts: LLMJSONOptions, model: string): Promise<{ data: T | null; status: number }> {
  let res = await groqRequest(opts, model);
  // Free tier allows 8K tokens/minute: on 429 Groq says how long to wait (usually a few seconds).
  // Wait once (up to 12 s) instead of failing the visitor's search.
  if (res.status === 429) {
    const retryAfter = parseFloat(res.headers.get('retry-after') || '');
    const waitMs = Number.isFinite(retryAfter) ? Math.ceil(retryAfter * 1000) + 250 : 6000;
    if (waitMs <= 12_000) {
      console.warn(`[LLM] Groq ${model} 429, retrying in ${waitMs} ms`);
      await sleep(waitMs);
      res = await groqRequest(opts, model);
    }
  }
  return parseGroq<T>(res, opts, model);
}

function groqRequest(opts: LLMJSONOptions, model: string) {
  return post(
    GROQ_URL,
    { authorization: `Bearer ${process.env.GROQ_API_KEY}` },
    {
      model,
      max_tokens: opts.maxTokens,
      // gpt-oss models "think" before answering; low effort keeps token use (and the free quota) small
      ...(model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low' } : {}),
      messages: [
        { role: 'system', content: opts.system },
        { role: 'user', content: opts.user },
      ],
      tools: [
        {
          type: 'function',
          function: { name: opts.toolName, description: opts.toolDescription, parameters: opts.schema },
        },
      ],
      tool_choice: { type: 'function', function: { name: opts.toolName } },
    }
  );
}

async function parseGroq<T>(res: Response, opts: LLMJSONOptions, model: string): Promise<{ data: T | null; status: number }> {
  if (!res.ok) {
    const body = await res.text();
    console.error(`[LLM] Groq ${model} HTTP ${res.status}: ${body.slice(0, 300)}`);
    return { data: null, status: res.status };
  }

  const json = await res.json();
  const msg = json.choices?.[0]?.message;
  const args = msg?.tool_calls?.[0]?.function?.arguments;
  const data = parseJSON(args) ?? parseJSON(msg?.content);
  if (json.usage) console.log(`[LLM] Groq ${model} ${opts.toolName}: ${json.usage.total_tokens} tokens`);
  return { data: data as T | null, status: 200 };
}

async function callClaude<T>(opts: LLMJSONOptions): Promise<T | null> {
  const res = await post(
    ANTHROPIC_URL,
    { 'x-api-key': process.env.ANTHROPIC_API_KEY as string, 'anthropic-version': '2023-06-01' },
    {
      model: process.env.CLAUDE_MODEL || 'claude-haiku-5-5',
      max_tokens: opts.maxTokens,
      system: opts.system,
      tools: [{ name: opts.toolName, description: opts.toolDescription, input_schema: opts.schema }],
      tool_choice: { type: 'tool', name: opts.toolName },
      messages: [{ role: 'user', content: opts.user }],
    }
  );
  if (!res.ok) {
    console.error(`[LLM] Claude HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return null;
  }
  const json = await res.json();
  const block = (json.content || []).find((b: any) => b.type === 'tool_use');
  return (block?.input as T) ?? null;
}

export async function llmJSON<T>(opts: LLMJSONOptions): Promise<LLMJSONResult<T>> {
  if (!process.env.GROQ_API_KEY && !process.env.ANTHROPIC_API_KEY) {
    return { data: null, error: 'No AI key set on the server (GROQ_API_KEY)' };
  }

  if (process.env.GROQ_API_KEY) {
    for (const model of opts.models?.length ? opts.models : groqModels()) {
      try {
        const { data, status } = await callGroq<T>(opts, model);
        if (data) return { data, provider: `groq:${model}` };
        // 429 = this model's free quota is used up: try the next model.
        // Other errors (bad output, 5xx): also worth one try on the next model.
        if (status === 401 || status === 403) break; // bad key: other models won't help
      } catch (err: any) {
        console.error(`[LLM] Groq ${model} failed:`, err?.message || err);
      }
    }
  }

  if (process.env.ANTHROPIC_API_KEY) {
    try {
      const data = await callClaude<T>(opts);
      if (data) return { data, provider: 'claude' };
    } catch (err: any) {
      console.error('[LLM] Claude failed:', err?.message || err);
    }
  }

  return { data: null, error: 'AI providers unavailable or over their free limits' };
}
