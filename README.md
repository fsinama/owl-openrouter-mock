<p align="center"><img src="docs/banner.svg" alt="owl-openrouter-mock" width="100%"></p>

# owl-openrouter-mock

[![CI](https://github.com/fsinama/owl-openrouter-mock/actions/workflows/ci.yml/badge.svg)](https://github.com/fsinama/owl-openrouter-mock/actions/workflows/ci.yml)

Local OpenAI and OpenRouter compatible `/v1/chat/completions` server that answers from regex rules, streams over SSE, and injects latency, rate limits and outages so you can test retries and model fallbacks without spending tokens.

## Problem

Testing an LLM client against a real provider is slow, costs money and never fails on demand. Retry logic, OpenRouter `models` fallbacks, streaming parsers and tool-call handling stay untested until production. owl-openrouter-mock makes those paths deterministic.

## Quick start

```bash
npm install -g github:fsinama/owl-openrouter-mock
curl -sO https://raw.githubusercontent.com/fsinama/owl-openrouter-mock/main/mock-rules.example.json
owl-openrouter-mock --rules mock-rules.example.json --port 4010
```

Point any OpenAI-compatible client at `http://127.0.0.1:4010/v1` (or `http://127.0.0.1:4010/api/v1`, the OpenRouter path).

## Example

Input:

```bash
curl -s http://127.0.0.1:4010/api/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"models": ["openai/gpt-4o-mini", "anthropic/claude-sonnet"],
       "messages": [{"role": "user", "content": "please fallback"}]}'
```

With the example rules, `openai/*` answers 429 to messages containing "fallback", so the mock falls back to the next model like OpenRouter does. Output (response header `x-mock-fallbacks: openai/gpt-4o-mini:429`):

```json
{
  "id": "gen-mock-17e8b419ade4999a-1",
  "created": 1797264950,
  "model": "anthropic/claude-sonnet",
  "object": "chat.completion",
  "choices": [
    {
      "index": 0,
      "message": { "role": "assistant", "content": "Mock response to: please fallback" },
      "finish_reason": "stop",
      "logprobs": null
    }
  ],
  "usage": { "prompt_tokens": 4, "completion_tokens": 9, "total_tokens": 13 }
}
```

In a test suite:

```ts
import OpenAI from "openai";
import { startMockServer } from "owl-openrouter-mock";

const mock = await startMockServer({
  port: 0,
  rules: { rules: [{ match: { content: "flaky" }, sequence: [{ error: { status: 503 } }, { response: { content: "ok" } }] }] },
});
const client = new OpenAI({ apiKey: "test", baseURL: `${mock.url}/v1`, maxRetries: 2 });
const res = await client.chat.completions.create({ model: "x", messages: [{ role: "user", content: "flaky" }] });
// res.choices[0].message.content === "ok", after one 503
await mock.close();
```

## Architecture and configuration

```text
src/
  rules.ts    rules file schema, validation and defaults
  engine.ts   rule matching, counters (times, sequence), templates, OpenRouter fallback
  server.ts   HTTP server: JSON and SSE completions, errors, admin endpoints
  cli.ts      command line entry point
```

No runtime dependencies. The test suite drives the server with the official `openai` SDK (JSON, streaming, tool calls, retries).

### Rules file

Rules are evaluated in order; the first match wins, otherwise `fallback` answers.

```json
{
  "defaults": { "models": ["mock/echo"], "latencyMs": 0, "chunkSize": 16, "chunkDelayMs": 0, "requireApiKey": false, "processingComments": false },
  "rules": [
    { "id": "greeting", "match": { "content": "^(hello|hi)\\b(.*)", "flags": "i" }, "response": { "content": "Hello from {{model}}! You said:{{match.2}}" } },
    { "id": "tool", "match": { "content": "weather", "hasTools": true }, "response": { "toolCalls": [{ "name": "get_weather", "arguments": { "city": "Paris" } }] } },
    { "id": "rate-limit", "match": { "model": "^openai/" }, "times": 2, "error": { "status": 429, "retryAfter": 1 } },
    { "id": "flaky", "match": { "content": "flaky" }, "sequence": [{ "error": { "status": 503 } }, { "response": { "content": "ok" } }] },
    { "id": "cut", "match": { "content": "cut" }, "error": { "status": 502, "afterChunks": 3 } }
  ],
  "fallback": { "response": { "content": "Mock response to: {{lastUserMessage}}" } }
}
```

| Field | Description |
| --- | --- |
| `match.content`, `match.flags` | Regex on the last user message (`match.target`: `last-user`, `last`, `system`, `any`) |
| `match.model` | Regex on the requested model |
| `match.stream`, `match.hasTools` | Restrict to streaming requests or requests declaring tools |
| `response.content` | Text with `{{lastUserMessage}}`, `{{model}}`, `{{rule}}`, `{{match.N}}` placeholders |
| `response.toolCalls` | Function calls returned as `tool_calls` (finish reason `tool_calls`) |
| `error.status`, `error.message`, `error.retryAfter` | HTTP error in OpenAI format, with `Retry-After` |
| `error.afterChunks` | Streaming only: send N chunks, then an error event and `[DONE]` |
| `times` | Apply the rule at most N times |
| `sequence` | Successive outcomes; the last one repeats |
| `latencyMs`, `chunkSize`, `chunkDelayMs` | Timing, per rule, per step or in `defaults` |

When a request carries an OpenRouter `models` array, a 429 or 5xx outcome moves on to the next model; the response `model` field and the `x-mock-fallbacks` header show what happened.

### Endpoints

| Method and path | Description |
| --- | --- |
| `POST /v1/chat/completions`, `POST /api/v1/chat/completions` | Completions, JSON or SSE (`stream: true`, `stream_options.include_usage`) |
| `GET /v1/models` | Models from `defaults.models` |
| `GET /__mock/requests`, `DELETE /__mock/requests` | Inspect or clear the request log (model, rule, status, fallbacks, body) |
| `POST /__mock/reset` | Clear the log and rule counters |
| `POST /__mock/rules` | Replace the rules at runtime |
| `GET /health` | Liveness |

Every completion response carries `x-mock-rule` and `x-mock-model` headers.

### Command line

`owl-openrouter-mock [--rules mock-rules.json] [--port 4010] [--host 127.0.0.1] [--quiet]`. Without `--rules`, `./mock-rules.json` is used when present.

### Development

```bash
npm install
npm run lint
npm test
```

## License

MIT, see [LICENSE](LICENSE).
