async function loadBehaviorConfig() {
  renderAsyncState(els.cfgFeedback, "loading", "Loading runtime config...");
  try {
    const res = await apiFetch("/api/config");
    if (!res.ok) {
      await renderResponseFailure(els.cfgFeedback, res, "Unable to load runtime config.");
      return;
    }
    const data = await res.json();
    if (data.config) {
      els.cfgEditor.value = JSON.stringify(data.config, null, 2);
      renderAsyncState(els.cfgFeedback, "ready", "Loaded " + data.path);
    } else {
      els.cfgEditor.value = "";
      renderAsyncState(
        els.cfgFeedback,
        "empty",
        "phoenix.config.json not initialized yet (starts on first agent boot).",
      );
    }
  } catch {
    renderAsyncState(els.cfgFeedback, "error", "Unable to load runtime config.");
  }
}

document.getElementById("btn-config-reload").addEventListener("click", () => {
  void loadBehaviorConfig();
});

function parseRuntimeConfigEditor(value) {
  try {
    const parsed = JSON.parse(value);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Configuration root must be a JSON object.");
    }
    return parsed;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    renderMutationFeedback(els.cfgFeedback, "error", "Invalid JSON: " + detail);
    return null;
  }
}

document.getElementById("btn-config-save").addEventListener("click", async () => {
  const parsed = parseRuntimeConfigEditor(els.cfgEditor.value);
  if (parsed === null) return;
  renderAsyncState(els.cfgFeedback, "loading", "Saving phoenix.config.json...");
  renderAsyncState(els.actionStatus, "loading", "Saving runtime config...");
  try {
    const res = await apiFetch("/api/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ config: parsed }),
    });
    const data = await res.json().catch(() => ({}));
    const responseForStatus = {
      ok: res.ok,
      status: res.status,
      json: async () => data,
    };
    await renderMutationResponse(els.actionStatus, "Config save", responseForStatus);
    if (res.ok) {
      els.cfgEditor.value = JSON.stringify(data.config, null, 2);
      renderAsyncState(els.cfgFeedback, "ready", "Saved! Agent hot-reloads on the next turn.");
    } else {
      await renderResponseFailure(
        els.cfgFeedback,
        {
          ...res,
          status: res.status,
          json: async () => data,
        },
        "Failed to save config.",
      );
    }
  } catch {
    renderAsyncState(els.cfgFeedback, "error", "Failed to save config.");
    renderAsyncState(
      els.actionStatus,
      "error",
      "Config save failed: unable to reach the watchdog.",
    );
  }
});
