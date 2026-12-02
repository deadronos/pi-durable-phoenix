let pendingAction = null;
let pendingSpec = null;
let confirmationRequested = false;
// #120: one confirmed-action path for everything destructive or disruptive. Callers pass the
// request to send; the dialog alone decides whether it happens.
function openConfirm(title, message, endpoint, isDanger, spec = {}) {
  pendingAction = endpoint;
  pendingSpec = { method: "POST", body: {}, action: "Action", onDone: null, ...spec };
  confirmationRequested = false;
  els.dialogTitle.textContent = title;
  els.dialogMessage.textContent = message;
  els.dialogOk.className = isDanger ? "danger" : "primary";
  els.dialog.showModal();
}

els.dialogOk.addEventListener("click", () => {
  confirmationRequested = true;
});

els.dialog.addEventListener("cancel", () => {
  els.dialog.returnValue = "cancel";
  confirmationRequested = false;
  pendingAction = null;
  pendingSpec = null;
});

els.dialog.addEventListener("close", async () => {
  const result = els.dialog.returnValue;
  els.dialog.returnValue = "";
  const endpoint = pendingAction;
  const spec = pendingSpec || { method: "POST", body: {}, action: "Action", onDone: null };
  if (result !== "confirm" || !confirmationRequested || !endpoint) {
    confirmationRequested = false;
    pendingAction = null;
    pendingSpec = null;
    return;
  }
  confirmationRequested = false;
  pendingAction = null;
  pendingSpec = null;
  const action = spec.action;
  renderAsyncState(els.actionStatus, "loading", action + " in progress...");
  try {
    const res = await apiFetch(endpoint, {
      method: spec.method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(spec.body ?? {}),
    });
    await renderMutationResponse(els.actionStatus, action, res);
    if (typeof spec.onDone === "function") await spec.onDone(res);
  } catch {
    renderAsyncState(els.actionStatus, "error", action + " failed: unable to reach the watchdog.");
  }
});

document.getElementById("btn-swap").addEventListener("click", () => {
  openConfirm(
    "Swap Blue / Green Slot?",
    "The Watchdog will stop the active slot, flip the current symlink to the staging slot, and monitor the boot grace window.",
    "/api/actions/swap",
    false,
    { action: "Swap" },
  );
});

document.getElementById("btn-restart").addEventListener("click", () => {
  openConfirm(
    "Restart Active Slot?",
    "The Watchdog will gracefully stop and respawn the currently active slot.",
    "/api/actions/restart",
    false,
    { action: "Restart" },
  );
});

document.getElementById("btn-rollback").addEventListener("click", () => {
  openConfirm(
    "Rollback Slot?",
    "The Watchdog will immediately flip back to the last known good slot and restart.",
    "/api/actions/rollback",
    true,
    { action: "Rollback" },
  );
});

async function loadUsage() {
  renderAsyncState(els.usage, "loading", "Loading usage...");
  try {
    const res = await apiFetch("/api/usage");
    if (!res.ok) {
      await renderResponseFailure(els.usage, res, "Unable to load token usage.");
      return;
    }
    const data = await res.json();
    const u = data.usage;
    if (!u || !u.totals) {
      renderAsyncState(els.usage, "empty", "No usage recorded yet.");
      return;
    }
    const t = u.totals;
    renderAsyncState(els.usage, "ready", "");
    setKv(els.usage, [
      ["Total tokens", Number(t.totalTokens || 0).toLocaleString()],
      [
        "Input / Output",
        Number(t.input || 0).toLocaleString() + " / " + Number(t.output || 0).toLocaleString(),
      ],
      ["Cache read", Number(t.cacheRead || 0).toLocaleString()],
      ["Est. cost", "$" + Number(t.costUsd || 0).toFixed(4)],
      ["Active tasks", String(u.activeTasks ?? 0)],
      ...(typeof u.decisionModel === "string" ? [["Decision model", u.decisionModel]] : []),
    ]);
  } catch {
    renderAsyncState(els.usage, "error", "Unable to load token usage.");
  }
}

// A download must not carry the dashboard token in the URL (#107): it would end up in
// history, logs and the Referer header. Fetch with the bearer header the API already uses,
// then hand the browser an object URL.
async function downloadBackup(name) {
  try {
    const res = await apiFetch("/api/backups/" + encodeURIComponent(name));
    if (!res.ok) {
      await renderResponseFailure(els.backups, res, "Unable to download " + name + ".");
      return;
    }
    const href = URL.createObjectURL(await res.blob());
    const link = document.createElement("a");
    link.href = href;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10000);
  } catch {
    renderAsyncState(els.backups, "error", "Unable to download " + name + ".");
  }
}

async function loadBackups() {
  renderAsyncState(els.backups, "loading", "Loading backups...");
  try {
    const res = await apiFetch("/api/backups");
    if (!res.ok) {
      await renderResponseFailure(els.backups, res, "Unable to load backups.");
      return;
    }
    const data = await res.json();
    const items = data.backups || [];
    if (items.length === 0) {
      renderAsyncState(els.backups, "empty", "No snapshots yet.");
      return;
    }
    renderAsyncState(els.backups, "ready", "");
    for (const backup of items.slice(0, 6)) {
      const row = document.createElement("div");
      row.style.cssText = "display:flex;justify-content:space-between;gap:0.5rem;padding:0.2rem 0";
      const link = document.createElement("button");
      link.type = "button";
      link.style.cssText =
        "background:none;border:0;padding:0;font:inherit;color:inherit;text-decoration:underline;cursor:pointer";
      link.textContent = backup.name;
      link.addEventListener("click", () => {
        void downloadBackup(backup.name);
      });
      const size = document.createElement("span");
      size.textContent = Math.round((backup.sizeBytes || 0) / 1024) + " KiB";
      row.append(link, size);
      els.backups.append(row);
    }
  } catch {
    renderAsyncState(els.backups, "error", "Unable to load backups.");
  }
}

async function loadAudit() {
  renderAsyncState(els.audit, "loading", "Loading audit history...");
  try {
    const res = await apiFetch("/api/audit?limit=15");
    if (!res.ok) {
      await renderResponseFailure(els.audit, res, "Unable to load audit history.");
      return;
    }
    const data = await res.json();
    const events = data.events || [];
    if (events.length === 0) {
      renderAsyncState(els.audit, "empty", "No audit events recorded yet.");
      return;
    }
    renderAsyncState(els.audit, "ready", "");
    for (const event of events) {
      const row = document.createElement("div");
      row.style.cssText = "padding:0.2rem 0;border-bottom:1px solid var(--border)";
      const type = document.createElement("strong");
      type.textContent = "[" + (event.type || "event") + "] ";
      row.append(type, document.createTextNode(event.summary || ""));
      els.audit.append(row);
    }
  } catch {
    renderAsyncState(els.audit, "error", "Unable to load audit history.");
  }
}

document.getElementById("btn-usage-refresh").addEventListener("click", () => void loadUsage());
document.getElementById("btn-audit-refresh").addEventListener("click", () => void loadAudit());
document.getElementById("btn-backup-now").addEventListener("click", async () => {
  renderAsyncState(els.backups, "loading", "Creating online SQLite snapshot...");
  renderAsyncState(els.actionStatus, "loading", "Creating SQLite backup...");
  try {
    const res = await apiFetch("/api/actions/backup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    await renderMutationResponse(els.actionStatus, "Backup", res.clone());
    if (!res.ok) {
      await renderResponseFailure(els.backups, res, "Backup failed.");
      return;
    }
    await Promise.all([loadBackups(), loadAudit()]);
  } catch {
    renderAsyncState(els.backups, "error", "Backup failed.");
    renderAsyncState(els.actionStatus, "error", "Backup failed: unable to reach the watchdog.");
  }
});

document.getElementById("auth-token-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = /** @type {HTMLInputElement} */ (document.getElementById("dashboard-token-input"));
  const val = input.value.trim();
  if (!val) return;
  dashboardToken = val;
  sessionStorage.setItem(TOKEN_STORAGE_KEY, val);
  input.value = "";
  bootstrapAuthFailed = false;
  if (authBanner) authBanner.hidden = true;
  if (els.authError) els.authError.textContent = "";
  bootstrapAttempts = 0;
  void sessionsView.refresh();
  void bootstrap();
});

if (els.retryButton) {
  els.retryButton.addEventListener("click", () => {
    cancelBootstrapRetry();
    bootstrapAttempts = 0;
    void bootstrap();
  });
}
