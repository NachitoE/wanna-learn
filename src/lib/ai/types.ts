/**
 * Shared AI types (SPEC §12: OpenAI-compatible abstraction).
 * Pure types only — safe to import from anywhere, no runtime secrets here.
 */

export type Locale = "en" | "es";

/** User AI configuration, mirroring `user_ai_config` (SPEC §4/§12). */
export interface AiConfig {
  baseUrl: string;
  apiKey?: string;
  modeloChat: string;
  modeloVision?: string;
  modeloEmbedding?: string;
  locale: Locale;
  /** Optional expected embedding dimension (SPEC §5: single dimension per deployment). */
  embeddingDim?: number;
}

export type ChatRole = "system" | "user" | "assistant";

export interface TextPart {
  type: "text";
  text: string;
}

export interface ImageUrlPart {
  type: "image_url";
  image_url: { url: string; detail?: "auto" | "low" | "high" };
}

export type ContentPart = TextPart | ImageUrlPart;

export interface ChatMessage {
  role: ChatRole;
  content: string | ContentPart[];
}

export interface ChatOptions {
  model?: string;
  temperature?: number;
  maxTokens?: number;
  /** Per-call timeout override (ms). Falls back to the client default. */
  timeoutMs?: number;
  signal?: AbortSignal;
  locale?: Locale;
}

export interface ChatJsonOptions extends ChatOptions {
  /**
   * Whether to send `response_format: { type: "json_object" }`.
   * Defaults to true; set false for providers that reject it — the reply
   * is still parsed (and still throws when it is not valid JSON).
   */
  jsonMode?: boolean;
}

export interface VisionOptions extends ChatOptions {
  mimeType?: string;
}

export interface JudgeFillInput {
  /** The correct answer (primary accepted answer). */
  correct: string;
  /** Accepted variants / synonyms from the question (`aceptadas`). */
  accepted?: string[];
  userAnswer: string;
  explanation?: string;
  locale?: Locale;
}

export interface JudgeFillResult {
  correct: boolean;
  feedback: string;
}

/** Function shape injected into hybrid grading (`quiz/grading.ts`). */
export type FillJudgeFn = (input: JudgeFillInput) => Promise<JudgeFillResult>;
