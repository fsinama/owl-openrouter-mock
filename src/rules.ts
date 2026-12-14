import { readFileSync } from "node:fs";

/** A tool call the mock returns, in simplified form. */
export interface MockToolCall {
  name: string;
  arguments: Record<string, unknown> | string;
  id?: string;
}

export interface MockResponse {
  /** Assistant text. Supports {{lastUserMessage}}, {{model}}, {{match.N}} and {{rule}} placeholders. */
  content?: string;
  toolCalls?: MockToolCall[];
  finishReason?: "stop" | "length" | "tool_calls" | "content_filter";
}

export interface MockError {
  status: number;
  message?: string;
  type?: string;
  /** Seconds sent in the Retry-After header (429 and 503). */
  retryAfter?: number;
  /** Streaming only: emit this many content chunks before the error event. */
  afterChunks?: number;
}

/** One outcome: a response or an error, with optional timing overrides. */
export interface MockStep {
  response?: MockResponse;
  error?: MockError;
  latencyMs?: number;
  chunkSize?: number;
  chunkDelayMs?: number;
}

export interface MockMatch {
  /** Regex tested against the message content (the last user message by default). */
  content?: string;
  flags?: string;
  /** Which message to test: "last-user" (default), "any", "system" or "last". */
  target?: "last-user" | "any" | "system" | "last";
  /** Regex tested against the requested model id. */
  model?: string;
  /** Only match requests that do (true) or do not (false) ask for streaming. */
  stream?: boolean;
  /** Only match requests that declare at least one tool. */
  hasTools?: boolean;
}

export interface MockRule extends MockStep {
  id?: string;
  match?: MockMatch;
  /** Apply the rule at most this many times, then skip it. */
  times?: number;
  /** Successive outcomes; the last one repeats once the sequence is exhausted. */
  sequence?: MockStep[];
}

export interface MockDefaults {
  latencyMs: number;
  chunkSize: number;
  chunkDelayMs: number;
  /** Models listed by GET /v1/models. */
  models: string[];
  /** Require an Authorization: Bearer header. */
  requireApiKey: boolean;
  /** Emit ": OPENROUTER PROCESSING" comments before streamed chunks, like OpenRouter. */
  processingComments: boolean;
}

export interface MockConfig {
  defaults: MockDefaults;
  rules: MockRule[];
  fallback: MockStep;
}

export class RulesError extends Error {
  override name = "RulesError";
}

export const DEFAULTS: MockDefaults = {
  latencyMs: 0,
  chunkSize: 16,
  chunkDelayMs: 0,
  models: ["mock/echo"],
  requireApiKey: false,
  processingComments: false,
};

const DEFAULT_FALLBACK: MockStep = {
  response: { content: "Mock response to: {{lastUserMessage}}" },
};

function checkRegex(source: string | undefined, flags: string | undefined, where: string): void {
  if (source === undefined) return;
  try {
    new RegExp(source, flags);
  } catch (error) {
    throw new RulesError(`${where}: invalid regular expression: ${(error as Error).message}`);
  }
}

function checkStep(step: MockStep, where: string): void {
  if (!step || typeof step !== "object") throw new RulesError(`${where} must be an object`);
  if (step.error) {
    const status = step.error.status;
    if (!Number.isInteger(status) || status < 400 || status > 599) {
      throw new RulesError(`${where}: error.status must be an HTTP status between 400 and 599`);
    }
  }
  if (step.response && step.error)
    throw new RulesError(`${where}: use either response or error, not both`);
  for (const key of ["latencyMs", "chunkSize", "chunkDelayMs"] as const) {
    const v = step[key];
    if (v !== undefined && (typeof v !== "number" || v < 0 || (key === "chunkSize" && v < 1))) {
      throw new RulesError(`${where}: ${key} must be a positive number`);
    }
  }
  for (const [i, call] of (step.response?.toolCalls ?? []).entries()) {
    if (!call || typeof call.name !== "string" || !call.name) {
      throw new RulesError(`${where}: response.toolCalls[${i}].name is required`);
    }
  }
}

/** Validates a raw rules document and fills in defaults. */
export function parseRules(raw: unknown): MockConfig {
  if (raw === undefined || raw === null)
    return { defaults: { ...DEFAULTS }, rules: [], fallback: DEFAULT_FALLBACK };
  if (typeof raw !== "object" || Array.isArray(raw))
    throw new RulesError("Rules must be a JSON object");
  const doc = raw as { defaults?: Partial<MockDefaults>; rules?: unknown; fallback?: MockStep };
  if (doc.rules !== undefined && !Array.isArray(doc.rules))
    throw new RulesError("'rules' must be an array");
  const rules = (doc.rules ?? []) as MockRule[];
  rules.forEach((rule, i) => {
    const where = `rules[${i}]${rule?.id ? ` (${rule.id})` : ""}`;
    checkStep(rule, where);
    checkRegex(rule.match?.content, rule.match?.flags, where);
    checkRegex(rule.match?.model, undefined, where);
    if (rule.times !== undefined && (!Number.isInteger(rule.times) || rule.times < 1)) {
      throw new RulesError(`${where}: times must be a positive integer`);
    }
    if (rule.sequence !== undefined) {
      if (!Array.isArray(rule.sequence) || rule.sequence.length === 0) {
        throw new RulesError(`${where}: sequence must be a non-empty array`);
      }
      rule.sequence.forEach((step, j) => {
        checkStep(step, `${where}.sequence[${j}]`);
      });
    } else if (!rule.response && !rule.error) {
      throw new RulesError(`${where}: needs a response, an error or a sequence`);
    }
  });
  const fallback = doc.fallback ?? DEFAULT_FALLBACK;
  checkStep(fallback, "fallback");
  const defaults = { ...DEFAULTS, ...(doc.defaults ?? {}) };
  if (!Array.isArray(defaults.models) || defaults.models.length === 0) {
    throw new RulesError("defaults.models must be a non-empty array");
  }
  return { defaults, rules, fallback };
}

export function loadRules(path: string): MockConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new RulesError(`Cannot read rules file ${path}`);
  }
  try {
    return parseRules(JSON.parse(text));
  } catch (error) {
    if (error instanceof RulesError) throw new RulesError(`${path}: ${error.message}`);
    throw new RulesError(`${path}: invalid JSON: ${(error as Error).message}`);
  }
}
