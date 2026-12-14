import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import OpenAI from "openai";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const exampleRules: unknown = JSON.parse(
  readFileSync(join(root, "mock-rules.example.json"), "utf8"),
);

export function openai(url: string, maxRetries = 0): OpenAI {
  return new OpenAI({ apiKey: "test-key", baseURL: `${url}/v1`, maxRetries });
}
