import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GrammyError } from "grammy";
import { sendChunked, splitTelegramMessage } from "../src/telegram.ts";

function tooManyRequests(retryAfter: number): GrammyError {
  return new GrammyError(
    "Too Many Requests",
    {
      ok: false,
      error_code: 429,
      description: `Too Many Requests: retry after ${String(retryAfter)}`,
      parameters: { retry_after: retryAfter },
    },
    "sendMessage",
    {},
  );
}

describe("splitTelegramMessage", () => {
  it("keeps a supplementary code point intact at the fallback boundary", () => {
    const prefix = "a".repeat(3_999);
    const text = `${prefix}🚀tail`;
    const chunks = splitTelegramMessage(text);

    assert.ok(chunks.every((chunk) => chunk.isWellFormed()));
    assert.ok(chunks.every((chunk) => chunk.length <= 4_000));
    assert.deepEqual(chunks, [prefix, "🚀tail"]);
  });

  it("still prefers a newline before the fallback boundary", () => {
    const prefix = "a".repeat(2_500);
    const tail = `${"b".repeat(1_498)}🚀tail`;

    assert.deepEqual(splitTelegramMessage(`${prefix}\n${tail}`), [prefix, tail]);
  });
});

describe("sendChunked (#121)", () => {
  it("waits the advertised retry_after and retries the same chunk", async () => {
    const chunks: string[] = [];
    const sleeps: number[] = [];
    let calls = 0;
    await sendChunked(
      async (chunk) => {
        calls += 1;
        if (calls === 1) throw tooManyRequests(3);
        chunks.push(chunk);
      },
      "hello",
      { sleep: async (ms) => void sleeps.push(ms) },
    );
    assert.deepEqual(chunks, ["hello"]);
    assert.equal(calls, 2);
    assert.ok(sleeps[0] !== undefined && sleeps[0] >= 3_000, "retry must honour retry_after");
  });

  it("spaces chunks apart so a long report does not trigger a 429", async () => {
    const long = "a".repeat(9_000);
    const expected = splitTelegramMessage(long);
    assert.ok(expected.length > 1);
    const sleeps: number[] = [];
    await sendChunked(async () => undefined, long, {
      sleep: async (ms) => void sleeps.push(ms),
    });
    assert.equal(sleeps.length, expected.length - 1);
    for (const ms of sleeps) assert.equal(ms, 350);
  });

  it("rethrows a non-429 error instead of retrying it", async () => {
    await assert.rejects(
      sendChunked(
        async () => {
          throw new Error("not a rate limit");
        },
        "hello",
        { sleep: async () => undefined },
      ),
      /not a rate limit/,
    );
  });

  it("skips empty and whitespace-only payloads without calling replyFn", async () => {
    assert.deepEqual(splitTelegramMessage(""), []);
    assert.deepEqual(splitTelegramMessage("   \n\t  "), []);
    assert.deepEqual(splitTelegramMessage(`${" ".repeat(4_001)}hello`), ["hello"]);

    const sent: string[] = [];
    await sendChunked(
      async (chunk) => {
        sent.push(chunk);
      },
      "   \n\t ",
      { sleep: async () => undefined },
    );
    assert.deepEqual(sent, []);
  });

  it("gives up after maxRetries and surfaces the last 429", async () => {
    let calls = 0;
    await assert.rejects(
      sendChunked(
        async () => {
          calls += 1;
          throw tooManyRequests(1);
        },
        "hello",
        { sleep: async () => undefined, maxRetries: 1 },
      ),
      (error: unknown) => error instanceof GrammyError && error.error_code === 429,
    );
    assert.equal(calls, 2);
  });
});
