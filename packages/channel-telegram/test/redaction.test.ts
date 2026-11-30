import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sendChunked, splitTelegramMessage } from "../src/telegram.ts";

describe("Telegram output redaction choke point", () => {
  it("redacts secrets before they reach the chat", async () => {
    const sent: string[] = [];
    await sendChunked(
      async (chunk) => {
        sent.push(chunk);
      },
      `deployed with ${["ghp", "_", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].join("")} and TOKEN=abcdefghijklmnopqrst`,
    );
    assert.equal(sent.length, 1);
    assert.ok(!sent[0]!.includes(["ghp", "_", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].join("")));
    assert.ok(!sent[0]!.includes("abcdefghijklmnopqrst"));
    assert.match(sent[0]!, /\[redacted:ghp_…6789\]/);
  });

  it("redacts before splitting, so a secret cannot straddle two messages", async () => {
    const secret = ["sk", "-proj-", "abcdefghijklmnopqrstuvwxyz012345"].join("");
    const text = `${"a".repeat(3_990)} ${secret} tail`;
    const sent: string[] = [];
    await sendChunked(async (chunk) => {
      sent.push(chunk);
    }, text);
    assert.ok(sent.length >= 2, "expected the message to be split");
    for (const chunk of sent) {
      assert.ok(
        !chunk.includes(secret.slice(0, 12)),
        `partial secret leaked: ${chunk.slice(0, 80)}`,
      );
    }
    assert.ok(splitTelegramMessage(text).length >= 2);
  });
});
