import assert from "node:assert/strict";
import { it } from "node:test";
import { collectBoundedBytes } from "../src/bounded-bytes.ts";

it("collects an empty or bounded byte stream", async () => {
  assert.deepEqual(await collectBoundedBytes((async function* () {})(), 3), Buffer.alloc(0));
  assert.deepEqual(
    await collectBoundedBytes(
      (async function* () {
        yield Buffer.from("ab");
        yield Buffer.from("c");
      })(),
      3,
    ),
    Buffer.from("abc"),
  );
});

it("stops collecting when the byte limit is exceeded", async () => {
  let continued = false;
  const result = await collectBoundedBytes(
    (async function* () {
      yield Buffer.from("ab");
      yield Buffer.from("cd");
      continued = true;
    })(),
    3,
  );
  assert.equal(result, undefined);
  assert.equal(continued, false);
});
