import "server-only";

import type {
  AiConfig,
  ChatJsonOptions,
  ChatMessage,
  ChatOptions,
  FillJudgeFn,
  JudgeFillInput,
  JudgeFillResult,
  Locale,
  VisionOptions,
} from "./types";

/**
 * OpenAI-compatible AI client (SPEC §12).
 *
 * Built from the user's BYOK config server-side only. The API key is sent
 * as a Bearer token to the user's `baseUrl` and is never included in any
 * error message. All network access goes through the injected `fetchFn`
 * (defaults to global fetch) so the client is unit-testable offline.
 */

export interface AiClientConfig extends Partial<AiConfig> {
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
  defaultTimeoutMs?: number;
  fetchFn?: typeof fetch;
}

export class AiProviderError extends Error {
  readonly status?: number;
  readonly bodyExcerpt?: string;

  constructor(
    message: string,
    options?: { status?: number; bodyExcerpt?: string; cause?: unknown }
  ) {
    super(message);
    this.name = "AiProviderError";
    this.status = options?.status;
    this.bodyExcerpt = options?.bodyExcerpt;
    if (options?.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;
const BODY_EXCERPT_CHARS = 500;

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    throw new Error("createAiClient: baseUrl is required.");
  }
  return trimmed.replace(/\/+$/, "");
}

function redact(text: string, apiKey?: string): string {
  if (!apiKey) return text;
  return text.split(apiKey).join("[redacted]");
}

function excerpt(text: string, apiKey?: string): string {
  const clean = redact(text, apiKey).replace(/\s+/g, " ").trim();
  return clean.length > BODY_EXCERPT_CHARS
    ? `${clean.slice(0, BODY_EXCERPT_CHARS)}…`
    : clean;
}

/**
 * Build a short, sanitized detail from a fetch() rejection.
 *
 * Undici wraps the real network error as `cause.cause` (sometimes deeper)
 * of a generic TypeError("fetch failed"), e.g.
 * `{ message: "fetch failed", cause: { code: "ECONNRESET", message: "socket hang up" } }`.
 * Digging that chain surfaces codes such as ECONNRESET, ENOTFOUND,
 * UND_ERR_CONNECT_TIMEOUT or TLS/certificate errors that would otherwise
 * be swallowed by the generic "... failed." message. The result goes
 * through `excerpt`, so the apiKey is redacted and length is capped.
 */
function describeFetchCause(
  cause: unknown,
  apiKey?: string
): string | undefined {
  let code: string | undefined;
  let message: string | undefined;
  let current: unknown = cause;
  for (let depth = 0; depth < 5 && current != null; depth += 1) {
    if (typeof current === "string") {
      if (!message && current.trim()) message = current.trim();
      break;
    }
    if (typeof current !== "object") break;
    const record = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (!code && typeof record.code === "string") {
      const candidate = record.code.trim();
      if (/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(candidate)) {
        code = candidate;
      }
    }
    if (typeof record.message === "string" && record.message.trim()) {
      // Deeper causes overwrite the generic outer message ("fetch failed").
      message = record.message.trim();
    }
    current = record.cause;
  }
  const generic = new Set([
    "fetch failed",
    "this operation was aborted",
    "the operation was aborted",
    "aborterror",
    "aborted",
  ]);
  const useful =
    message && !generic.has(message.toLowerCase()) ? message : undefined;
  const detail = code && useful ? `${code}: ${useful}` : (code ?? useful);
  if (!detail) return undefined;
  const clean = excerpt(detail, apiKey);
  return clean === "" ? undefined : clean;
}

function stripCodeFence(text: string): string {
  const match = text
    .trim()
    .match(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/i);
  return match ? match[1].trim() : text.trim();
}

function parseJsonContent<T>(content: string, context: string): T {
  const candidate = stripCodeFence(content);
  try {
    return JSON.parse(candidate) as T;
  } catch (cause) {
    throw new AiProviderError(
      `${context}: provider did not return valid JSON.`,
      { bodyExcerpt: excerpt(candidate), cause }
    );
  }
}

export interface AiClient {
  readonly baseUrl: string;
  chatText(messages: ChatMessage[], opts?: ChatOptions): Promise<string>;
  /** Alias matching SPEC §12 naming (`chat(messages, {json})`). */
  chat(messages: ChatMessage[], opts?: ChatOptions): Promise<string>;
  chatJson<T = unknown>(
    messages: ChatMessage[],
    opts?: ChatJsonOptions
  ): Promise<T>;
  vision(
    imageBase64OrUrl: string,
    prompt: string,
    model?: string | VisionOptions
  ): Promise<string>;
  embed(texts: string[], model?: string): Promise<number[][]>;
  judgeFill(input: JudgeFillInput): Promise<JudgeFillResult>;
}

export function createAiClient(config: AiClientConfig): AiClient {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const apiKey = config.apiKey;
  const fetchFn: typeof fetch = config.fetchFn ?? fetch;
  const defaultTimeoutMs = config.timeoutMs ?? config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fallbackLocale: Locale = config.locale ?? "en";

  async function requestJson(
    path: string,
    body: unknown,
    opts?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<unknown> {
    const timeoutMs = opts?.timeoutMs ?? defaultTimeoutMs;
    const controller = new AbortController();
    const callerSignal = opts?.signal;
    let timedOut = false;

    const onCallerAbort = () => controller.abort(callerSignal?.reason);
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort(callerSignal.reason);
      else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs)
        : undefined;

    let response: Response;
    try {
      response = await fetchFn(`${baseUrl}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (cause) {
      const detail = describeFetchCause(cause, apiKey);
      if (timedOut) {
        throw new AiProviderError(
          `AI provider request to ${path} timed out after ${timeoutMs}ms${
            detail ? ` (${detail})` : ""
          }.`,
          { bodyExcerpt: detail, cause }
        );
      }
      throw new AiProviderError(
        `AI provider request to ${path} failed${
          callerSignal?.aborted ? " (aborted by caller)" : ""
        }${detail ? ` (${detail})` : ""}.`,
        { bodyExcerpt: detail, cause }
      );
    } finally {
      if (timer) clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener("abort", onCallerAbort);
    }

    const rawText = await response.text();
    if (!response.ok) {
      const bodyText = excerpt(rawText, apiKey);
      throw new AiProviderError(
        `AI provider error ${response.status} on ${path}${bodyText ? `: ${bodyText}` : ""}`,
        { status: response.status, bodyExcerpt: bodyText || undefined }
      );
    }
    try {
      return JSON.parse(rawText) as unknown;
    } catch (cause) {
      throw new AiProviderError(
        `AI provider returned non-JSON response on ${path}.`,
        { status: response.status, bodyExcerpt: excerpt(rawText, apiKey), cause }
      );
    }
  }

  function extractChatContent(payload: unknown): string {
    const choices = (payload as { choices?: unknown })?.choices;
    const first = Array.isArray(choices) ? choices[0] : undefined;
    const content = (first as { message?: { content?: unknown } })?.message
      ?.content;
    if (typeof content === "string" && content !== "") return content;
    // Some compatible providers return content parts.
    if (Array.isArray(content)) {
      const joined = content
        .map((part) =>
          typeof part === "object" && part !== null && "text" in part
            ? String((part as { text?: unknown }).text ?? "")
            : ""
        )
        .join("");
      if (joined !== "") return joined;
    }
    // Reasoning models (e.g. Muse Ember on OpenRouter) can spend the whole
    // output budget on reasoning and return content=null with
    // finish_reason="length". Surface that plainly instead of dumping the
    // raw provider payload into the UI.
    const finishReason = (
      first as { finish_reason?: unknown; native_finish_reason?: unknown }
    )?.finish_reason ?? (first as { native_finish_reason?: unknown })?.native_finish_reason;
    if (finishReason === "length") {
      throw new AiProviderError(
        "Model returned no content: it hit max_output_tokens while reasoning. Increase maxTokens or use a non-reasoning chat model."
      );
    }
    throw new AiProviderError(
      "AI provider response has no choices[0].message.content."
    );
  }

  function resolveChatModel(opts?: ChatOptions): string {
    const model = opts?.model ?? config.modeloChat;
    if (!model) {
      throw new Error(
        "createAiClient: no chat model configured (modeloChat / opts.model)."
      );
    }
    return model;
  }

  async function chatText(
    messages: ChatMessage[],
    opts?: ChatOptions
  ): Promise<string> {
    const payload = await requestJson(
      "/chat/completions",
      {
        model: resolveChatModel(opts),
        messages,
        ...(opts?.temperature !== undefined
          ? { temperature: opts.temperature }
          : {}),
        ...(opts?.maxTokens !== undefined
          ? { max_tokens: opts.maxTokens }
          : {}),
      },
      opts
    );
    return extractChatContent(payload);
  }

  async function chatJson<T = unknown>(
    messages: ChatMessage[],
    opts?: ChatJsonOptions
  ): Promise<T> {
    const payload = await requestJson(
      "/chat/completions",
      {
        model: resolveChatModel(opts),
        messages,
        ...(opts?.temperature !== undefined
          ? { temperature: opts.temperature }
          : {}),
        ...(opts?.maxTokens !== undefined
          ? { max_tokens: opts.maxTokens }
          : {}),
        ...(opts?.jsonMode !== false
          ? { response_format: { type: "json_object" } }
          : {}),
      },
      opts
    );
    return parseJsonContent<T>(extractChatContent(payload), "chatJson");
  }

  async function vision(
    imageBase64OrUrl: string,
    prompt: string,
    modelOrOpts?: string | VisionOptions
  ): Promise<string> {
    const opts: VisionOptions =
      typeof modelOrOpts === "string" ? { model: modelOrOpts } : (modelOrOpts ?? {});
    const model = opts.model ?? config.modeloVision ?? config.modeloChat;
    if (!model) {
      throw new Error(
        "vision: no vision/chat model configured (modeloVision / model)."
      );
    }
    const trimmed = imageBase64OrUrl.trim();
    const isUrl = /^(https?:\/\/|data:)/i.test(trimmed);
    const mimeType = opts.mimeType ?? "image/png";
    const url = isUrl ? trimmed : `data:${mimeType};base64,${trimmed.replace(/^data:[^,]*,/, "")}`;

    return chatText(
      [
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url } },
          ],
        },
      ],
      { ...opts, model }
    );
  }

  async function embed(texts: string[], model?: string): Promise<number[][]> {
    if (texts.length === 0) return [];
    const embeddingModel = model ?? config.modeloEmbedding;
    if (!embeddingModel) {
      throw new Error(
        "embed: no embedding model configured (modeloEmbedding / model)."
      );
    }
    const payload = await requestJson("/embeddings", {
      model: embeddingModel,
      input: texts,
    });
    const data = (payload as { data?: unknown })?.data;
    if (!Array.isArray(data)) {
      throw new AiProviderError(
        "AI provider embeddings response has no data array.",
        { bodyExcerpt: excerpt(JSON.stringify(payload ?? ""), apiKey) }
      );
    }
    const sorted = [...data].sort((a, b) => {
      const ia = (a as { index?: number })?.index ?? 0;
      const ib = (b as { index?: number })?.index ?? 0;
      return ia - ib;
    });
    return sorted.map((item) => {
      const embedding = (item as { embedding?: unknown })?.embedding;
      if (!Array.isArray(embedding) || embedding.some((n) => typeof n !== "number")) {
        throw new AiProviderError(
          "AI provider embeddings response contains a non-numeric embedding."
        );
      }
      return embedding as number[];
    });
  }

  const judgeFill: FillJudgeFn = async (input: JudgeFillInput) => {
    const locale = input.locale ?? fallbackLocale;
    const langInstruction =
      locale === "es"
        ? "Respondé solo con JSON: {\"correct\": boolean, \"feedback\": string}. El feedback debe ser breve y en español."
        : 'Reply with JSON only: {"correct": boolean, "feedback": string}. Feedback must be short and in English.';
    const system = `You are a strict but fair grading judge for fill-in-the-blank answers. ${langInstruction}`;
    const user = [
      `Correct answer: ${input.correct}`,
      input.accepted && input.accepted.length > 0
        ? `Also accepted: ${input.accepted.join(", ")}`
        : undefined,
      `Student answer: ${input.userAnswer}`,
      input.explanation ? `Explanation: ${input.explanation}` : undefined,
      "Mark correct only if the student answer is semantically equivalent to an accepted answer.",
    ]
      .filter(Boolean)
      .join("\n");

    const parsed = await chatJson<JudgeFillResult>(
      [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      { temperature: 0 }
    );
    if (typeof parsed !== "object" || parsed === null || typeof parsed.correct !== "boolean") {
      throw new AiProviderError(
        "judgeFill: provider JSON did not match {correct: boolean, feedback: string}.",
        { bodyExcerpt: excerpt(JSON.stringify(parsed ?? ""), apiKey) }
      );
    }
    return {
      correct: parsed.correct,
      feedback: typeof parsed.feedback === "string" ? parsed.feedback : "",
    };
  };

  return {
    baseUrl,
    chatText,
    chat: chatText,
    chatJson,
    vision,
    embed,
    judgeFill,
  };
}
