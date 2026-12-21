/**
 * AI Search Visibility service (ChatGPT / OpenAI, Gemini, Perplexity).
 *
 * Reads prompt templates from `src/hvac-audit/config/ai_prompts.json`, executes
 * configured prompts against real provider APIs, extracts brand/rival mentions,
 * position, accuracy, and citations, and records engine availability honestly.
 * Never fabricates answers or marks an unconfigured/failed engine as checked.
 */
import aiPromptsJson from '../hvac-audit/config/ai_prompts.json';
import type { AiAnswerInput, AiEngine, AiIntent } from '../repositories/ai-answers.repository';

interface ScoredPromptConfig {
  no: number;
  intent: AiIntent;
  prompt: string;
}

interface AiPromptsConfig {
  engines: AiEngine[];
  scored_prompts: ScoredPromptConfig[];
}

const PROMPTS = aiPromptsJson as unknown as AiPromptsConfig;
const DEFAULT_TIMEOUT_MS = 15_000;
/** Cap on each provider answer; answers are stored truncated to 4000 characters anyway. */
const DEFAULT_MAX_OUTPUT_TOKENS = 1024;

export interface AiRunContext {
  businessName: string;
  city: string;
  zip?: string | null;
  neighborhood?: string | null;
  rivalNames?: string[];
  businessCategory?: string;
}

export interface EngineRunStatus {
  engine: AiEngine;
  status: 'checked' | 'not_configured' | 'error';
  promptsAttempted: number;
  answersCollected: number;
  error?: string;
}

export interface AiVisibilityRunResult {
  answers: AiAnswerInput[];
  engineStatuses: EngineRunStatus[];
  /** Answers taken from `reusableAnswers` instead of a new provider call. */
  reusedAnswers: number;
  /** True when `reservePaidCalls` refused, so prompts without a reusable answer were skipped. */
  paidCallsSkipped: boolean;
}

/** A stored answer to the exact same prompt text on the same engine, safe to score again. */
export interface ReusableAiAnswer {
  engine: AiEngine;
  promptText: string;
  modelShown: string | null;
  answerText: string;
  sourcesCited: string[];
  runAt: Date | null;
}

export interface AiVisibilityRunOptions {
  /** Recent answers (same audit or same Google place). Matching prompts are not sent again. */
  reusableAnswers?: readonly ReusableAiAnswer[];
  /**
   * Asked once, before the first paid provider call of this run. Returning false skips every
   * prompt that has no reusable answer (daily budget reached). Omitted: calls are allowed.
   */
  reservePaidCalls?: () => Promise<boolean>;
}

export const BUDGET_SKIPPED_ERROR = 'Skipped: daily AI visibility budget reached';

export interface AiVisibilityServiceOptions {
  openAiApiKey?: string;
  geminiApiKey?: string;
  perplexityApiKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxOutputTokens?: number;
  maxRetries?: number;
  sleepImpl?: (ms: number) => Promise<void>;
}

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

class ProviderHttpError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly retryable: boolean,
    public readonly retryAfterMs?: number,
  ) {
    super(`HTTP ${httpStatus}`);
    this.name = 'ProviderHttpError';
  }
}

function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined;
  const secs = Number(headerVal);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(secs * 1000, 2_000);
  }
  return undefined;
}

export interface AiVisibilityService {
  runVisibilityChecks(ctx: AiRunContext, opts?: AiVisibilityRunOptions): Promise<AiVisibilityRunResult>;
}

const reuseKey = (engine: AiEngine, promptText: string) => `${engine}\u0000${promptText}`;

export function interpolatePrompt(template: string, ctx: AiRunContext): string | null {
  let out = template
    .replaceAll('[city]', ctx.city.trim())
    .replaceAll('[business]', ctx.businessName.trim());

  if (out.includes('[zip]')) {
    if (!ctx.zip?.trim()) return null;
    out = out.replaceAll('[zip]', ctx.zip.trim());
  }
  if (out.includes('[neighborhood]')) {
    if (!ctx.neighborhood?.trim()) return null;
    out = out.replaceAll('[neighborhood]', ctx.neighborhood.trim());
  }
  if (ctx.businessCategory === 'software_it') {
    out = out
      .replace(/\bHVAC contractors?\b/gi, 'software and AI development companies')
      .replace(/\bHVAC company\b/gi, 'AI and software development company')
      .replace(/\bheating and cooling company\b/gi, 'software engineering partner')
      .replace(/\bEmergency AC repair\b/gi, 'Rapid AI and software engineering support')
      .replace(/\b(?:AC repair|furnace replacement|ductless mini splits)\b/gi, 'custom AI and software development')
      .replace(/\bHVAC\b/gi, 'software and AI development');
  }
  return out;
}

function normalizeForMatch(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function containsBrand(answerText: string, brandName: string): boolean {
  const normBrand = normalizeForMatch(brandName);
  if (!normBrand) return false;
  return normalizeForMatch(answerText).includes(normBrand);
}

function detectPosition(answerText: string, brandName: string): 1 | 2 | 3 {
  const lower = answerText.toLowerCase();
  const idx = lower.indexOf(brandName.toLowerCase().trim());
  if (idx < 0) return 3;
  const before = lower.slice(0, idx);
  const numberedBefore = before.match(/(?:^|\n)\s*\d+[.)]/g)?.length ?? 0;
  if (numberedBefore <= 1 && idx < answerText.length * 0.35) return 1;
  if (numberedBefore <= 3 && idx < answerText.length * 0.65) return 2;
  return 3;
}

function extractDomains(text: string, extraUrls: string[] = []): string[] {
  const domains = new Set<string>();
  const matches = [...extraUrls, ...(text.match(/https?:\/\/[^\s)\]]+/gi) ?? [])];
  for (const raw of matches) {
    try {
      const host = new URL(raw).hostname.replace(/^www\./, '').toLowerCase();
      if (host) domains.add(host);
    } catch {
      // ignore malformed URL
    }
  }
  return [...domains].slice(0, 10);
}

export function evaluateAiAnswer(params: {
  prompt: ScoredPromptConfig;
  promptText: string;
  engine: AiEngine;
  modelShown: string;
  answerText: string;
  citations?: string[];
  ctx: AiRunContext;
}): AiAnswerInput {
  const named = containsBrand(params.answerText, params.ctx.businessName);
  const position = named ? detectPosition(params.answerText, params.ctx.businessName) : null;
  const rivals = params.ctx.rivalNames ?? [];
  const rival1Named = rivals[0] ? containsBrand(params.answerText, rivals[0]) : false;
  const rival2Named = rivals[1] ? containsBrand(params.answerText, rivals[1]) : false;
  const rival3Named = rivals[2] ? containsBrand(params.answerText, rivals[2]) : false;
  const accurate = named ? normalizeForMatch(params.answerText).includes(normalizeForMatch(params.ctx.city)) : null;

  return {
    promptNo: params.prompt.no,
    intent: params.prompt.intent,
    promptText: params.promptText,
    engine: params.engine,
    modelShown: params.modelShown,
    named,
    position,
    accurate,
    rival1Named,
    rival2Named,
    rival3Named,
    sentiment: named ? 'Positive' : 'Neutral',
    sourcesCited: extractDomains(params.answerText, params.citations),
    answerText: params.answerText.slice(0, 4000),
    runAt: new Date(),
  };
}

async function queryOpenAiCompatible(params: {
  url: string;
  apiKey: string;
  model: string;
  promptText: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  maxOutputTokens: number;
}): Promise<{ text: string; model: string; citations: string[] }> {
  const res = await params.fetchImpl(params.url, {
    method: 'POST',
    signal: AbortSignal.timeout(params.timeoutMs),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${params.apiKey}`,
    },
    body: JSON.stringify({
      model: params.model,
      messages: [{ role: 'user', content: params.promptText }],
      temperature: 0.2,
      max_tokens: params.maxOutputTokens,
    }),
  });
  if (!res.ok) {
    throw new ProviderHttpError(res.status, RETRYABLE_HTTP_STATUSES.has(res.status), parseRetryAfterMs(res.headers.get('retry-after')));
  }
  const data = (await res.json()) as {
    model?: string;
    citations?: string[];
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = data.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error('Empty response content');
  return {
    text,
    model: data.model ?? params.model,
    citations: Array.isArray(data.citations) ? data.citations.filter((c): c is string => typeof c === 'string') : [],
  };
}

async function queryGemini(params: {
  apiKey: string;
  promptText: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  maxOutputTokens: number;
}): Promise<{ text: string; model: string; citations: string[] }> {
  const model = 'gemini-flash-lite-latest';
  const res = await params.fetchImpl(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: 'POST',
      signal: AbortSignal.timeout(params.timeoutMs),
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': params.apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: params.promptText }] }],
        generationConfig: { maxOutputTokens: params.maxOutputTokens },
      }),
    },
  );
  if (!res.ok) {
    throw new ProviderHttpError(res.status, RETRYABLE_HTTP_STATUSES.has(res.status), parseRetryAfterMs(res.headers.get('retry-after')));
  }
  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('').trim();
  if (!text) throw new Error('Empty response content');
  return { text, model, citations: [] };
}

export function createAiVisibilityService(opts: AiVisibilityServiceOptions = {}): AiVisibilityService {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputTokens = opts.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const maxRetries = Math.min(Math.max(opts.maxRetries ?? 2, 0), 2);
  const sleepImpl = opts.sleepImpl ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const keys: Record<AiEngine, string | undefined> = {
    ChatGPT: opts.openAiApiKey?.trim() || undefined,
    Gemini: opts.geminiApiKey?.trim() || undefined,
    Perplexity: opts.perplexityApiKey?.trim() || undefined,
  };

  async function runEnginePromptOnce(engine: AiEngine, promptText: string): Promise<{ text: string; model: string; citations: string[] }> {
    const apiKey = keys[engine]!;
    if (engine === 'ChatGPT') {
      return queryOpenAiCompatible({
        url: 'https://api.openai.com/v1/chat/completions',
        apiKey,
        model: 'gpt-4o-mini',
        promptText,
        fetchImpl,
        timeoutMs,
        maxOutputTokens,
      });
    }
    if (engine === 'Perplexity') {
      return queryOpenAiCompatible({
        url: 'https://api.perplexity.ai/chat/completions',
        apiKey,
        model: 'sonar',
        promptText,
        fetchImpl,
        timeoutMs,
        maxOutputTokens,
      });
    }
    return queryGemini({ apiKey, promptText, fetchImpl, timeoutMs, maxOutputTokens });
  }

  async function runEnginePrompt(engine: AiEngine, promptText: string): Promise<{ text: string; model: string; citations: string[] }> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await runEnginePromptOnce(engine, promptText);
      } catch (err) {
        lastErr = err;
        const retryable = err instanceof ProviderHttpError ? err.retryable : true;
        if (!retryable || attempt >= maxRetries) {
          throw err;
        }
        const backoffMs = err instanceof ProviderHttpError && err.retryAfterMs !== undefined ? err.retryAfterMs : 250 * 2 ** attempt;
        await sleepImpl(Math.min(backoffMs, 2_000));
      }
    }
    throw lastErr;
  }

  return {
    async runVisibilityChecks(ctx, runOpts = {}) {
      const answers: AiAnswerInput[] = [];
      const engineStatuses: EngineRunStatus[] = [];
      const reusable = new Map((runOpts.reusableAnswers ?? []).map((a) => [reuseKey(a.engine, a.promptText), a]));
      let reusedAnswers = 0;
      let paidCallsSkipped = false;
      // One reservation per run, shared by all engines (they run in parallel).
      let paidCallsAllowed: Promise<boolean> | undefined;
      const mayCallProviders = () => (paidCallsAllowed ??= runOpts.reservePaidCalls ? runOpts.reservePaidCalls() : Promise.resolve(true));

      const runnablePrompts = PROMPTS.scored_prompts
        .map((p) => ({ config: p, text: interpolatePrompt(p.prompt, ctx) }))
        .filter((p): p is { config: ScoredPromptConfig; text: string } => p.text !== null);

      /** One prompt on one engine: a reused answer, a new provider answer, or null when skipped. */
      async function answerPrompt(engine: AiEngine, p: { config: ScoredPromptConfig; text: string }): Promise<AiAnswerInput | null> {
        const stored = reusable.get(reuseKey(engine, p.text));
        if (stored) {
          reusedAnswers++;
          const evaluated = evaluateAiAnswer({
            prompt: p.config,
            promptText: p.text,
            engine,
            modelShown: stored.modelShown ?? '',
            answerText: stored.answerText,
            citations: stored.sourcesCited.map((d) => `https://${d}`),
            ctx,
          });
          return { ...evaluated, modelShown: stored.modelShown, runAt: stored.runAt ?? evaluated.runAt };
        }
        if (!(await mayCallProviders())) {
          paidCallsSkipped = true;
          return null;
        }
        const res = await runEnginePrompt(engine, p.text);
        return evaluateAiAnswer({
          prompt: p.config,
          promptText: p.text,
          engine,
          modelShown: res.model,
          answerText: res.text,
          citations: res.citations,
          ctx,
        });
      }

      const engineResults = await Promise.all(
        PROMPTS.engines.map(async (engine): Promise<{ status: EngineRunStatus; answers: AiAnswerInput[] }> => {
          if (!keys[engine]) {
            return {
              status: { engine, status: 'not_configured', promptsAttempted: 0, answersCollected: 0 },
              answers: [],
            };
          }

          const engineAnswers: AiAnswerInput[] = [];
          let lastError: string | undefined;
          let skipped = false;
          const batchSize = 3;
          for (let i = 0; i < runnablePrompts.length; i += batchSize) {
            const batch = runnablePrompts.slice(i, i + batchSize);
            const settled = await Promise.allSettled(batch.map((p) => answerPrompt(engine, p)));
            for (const item of settled) {
              if (item.status === 'fulfilled') {
                if (item.value) engineAnswers.push(item.value);
                else skipped = true;
              } else {
                lastError = item.reason instanceof Error ? item.reason.message : 'Provider request failed';
              }
            }
          }

          const collected = engineAnswers.length;
          const error = lastError ?? (skipped ? BUDGET_SKIPPED_ERROR : undefined);
          return {
            status: {
              engine,
              status: collected > 0 ? 'checked' : 'error',
              promptsAttempted: runnablePrompts.length,
              answersCollected: collected,
              ...(error && collected === 0 ? { error } : {}),
            },
            answers: engineAnswers,
          };
        }),
      );

      for (const er of engineResults) {
        engineStatuses.push(er.status);
        answers.push(...er.answers);
      }

      return { answers, engineStatuses, reusedAnswers, paidCallsSkipped };
    },
  };
}
