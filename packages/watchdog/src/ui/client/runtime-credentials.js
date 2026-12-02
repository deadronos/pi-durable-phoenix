// #120: a configured model that is not in the built-in list used to be silently replaced by
// whatever the <select> defaulted to on the next save. Keep it as an explicit option.
function selectConfiguredModel(select, modelId) {
  if (!select || typeof modelId !== "string" || !modelId) return false;
  const options = Array.from(select.options || []);
  if (!options.some((option) => option.value === modelId)) {
    const custom = document.createElement("option");
    custom.value = modelId;
    custom.textContent = modelId + " (custom)";
    select.append(custom);
  }
  select.value = modelId;
  return true;
}

async function loadOpenCodeAuth() {
  renderAsyncState(els.ocStatus, "loading", "checking...");
  try {
    const res = await apiFetch("/api/auth/opencode");
    if (!res.ok) {
      await renderResponseFailure(els.ocStatus, res, "Unable to load OpenCode auth status.");
      return;
    }
    const data = await res.json();
    const cliBtn = document.getElementById("btn-oc-cli");
    if (cliBtn) cliBtn.hidden = !data.cliAvailable;
    const disconnectBtn = document.getElementById("btn-oc-disconnect");
    if (disconnectBtn) disconnectBtn.hidden = !data.configured;
    if (data.configured) {
      // #131: the fingerprint lets an operator match this against the /status line and
      // the auth-audit trail without either surface ever holding the key.
      // #140 P2-1: the masked key is gone — it was eight characters of the live key on a
      // surface that has no auth by default, and the fingerprint identifies it just as well.
      renderAsyncState(
        els.ocStatus,
        "ready",
        "connected (" +
          data.source +
          (data.fingerprint ? " · " + data.fingerprint : "") +
          (data.storeConfigured === false ? " · not in the dashboard store" : "") +
          ")",
      );
    } else {
      // Name every store that was checked: "not configured" alone is what made the
      // two-store trap (#131) invisible for a day.
      renderAsyncState(
        els.ocStatus,
        "empty",
        "not configured — checked " +
          ((data.checked && data.checked.length > 0 ? data.checked : ["no stores"]).join(", ") ||
            "no stores"),
      );
    }
    if (data.warnings && data.warnings.length > 0) {
      console.warn("[opencode-auth] " + data.warnings.join(" "));
    }
    if (data.modelConfig && data.modelConfig.provider === "opencode-go") {
      selectConfiguredModel(els.ocModel, data.modelConfig.modelId);
    }
  } catch {
    renderAsyncState(els.ocStatus, "error", "Unable to load OpenCode auth status.");
  }
}

// #120: saving a key restarts the active slot, so it goes through the confirm dialog instead
// of firing on a stray submit.
document.getElementById("opencode-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const modelId = els.ocModel.value;
  const apiKey = els.ocKey.value.trim();
  openConfirm(
    "Save OpenCode Go settings and restart?",
    "This writes auth.json and model-config.json, then restarts the active slot (" +
      (modelId || "no model") +
      "). The agent is unavailable for a few seconds.",
    "/api/auth/opencode",
    false,
    {
      action: "OpenCode configuration",
      body: { apiKey: apiKey || undefined, provider: "opencode-go", modelId, restart: true },
      onDone: async (res) => {
        if (res.ok) {
          els.ocKey.value = "";
          renderAsyncState(
            els.ocFeedback,
            "ready",
            "Saved to auth.json & model-config.json. Restarting active slot...",
          );
          await loadOpenCodeAuth();
        } else {
          await renderResponseFailure(els.ocFeedback, res, "Failed to save OpenCode Go settings.");
        }
      },
    },
  );
});

document.getElementById("btn-oc-disconnect").addEventListener("click", () => {
  openConfirm(
    "Disconnect OpenCode Go?",
    "This removes the stored OpenCode credentials from auth.json (the opencode-go and older opencode entries) and restarts the active slot so the agent stops using the key. A key that comes from OPENCODE_API_KEY or the pi CLI store is not affected.",
    "/api/auth/opencode",
    true,
    {
      action: "OpenCode disconnect",
      method: "DELETE",
      // #140 P2-4: a clear can request the restart the save path always had; without it the
      // agent keeps its boot-time key and "removed" only describes the file.
      body: { restart: true },
      onDone: async (res) => {
        if (res.ok) {
          renderAsyncState(
            els.ocFeedback,
            "ready",
            "Removed from auth.json. Restarting the active slot...",
          );
        } else {
          await renderResponseFailure(els.ocFeedback, res, "Failed to disconnect OpenCode Go.");
        }
        await loadOpenCodeAuth();
      },
    },
  );
});

document.getElementById("btn-oc-cli").addEventListener("click", async () => {
  renderMutationFeedback(els.ocFeedback, "loading", "Launching opencode auth login...");
  try {
    const res = await apiFetch("/api/auth/opencode/cli", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subcommand: "login" }),
    });
    await renderOpenCodeCliResult(res);
  } catch {
    renderMutationFeedback(
      els.ocFeedback,
      "error",
      "OpenCode CLI failed: unable to reach the watchdog.",
    );
  }
});

async function renderOpenCodeCliResult(res) {
  const data = await responsePayload(res);
  if (!res.ok) {
    const detail = safeServerDetail(data, "Unable to launch opencode CLI.");
    renderMutationFeedback(
      els.ocFeedback,
      "error",
      "OpenCode CLI failed (HTTP " + res.status + "): " + detail,
    );
    return false;
  }
  const started = Boolean(
    data && typeof data === "object" && "started" in data && data.started === true,
  );
  renderMutationFeedback(
    els.ocFeedback,
    started ? "ready" : "error",
    started
      ? "OpenCode CLI started — check the Live Logs panel below."
      : "OpenCode CLI did not start.",
  );
  return started;
}
