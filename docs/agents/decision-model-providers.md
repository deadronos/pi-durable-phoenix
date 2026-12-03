# Decision Model Provider Plugins

Decision provider plugins let an optional or site-specific backend use its own transport while
Phoenix keeps redaction, response validation, timeouts, fallback, and durable heartbeat decisions.
The provider boundary is `DecisionProvider` in `@pi-phoenix/core`.

Place an extension module in the configured plugin directory (by default, `workspace/plugins/`).
Export a normal Pi Durable extension and attach a provider whose `id` matches the configured
`decisionModel.provider`:

```js
export default {
  name: "site-classifier",
  decisionProvider: {
    id: "site-classifier",
    async probe(signal) {
      const response = await fetch("https://classifier.example/health", { signal });
      return response.ok;
    },
    async classify(request, signal) {
      const response = await fetch("https://classifier.example/classify", {
        method: "POST",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          task: request.task,
          choices: request.choices,
          context: request.context,
        }),
      });
      if (!response.ok) return undefined;
      return await response.json(); // e.g. { choice: "skip", confidence: 0.9 }
    },
  },
};
```

Configure the same provider id and enable the desired hook:

```json
{
  "decisionModel": {
    "enabled": true,
    "provider": "site-classifier",
    "timeoutMs": 1500,
    "hooks": { "cronGate": true }
  }
}
```

The hot-loaded plugin loader discovers the extension, and the decision service selects its provider
before the bundled `kev` adapter or OpenAI-compatible endpoint. The adapter owns only wire transport
and response mapping. Phoenix applies its common timeout, redacts the context before calling the
adapter, rejects choices outside the request's `choices`, and returns the caller's `fallback` on
errors or uncertainty. Provider implementations should honor the supplied `AbortSignal`.

`packages/agent/test/decision-model.test.ts` verifies a workspace plugin is loaded and selected by
the heartbeat decision path; the test also checks that provider failure falls back and lets the
heartbeat run normally.
