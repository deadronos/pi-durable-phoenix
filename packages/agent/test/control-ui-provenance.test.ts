import assert from "node:assert/strict";
import { it } from "node:test";
import { promptOrigin } from "../src/control-ui-provenance.ts";

it("infers the channel from the request-id convention and defaults to 'system', not Telegram", () => {
  assert.deepEqual(promptOrigin("web:abc", "owner"), { source: "browser", role: "owner" });
  assert.deepEqual(promptOrigin("browser:abc", "guest"), { source: "browser", role: "guest" });
  assert.deepEqual(promptOrigin("tg:12345:555", "owner"), { source: "telegram", role: "owner" });
  assert.deepEqual(promptOrigin("telegram:abc", "guest"), { source: "telegram", role: "guest" });
  // Neither convention: claiming Telegram here credited the owner channel for input it never
  // sent, and put a wrong badge on the transcript (#112 review).
  assert.deepEqual(promptOrigin("cron:nightly", "owner"), { source: "system", role: "owner" });
  assert.deepEqual(promptOrigin(undefined, "owner"), { source: "system", role: "owner" });
});
