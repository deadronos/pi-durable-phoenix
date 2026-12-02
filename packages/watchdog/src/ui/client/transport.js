const TOKEN_STORAGE_KEY = "phoenix_dashboard_token";
let dashboardToken = (() => {
  const params = new URLSearchParams(window.location.search);
  const fromUrl = params.get("token");
  if (fromUrl && fromUrl.trim()) {
    sessionStorage.setItem(TOKEN_STORAGE_KEY, fromUrl.trim());
    params.delete("token");
    const clean =
      window.location.pathname +
      (params.toString() ? "?" + params.toString() : "") +
      window.location.hash;
    window.history.replaceState({}, "", clean);
    return fromUrl.trim();
  }
  return sessionStorage.getItem(TOKEN_STORAGE_KEY) || "";
})();

const authBanner = document.getElementById("auth-banner");
let activeEventSource = null;
let bootstrapRetry = null;
let bootstrapAttempts = 0;
let bootstrapAuthFailed = false;

// #120: a failed first load used to leave a dead shell with no way back. Back off 1s, 2s, 4s
// … 30s and keep the manual Retry control in the toolbar available alongside it.
function nextBootstrapDelay(attempts) {
  return Math.min(30000, 1000 * 2 ** Math.max(0, attempts - 1));
}

function scheduleBootstrapRetry() {
  if (bootstrapRetry !== null) return;
  // A rejected token is not transient: retrying every 30 s forever keeps a dead shell alive
  // and hides the cause behind a spinner (#121 review). Network/5xx failures still retry.
  if (bootstrapAuthFailed) return;
  bootstrapAttempts += 1;
  const delay = nextBootstrapDelay(bootstrapAttempts);
  bootstrapRetry = setTimeout(() => {
    bootstrapRetry = null;
    void bootstrap();
  }, delay);
}

function cancelBootstrapRetry() {
  if (bootstrapRetry === null) return;
  clearTimeout(bootstrapRetry);
  bootstrapRetry = null;
}

function withTokenQuery(url) {
  if (!dashboardToken) return url;
  const sep = url.includes("?") ? "&" : "?";
  return url + sep + "token=" + encodeURIComponent(dashboardToken);
}

async function apiFetch(url, init = {}) {
  const headers = new Headers(init.headers || {});
  if (dashboardToken) {
    headers.set("authorization", "Bearer " + dashboardToken);
  }
  const res = await fetch(url, { ...init, headers });
  if (res.status === 401 && authBanner) {
    authBanner.hidden = false;
    // #120: without this the rejected token just re-opened the same empty banner.
    if (els.authError) {
      els.authError.textContent =
        "That token was rejected (401). Check PHOENIX_DASHBOARD_TOKEN and try again.";
    }
  }
  return res;
}
