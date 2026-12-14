import { createHash } from "node:crypto";
import type { MockConfig, MockMatch, MockRule, MockStep } from "./rules.ts";

export interface ChatMessage {
  role: string;
  content?: unknown;
  [key: string]: unknown;
}

export interface ChatRequest {
  model?: string;
  models?: string[];
  messages: ChatMessage[];
  stream?: boolean;
  tools?: unknown[];
  stream_options?: { include_usage?: boolean };
  [key: string]: unknown;
}

export interface Decision {
  ruleId: string;
  model: string;
  step: MockStep;
  captures: string[];
  /** Models attempted before this one, with the error each produced (OpenRouter fallback). */
  attempts: Array<{ model: string; ruleId: string; status: number }>;
}

/** Flattens OpenAI message content (string or content parts) into text. */
export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .join("");
  }
  return "";
}

function targets(messages: ChatMessage[], target: MockMatch["target"]): string[] {
  const texts = (role?: string) =>
    messages.filter((m) => !role || m.role === role).map((m) => messageText(m.content));
  switch (target) {
    case "any":
      return texts();
    case "system":
      return texts("system");
    case "last":
      return texts().slice(-1);
    default:
      return texts("user").slice(-1);
  }
}

/** Fills {{lastUserMessage}}, {{model}}, {{rule}} and {{match.N}} placeholders. */
export function renderTemplate(
  template: string,
  vars: { lastUserMessage: string; model: string; rule: string; captures: string[] },
): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (whole, key: string) => {
    if (key === "lastUserMessage") return vars.lastUserMessage;
    if (key === "model") return vars.model;
    if (key === "rule") return vars.rule;
    const m = /^match\.(\d+)$/.exec(key);
    if (m) return vars.captures[Number(m[1])] ?? "";
    return whole;
  });
}

export function lastUserMessage(messages: ChatMessage[]): string {
  return targets(messages, "last-user")[0] ?? "";
}

/** Rough token estimate used for the usage block. */
export function estimateTokens(text: string): number {
  return text ? Math.max(1, Math.ceil(text.length / 4)) : 0;
}

export function requestId(request: ChatRequest, counter: number): string {
  const hash = createHash("sha256")
    .update(JSON.stringify(request.messages))
    .digest("hex")
    .slice(0, 16);
  return `gen-mock-${hash}-${counter}`;
}

/** Evaluates rules for each request, keeping per-rule hit counters. */
export class RuleEngine {
  private config: MockConfig;
  private readonly hits = new Map<number, number>();

  constructor(config: MockConfig) {
    this.config = config;
  }

  get settings(): MockConfig {
    return this.config;
  }

  replace(config: MockConfig): void {
    this.config = config;
    this.hits.clear();
  }

  reset(): void {
    this.hits.clear();
  }

  private matchRule(rule: MockRule, request: ChatRequest, model: string): string[] | undefined {
    const m = rule.match ?? {};
    if (m.model !== undefined && !new RegExp(m.model).test(model)) return undefined;
    if (m.stream !== undefined && Boolean(request.stream) !== m.stream) return undefined;
    if (
      m.hasTools !== undefined &&
      (Array.isArray(request.tools) && request.tools.length > 0) !== m.hasTools
    ) {
      return undefined;
    }
    if (m.content === undefined) return [];
    const regex = new RegExp(m.content, m.flags);
    for (const text of targets(request.messages, m.target)) {
      const found = regex.exec(text);
      if (found) return [...found].map((g) => g ?? "");
    }
    return undefined;
  }

  /** Picks the outcome for one model without trying fallbacks. */
  decideFor(request: ChatRequest, model: string): Omit<Decision, "attempts"> {
    for (const [index, rule] of this.config.rules.entries()) {
      const count = this.hits.get(index) ?? 0;
      if (rule.times !== undefined && count >= rule.times) continue;
      const captures = this.matchRule(rule, request, model);
      if (!captures) continue;
      this.hits.set(index, count + 1);
      const step = rule.sequence
        ? (rule.sequence[Math.min(count, rule.sequence.length - 1)] as MockStep)
        : rule;
      return {
        ruleId: rule.id ?? `rules[${index}]`,
        model,
        captures,
        step: {
          ...step,
          latencyMs: step.latencyMs ?? rule.latencyMs ?? this.config.defaults.latencyMs,
          chunkSize: step.chunkSize ?? rule.chunkSize ?? this.config.defaults.chunkSize,
          chunkDelayMs: step.chunkDelayMs ?? rule.chunkDelayMs ?? this.config.defaults.chunkDelayMs,
        },
      };
    }
    const fb = this.config.fallback;
    return {
      ruleId: "fallback",
      model,
      captures: [],
      step: {
        ...fb,
        latencyMs: fb.latencyMs ?? this.config.defaults.latencyMs,
        chunkSize: fb.chunkSize ?? this.config.defaults.chunkSize,
        chunkDelayMs: fb.chunkDelayMs ?? this.config.defaults.chunkDelayMs,
      },
    };
  }

  /**
   * Picks the outcome for a request. With an OpenRouter-style `models` list,
   * a 429 or 5xx outcome moves on to the next model, as OpenRouter fallbacks do.
   */
  decide(request: ChatRequest): Decision {
    const candidates = request.models?.length
      ? request.models
      : [request.model ?? this.config.defaults.models[0] ?? "mock/echo"];
    const attempts: Decision["attempts"] = [];
    let decision: Omit<Decision, "attempts"> | undefined;
    for (const [i, model] of candidates.entries()) {
      decision = this.decideFor(request, model);
      const status = decision.step.error?.status;
      const retryable = status !== undefined && (status === 429 || status >= 500);
      const isLast = i === candidates.length - 1;
      if (!retryable || isLast || decision.step.error?.afterChunks !== undefined) break;
      attempts.push({ model, ruleId: decision.ruleId, status: status as number });
    }
    return { ...(decision as Omit<Decision, "attempts">), attempts };
  }
}
