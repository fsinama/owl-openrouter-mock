import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { RuleEngine, renderTemplate } from "../src/engine.ts";
import { loadRules, parseRules, RulesError } from "../src/rules.ts";
import { exampleRules, root } from "./helpers.ts";

const user = (content: string) => ({ model: "mock/echo", messages: [{ role: "user", content }] });

describe("rules", () => {
  it("loads the example rules file", () => {
    const config = loadRules(join(root, "mock-rules.example.json"));
    assert.equal(config.rules.length, 5);
    assert.equal(config.defaults.chunkSize, 8);
    assert.equal(config.defaults.requireApiKey, false);
  });

  it("rejects invalid rules with precise messages", () => {
    assert.throws(() => parseRules([]), RulesError);
    assert.throws(() => parseRules({ rules: {} }), /'rules' must be an array/);
    assert.throws(() => parseRules({ rules: [{ id: "x" }] }), /rules\[0\] \(x\): needs a response/);
    assert.throws(
      () => parseRules({ rules: [{ match: { content: "(" }, response: {} }] }),
      /invalid regular expression/,
    );
    assert.throws(() => parseRules({ rules: [{ error: { status: 200 } }] }), /between 400 and 599/);
    assert.throws(
      () => parseRules({ rules: [{ response: {}, error: { status: 500 } }] }),
      /either response or error/,
    );
    assert.throws(() => parseRules({ rules: [{ response: {}, times: 0 }] }), /positive integer/);
    assert.throws(() => parseRules({ rules: [{ sequence: [] }] }), /non-empty array/);
    assert.throws(
      () => parseRules({ rules: [{ response: { toolCalls: [{}] } }] }),
      /toolCalls\[0\]\.name/,
    );
    assert.throws(() => parseRules({ rules: [{ response: {}, chunkSize: 0 }] }), /chunkSize/);
    assert.throws(() => parseRules({ defaults: { models: [] } }), /defaults.models/);
    const file = join(tmpdir(), `owl-mock-${process.pid}.json`);
    writeFileSync(file, "{");
    assert.throws(() => loadRules(file), /invalid JSON/);
    assert.throws(() => loadRules(`${file}.missing`), /Cannot read/);
  });

  it("renders templates", () => {
    const vars = { lastUserMessage: "hi", model: "m", rule: "r", captures: ["all", "one"] };
    assert.equal(
      renderTemplate(
        "{{ lastUserMessage }}/{{model}}/{{rule}}/{{match.1}}/{{match.9}}/{{other}}",
        vars,
      ),
      "hi/m/r/one//{{other}}",
    );
  });
});

describe("RuleEngine", () => {
  it("matches the first rule in order and falls back", () => {
    const engine = new RuleEngine(parseRules(exampleRules));
    assert.equal(engine.decide(user("Hello there")).ruleId, "greeting");
    assert.deepEqual(engine.decide(user("hi you")).captures, ["hi you", "hi", " you"]);
    assert.equal(engine.decide(user("weather in Paris")).ruleId, "fallback");
    assert.equal(
      engine.decide({ ...user("weather in Paris"), tools: [{ type: "function" }] }).ruleId,
      "weather-tool",
    );
  });

  it("honors times, sequences and reset", () => {
    const engine = new RuleEngine(
      parseRules({
        rules: [
          { id: "once", times: 1, response: { content: "a" } },
          { id: "seq", sequence: [{ response: { content: "1" } }, { response: { content: "2" } }] },
        ],
      }),
    );
    assert.equal(engine.decide(user("x")).ruleId, "once");
    assert.equal(engine.decide(user("x")).step.response?.content, "1");
    assert.equal(engine.decide(user("x")).step.response?.content, "2");
    assert.equal(engine.decide(user("x")).step.response?.content, "2");
    engine.reset();
    assert.equal(engine.decide(user("x")).ruleId, "once");
  });

  it("targets system, any and last messages, model and stream filters", () => {
    const engine = new RuleEngine(
      parseRules({
        rules: [
          {
            id: "sys",
            match: { content: "pirate", target: "system" },
            response: { content: "arr" },
          },
          { id: "stream-only", match: { stream: true }, response: { content: "s" } },
          { id: "claude", match: { model: "^anthropic/" }, response: { content: "c" } },
          { id: "any", match: { content: "needle", target: "any" }, response: { content: "n" } },
        ],
      }),
    );
    const messages = [
      { role: "system", content: "You are a pirate" },
      { role: "user", content: "hello" },
    ];
    assert.equal(engine.decide({ model: "x", messages }).ruleId, "sys");
    assert.equal(engine.decide({ ...user("x"), stream: true }).ruleId, "stream-only");
    assert.equal(engine.decide({ ...user("x"), model: "anthropic/claude" }).ruleId, "claude");
    const parts = [
      { role: "assistant", content: [{ type: "text", text: "a needle" }] },
      { role: "user", content: "q" },
    ];
    assert.equal(engine.decide({ model: "x", messages: parts }).ruleId, "any");
  });

  it("falls back across OpenRouter models on 429 and 5xx", () => {
    const engine = new RuleEngine(parseRules(exampleRules));
    const decision = engine.decide({
      models: ["openai/gpt-4o-mini", "anthropic/claude-sonnet"],
      messages: [{ role: "user", content: "test fallback" }],
    });
    assert.equal(decision.model, "anthropic/claude-sonnet");
    assert.deepEqual(decision.attempts, [
      { model: "openai/gpt-4o-mini", ruleId: "primary-down", status: 429 },
    ]);
    const allDown = engine.decide({
      models: ["openai/a", "openai/b"],
      messages: [{ role: "user", content: "fallback" }],
    });
    assert.equal(allDown.step.error?.status, 429);
    assert.equal(allDown.attempts.length, 1);
  });
});
