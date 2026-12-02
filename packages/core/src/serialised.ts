/**
 * Run asynchronous work one call at a time, in call order (#113 review).
 *
 * Written for the tool-usage flush, which has two independent callers — the 60 s heartbeat pass and
 * `runtime.close()` — and a read-modify-write body: it snapshots the pending delta, commits it, then
 * *subtracts* what it wrote. Two overlapping runs snapshot the same delta, both add it to the durable
 * document, and the second subtraction then removes a counter that was already written, inflating a
 * lifetime total permanently. Sequential calls are harmless (the second finds nothing pending), so the
 * only thing missing was a rule that they cannot overlap.
 *
 * Chaining rather than early-returning matters for the close path: a flush queued behind the running
 * one still sees everything that landed in the meantime, instead of returning "busy" and dropping it.
 */
export function serialised<T>(task: () => Promise<T>): () => Promise<T> {
  let tail: Promise<void> = Promise.resolve();
  return () => {
    const run = tail.then(task);
    // The tail must never reject, or every later call would inherit this call's failure.
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}
