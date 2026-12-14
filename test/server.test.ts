import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import OpenAI from "openai";
import { type MockServer, startMockServer } from "../src/server.ts";
import { exampleRules, openai, root } from "./helpers.ts";

let server: MockServer;
before(async () => {
  server = await startMockServer({ rules: exampleRules, port: 0 });
});
after(async () => {
  await server.close();
});

describe("chat completions through the official OpenAI SDK", () => {
  it("returns deterministic JSON completions with templates and usage", async () => {
    server.reset();
    const client = openai(server.url);
    const res = await client.chat.completions.create({
      model: "openai/gpt-4o-mini",
      messages: [{ role: "user", content: "hello world" }],
    });
    assert.equal(res.object, "chat.completion");
    assert.equal(res.model, "openai/gpt-4o-mini");
    assert.equal(res.choices[0]?.message.content, "Hello from openai/gpt-4o-mini! You said: world");
    assert.equal(res.choices[0]?.finish_reason, "stop");
    assert.ok((res.usage?.total_tokens ?? 0) > 0);
    const again = await client.chat.completions.create({
      model: "openai/gpt-4o-mini",
      messages: [{ role: "user", content: "hello world" }],
    });
    assert.equal(
      again.id.split("-").slice(0, 3).join("-"),
      res.id.split("-").slice(0, 3).join("-"),
    );
    assert.equal(server.requests().length, 2);
    assert.equal(server.requests()[0]?.ruleId, "greeting");
  });

  it("streams content in chunks with an optional usage chunk", async () => {
    const client = openai(server.url);
    const stream = await client.chat.completions.create({
      model: "mock/echo",
      messages: [{ role: "user", content: "tell me something long enough to be chunked" }],
      stream: true,
      stream_options: { include_usage: true },
    });
    let text = "";
    let chunks = 0;
    let finish: string | null | undefined;
    let usage = 0;
    for await (const chunk of stream) {
      chunks++;
      text += chunk.choices[0]?.delta.content ?? "";
      finish = chunk.choices[0]?.finish_reason ?? finish;
      usage = chunk.usage?.total_tokens ?? usage;
    }
    assert.equal(text, "Mock response to: tell me something long enough to be chunked");
    assert.ok(chunks > 6, `expected several chunks, got ${chunks}`);
    assert.equal(finish, "stop");
    assert.ok(usage > 0);
  });

  it("returns tool calls in JSON and streaming modes", async () => {
    const client = openai(server.url);
    const tools: OpenAI.Chat.ChatCompletionTool[] = [
      {
        type: "function",
        function: { name: "get_weather", parameters: { type: "object", properties: {} } },
      },
    ];
    const res = await client.chat.completions.create({
      model: "mock/echo",
      messages: [{ role: "user", content: "What is the weather in Paris?" }],
      tools,
    });
    const call = res.choices[0]?.message.tool_calls?.[0];
    assert.equal(res.choices[0]?.finish_reason, "tool_calls");
    assert.equal(call?.type === "function" ? call.function.name : "", "get_weather");
    assert.deepEqual(JSON.parse(call?.type === "function" ? call.function.arguments : "{}"), {
      city: "Paris",
    });

    const runner = client.chat.completions.stream({
      model: "mock/echo",
      messages: [{ role: "user", content: "weather in Paris" }],
      tools,
    });
    const final = await runner.finalChatCompletion();
    const streamed = final.choices[0]?.message.tool_calls?.[0];
    assert.equal(streamed?.type === "function" ? streamed.function.name : "", "get_weather");
  });

  it("injects HTTP errors that SDK retries can recover from", async () => {
    server.reset();
    await assert.rejects(
      openai(server.url, 0).chat.completions.create({
        model: "x",
        messages: [{ role: "user", content: "flaky" }],
      }),
      (error: unknown) => error instanceof OpenAI.APIError && error.status === 503,
    );
    server.reset();
    const recovered = await openai(server.url, 2).chat.completions.create({
      model: "x",
      messages: [{ role: "user", content: "flaky" }],
    });
    assert.equal(recovered.choices[0]?.message.content, "Recovered after a retry");
    assert.deepEqual(
      server.requests().map((r) => r.status),
      [503, 200],
    );
  });

  it("simulates OpenRouter model fallbacks", async () => {
    const res = await fetch(`${server.url}/api/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: ["openai/gpt-4o-mini", "anthropic/claude-sonnet"],
        messages: [{ role: "user", content: "please fallback" }],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-mock-fallbacks"), "openai/gpt-4o-mini:429");
    const body = (await res.json()) as { model: string };
    assert.equal(body.model, "anthropic/claude-sonnet");
    const direct = await fetch(`${server.url}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "fallback" }],
      }),
    });
    assert.equal(direct.status, 429);
    assert.equal(direct.headers.get("retry-after"), "1");
    assert.deepEqual(await direct.json(), {
      error: { message: "Rate limit exceeded", type: "rate_limit_error", code: 429 },
    });
  });

  it("applies latency", async () => {
    const started = Date.now();
    const res = await openai(server.url).chat.completions.create({
      model: "x",
      messages: [{ role: "user", content: "be slow" }],
    });
    assert.equal(res.choices[0]?.message.content, "Finally.");
    assert.ok(Date.now() - started >= 290);
  });
});

describe("protocol details", () => {
  it("emits a mid-stream error event and processing comments", async () => {
    const local = await startMockServer({
      port: 0,
      rules: {
        defaults: { processingComments: true, chunkSize: 2 },
        rules: [{ error: { status: 502, afterChunks: 2 } }],
        fallback: { response: { content: "abcdefgh" } },
      },
    });
    try {
      const res = await fetch(`${local.url}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({
          model: "x",
          stream: true,
          messages: [{ role: "user", content: "x" }],
        }),
      });
      const text = await res.text();
      assert.match(text, /^: OPENROUTER PROCESSING\n\n/);
      assert.match(
        text,
        /"error":\{"message":"Upstream provider error","type":"server_error","code":502\}/,
      );
      assert.match(text, /data: \[DONE\]\n\n$/);
    } finally {
      await local.close();
    }
  });

  it("validates requests, API keys and routes", async () => {
    const local = await startMockServer({ port: 0, rules: { defaults: { requireApiKey: true } } });
    try {
      const post = (body: string, auth = true) =>
        fetch(`${local.url}/v1/chat/completions`, {
          method: "POST",
          headers: auth ? { authorization: "Bearer k" } : {},
          body,
        });
      assert.equal((await post("{}", false)).status, 401);
      assert.equal((await post("{")).status, 400);
      assert.equal((await post(JSON.stringify({ model: "x", messages: [] }))).status, 400);
      assert.equal(
        (await post(JSON.stringify({ messages: [{ role: "user", content: "a" }] }))).status,
        400,
      );
      assert.equal(
        (await post(JSON.stringify({ model: "x", messages: [{ content: "a" }] }))).status,
        400,
      );
      const ok = await post(
        JSON.stringify({ model: "x", messages: [{ role: "user", content: "a" }] }),
      );
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get("x-mock-rule"), "fallback");
      assert.equal((await fetch(`${local.url}/nope`)).status, 404);
      const models = (await (await fetch(`${local.url}/v1/models`)).json()) as {
        data: { id: string }[];
      };
      assert.deepEqual(
        models.data.map((m) => m.id),
        ["mock/echo"],
      );
    } finally {
      await local.close();
    }
  });

  it("exposes admin endpoints to inspect requests and replace rules", async () => {
    const local = await startMockServer({ port: 0 });
    try {
      const chat = () =>
        fetch(`${local.url}/v1/chat/completions`, {
          method: "POST",
          body: JSON.stringify({ model: "x", messages: [{ role: "user", content: "q" }] }),
        }).then((r) => r.json() as Promise<{ choices: { message: { content: string } }[] }>);
      await chat();
      const log = (await (await fetch(`${local.url}/__mock/requests`)).json()) as {
        requests: unknown[];
      };
      assert.equal(log.requests.length, 1);
      const replaced = await fetch(`${local.url}/__mock/rules`, {
        method: "POST",
        body: JSON.stringify({ rules: [{ response: { content: "replaced" } }] }),
      });
      assert.equal(replaced.status, 200);
      assert.equal((await chat()).choices[0]?.message.content, "replaced");
      const bad = await fetch(`${local.url}/__mock/rules`, {
        method: "POST",
        body: JSON.stringify({ rules: [{}] }),
      });
      assert.equal(bad.status, 400);
      assert.equal((await fetch(`${local.url}/__mock/requests`, { method: "DELETE" })).status, 200);
      assert.equal((await fetch(`${local.url}/__mock/reset`, { method: "POST" })).status, 200);
      assert.equal(local.requests().length, 0);
    } finally {
      await local.close();
    }
  });
});

describe("cli", () => {
  it("starts from the command line with a rules file", async () => {
    const child = spawn(
      process.execPath,
      [
        join(root, "src", "bin.ts"),
        "--rules",
        join(root, "mock-rules.example.json"),
        "--port",
        "0",
        "--quiet",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      const url = await new Promise<string>((resolve, reject) => {
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (d: string) => {
          const m = /listening on (\S+) with 5 rules/.exec(d);
          if (m?.[1]) resolve(m[1]);
        });
        child.on("exit", (code) => reject(new Error(`exited with ${code}`)));
      });
      const res = await openai(url).chat.completions.create({
        model: "x",
        messages: [{ role: "user", content: "hi" }],
      });
      assert.equal(res.choices[0]?.message.content, "Hello from x! You said:");
    } finally {
      child.kill("SIGTERM");
    }
  });

  it("rejects a bad rules file", async () => {
    const child = spawn(
      process.execPath,
      [join(root, "src", "bin.ts"), "--rules", "/nonexistent.json"],
      {
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    assert.equal(code, 2);
  });
});
