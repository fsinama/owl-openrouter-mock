import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadRules, type MockConfig, parseRules } from "./rules.ts";
import { startMockServer } from "./server.ts";

export const VERSION = "0.1.0";

const HELP = `Usage: owl-openrouter-mock [options]

Starts an OpenAI and OpenRouter compatible mock at /v1/chat/completions and /api/v1/chat/completions.

Options:
  -r, --rules <path>   Rules file (default: ./mock-rules.json when present)
  -p, --port <port>    Port (default 4010)
      --host <host>    Host (default 127.0.0.1)
      --quiet          Do not log requests
  -h, --help           Show this help
  -v, --version        Show the version
`;

export async function main(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        rules: { type: "string", short: "r" },
        port: { type: "string", short: "p", default: "4010" },
        host: { type: "string", default: "127.0.0.1" },
        quiet: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 2;
  }
  const { values } = parsed;
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    process.stderr.write("--port must be an integer between 0 and 65535\n");
    return 2;
  }
  let rules: MockConfig;
  try {
    const path = values.rules ? resolve(String(values.rules)) : resolve("mock-rules.json");
    rules = values.rules || existsSync(path) ? loadRules(path) : parseRules(undefined);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 2;
  }
  const log = values.quiet
    ? undefined
    : (m: string) => process.stderr.write(`[owl-openrouter-mock] ${m}\n`);
  const server = await startMockServer({
    rules,
    port,
    host: String(values.host),
    ...(log ? { log } : {}),
  });
  process.stdout.write(
    `owl-openrouter-mock listening on ${server.url} with ${rules.rules.length} rules\n`,
  );
  await new Promise<void>((done) => {
    const stop = () => {
      void server.close().then(() => done());
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}
