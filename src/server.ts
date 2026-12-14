import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type ChatRequest,
  type Decision,
  estimateTokens,
  lastUserMessage,
  messageText,
  RuleEngine,
  renderTemplate,
  requestId,
} from "./engine.ts";
import { type MockConfig, type MockToolCall, parseRules, RulesError } from "./rules.ts";

export interface LoggedRequest {
  id: string;
  receivedAt: string;
  path: string;
  model: string;
  ruleId: string;
  status: number;
  stream: boolean;
  attempts: Decision["attempts"];
  body: ChatRequest;
}

export interface MockServerOptions {
  rules?: MockConfig | unknown;
  host?: string;
  port?: number;
  log?: (message: string) => void;
}

export interface MockServer {
  url: string;
  requests: () => LoggedRequest[];
  reset: () => void;
  setRules: (rules: unknown) => void;
  close: () => Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function json(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res
    .writeHead(status, { "content-type": "application/json", ...headers })
    .end(JSON.stringify(body));
}

function errorBody(status: number, message: string, type?: string): Record<string, unknown> {
  const defaultType =
    status === 401
      ? "authentication_error"
      : status === 429
        ? "rate_limit_error"
        : status >= 500
          ? "server_error"
          : "invalid_request_error";
  return { error: { message, type: type ?? defaultType, code: status } };
}

const STATUS_MESSAGES: Record<number, string> = {
  400: "Bad request",
  401: "Invalid API key",
  402: "Insufficient credits",
  403: "Forbidden",
  404: "Not found",
  408: "Request timed out",
  429: "Rate limit exceeded",
  500: "Internal server error",
  502: "Upstream provider error",
  503: "Service unavailable",
  504: "Gateway timeout",
};

function readBody(req: IncomingMessage, limit = 8 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("Request body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function validateRequest(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return "Request body must be a JSON object";
  const b = body as ChatRequest;
  if (!Array.isArray(b.messages) || b.messages.length === 0)
    return "'messages' must be a non-empty array";
  if (b.messages.some((m) => !m || typeof m !== "object" || typeof m.role !== "string")) {
    return "Every message needs a 'role'";
  }
  const hasModels =
    Array.isArray(b.models) && b.models.length > 0 && b.models.every((m) => typeof m === "string");
  if (typeof b.model !== "string" && !hasModels)
    return "'model' must be a string (or 'models' a non-empty array)";
  return undefined;
}

function toolCallsFor(calls: MockToolCall[], id: string) {
  return calls.map((call, i) => ({
    id: call.id ?? `call_${id.slice(-8)}_${i}`,
    type: "function" as const,
    function: {
      name: call.name,
      arguments:
        typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments ?? {}),
    },
  }));
}

function chunkText(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

/** Starts the mock server. Use port 0 for a random free port. */
export function startMockServer(options: MockServerOptions = {}): Promise<MockServer> {
  const engine = new RuleEngine(parseRules(options.rules));
  const log = options.log ?? (() => {});
  const requests: LoggedRequest[] = [];
  let counter = 0;

  async function completions(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ): Promise<void> {
    const config = engine.settings;
    if (config.defaults.requireApiKey && !/^Bearer\s+\S+/i.test(req.headers.authorization ?? "")) {
      json(res, 401, errorBody(401, "Missing or invalid Authorization header"));
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch (error) {
      const message = (error as Error).message;
      json(
        res,
        message.includes("too large") ? 413 : 400,
        errorBody(400, `Invalid JSON body: ${message}`),
      );
      return;
    }
    const invalid = validateRequest(body);
    if (invalid) {
      json(res, 400, errorBody(400, invalid));
      return;
    }
    const request = body as ChatRequest;
    counter += 1;
    const id = requestId(request, counter);
    const decision = engine.decide(request);
    const { step } = decision;
    const created = Math.floor(Date.now() / 1000);
    const vars = {
      lastUserMessage: lastUserMessage(request.messages),
      model: decision.model,
      rule: decision.ruleId,
      captures: decision.captures,
    };
    const content =
      step.response?.content !== undefined ? renderTemplate(step.response.content, vars) : "";
    const toolCalls = step.response?.toolCalls?.length
      ? toolCallsFor(step.response.toolCalls, id)
      : undefined;
    const finishReason = step.response?.finishReason ?? (toolCalls ? "tool_calls" : "stop");
    const promptTokens = estimateTokens(
      request.messages.map((m) => messageText(m.content)).join("\n"),
    );
    const completionTokens = estimateTokens(content + (toolCalls ? JSON.stringify(toolCalls) : ""));
    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    };
    const status = step.error && step.error.afterChunks === undefined ? step.error.status : 200;
    requests.push({
      id,
      receivedAt: new Date().toISOString(),
      path,
      model: decision.model,
      ruleId: decision.ruleId,
      status,
      stream: Boolean(request.stream),
      attempts: decision.attempts,
      body: request,
    });
    log(`${path} model=${decision.model} rule=${decision.ruleId} status=${status}`);
    const headers: Record<string, string> = {
      "x-mock-rule": decision.ruleId,
      "x-mock-model": decision.model,
    };
    if (decision.attempts.length)
      headers["x-mock-fallbacks"] = decision.attempts
        .map((a) => `${a.model}:${a.status}`)
        .join(",");

    if (step.latencyMs) await sleep(step.latencyMs);

    if (step.error && step.error.afterChunks === undefined) {
      if (step.error.retryAfter !== undefined)
        headers["retry-after"] = String(step.error.retryAfter);
      const message = step.error.message ?? STATUS_MESSAGES[step.error.status] ?? "Mock error";
      json(
        res,
        step.error.status,
        errorBody(step.error.status, renderTemplate(message, vars), step.error.type),
        headers,
      );
      return;
    }

    const base = { id, created, model: decision.model };
    if (!request.stream) {
      const message: Record<string, unknown> = {
        role: "assistant",
        content: toolCalls && !content ? null : content,
      };
      if (toolCalls) message.tool_calls = toolCalls;
      json(
        res,
        200,
        {
          ...base,
          object: "chat.completion",
          choices: [{ index: 0, message, finish_reason: finishReason, logprobs: null }],
          usage,
        },
        headers,
      );
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      ...headers,
    });
    const write = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
      write({
        ...base,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
    if (config.defaults.processingComments) res.write(": OPENROUTER PROCESSING\n\n");
    chunk({ role: "assistant", content: "" });
    const pieces = chunkText(content, step.chunkSize ?? 16);
    for (const [i, piece] of pieces.entries()) {
      if (step.error?.afterChunks !== undefined && i >= step.error.afterChunks) break;
      if (step.chunkDelayMs && i > 0) await sleep(step.chunkDelayMs);
      chunk({ content: piece });
    }
    if (step.error?.afterChunks !== undefined) {
      const message = step.error.message ?? STATUS_MESSAGES[step.error.status] ?? "Mock error";
      write({
        ...base,
        object: "chat.completion.chunk",
        ...errorBody(step.error.status, message, step.error.type),
        choices: [{ index: 0, delta: {}, finish_reason: "error" }],
      });
      res.end("data: [DONE]\n\n");
      return;
    }
    if (toolCalls) {
      chunk({ tool_calls: toolCalls.map((call, index) => ({ index, ...call })) });
    }
    chunk({}, finishReason);
    if (request.stream_options?.include_usage) {
      write({ ...base, object: "chat.completion.chunk", choices: [], usage });
    }
    res.end("data: [DONE]\n\n");
  }

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname.replace(/^\/api\/v1\//, "/v1/");
      if (req.method === "POST" && path === "/v1/chat/completions")
        return completions(req, res, url.pathname);
      if (req.method === "GET" && path === "/v1/models") {
        json(res, 200, {
          object: "list",
          data: engine.settings.defaults.models.map((id) => ({
            id,
            object: "model",
            created: 0,
            owned_by: "owl-openrouter-mock",
          })),
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/health")
        return json(res, 200, { status: "ok" });
      if (url.pathname === "/__mock/requests") {
        if (req.method === "GET") return json(res, 200, { requests });
        if (req.method === "DELETE") {
          requests.length = 0;
          return json(res, 200, { cleared: true });
        }
      }
      if (req.method === "POST" && url.pathname === "/__mock/reset") {
        requests.length = 0;
        engine.reset();
        return json(res, 200, { reset: true });
      }
      if (req.method === "POST" && url.pathname === "/__mock/rules") {
        try {
          engine.replace(parseRules(JSON.parse(await readBody(req))));
          return json(res, 200, { rules: engine.settings.rules.length });
        } catch (error) {
          const message =
            error instanceof RulesError
              ? error.message
              : `Invalid JSON: ${(error as Error).message}`;
          return json(res, 400, errorBody(400, message));
        }
      }
      json(res, 404, errorBody(404, `No route for ${req.method} ${url.pathname}`));
    })().catch((error: Error) => {
      if (!res.headersSent) json(res, 500, errorBody(500, error.message));
      else res.end();
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 4010, options.host ?? "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
      resolve({
        url: `http://${host}:${address.port}`,
        requests: () => [...requests],
        reset: () => {
          requests.length = 0;
          engine.reset();
        },
        setRules: (rules) => engine.replace(parseRules(rules)),
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}
