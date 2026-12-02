let preferences = loadPreferences();
let mobileOpenRegion = null;
let mobileReturnFocus = null;
const primarySheetQuery = window.matchMedia("(max-width: 760px)");
const secondarySheetQuery = window.matchMedia("(max-width: 1100px)");

function savePreferences() {
  try {
    localStorage.setItem(PREFERENCE_STORAGE_KEY, JSON.stringify(preferences));
  } catch {
    // The active controls still work when browser storage is unavailable.
  }
}

function applyPreferences() {
  const shell = document.getElementById("control-ui-shell");
  if (!shell) return;
  document.documentElement.dataset.theme = preferences.theme;
  shell.dataset.theme = preferences.theme;
  shell.dataset.workspaceMode = preferences.mode;
  shell.dataset.collapsedRegions = preferences.collapsedRegions.join(" ");
  shell.dataset.mobileOpenRegion = mobileOpenRegion || "";

  for (const mode of WORKSPACE_MODES) {
    for (const control of document.querySelectorAll('button[data-workspace-mode="' + mode + '"]')) {
      control.setAttribute("aria-pressed", String(preferences.mode === mode));
    }
  }

  for (const theme of THEMES) {
    for (const control of document.querySelectorAll('button[data-theme="' + theme + '"]')) {
      control.setAttribute("aria-pressed", String(preferences.theme === theme));
    }
  }

  for (const region of COLLAPSIBLE_REGIONS) {
    const collapsedByPreference = preferences.collapsedRegions.includes(region);
    const usesMobileSheet = regionUsesMobileSheet(region);
    const mobileOpen = mobileOpenRegion === region;
    const collapsed = usesMobileSheet ? !mobileOpen : collapsedByPreference;
    const target = document.getElementById(region);
    const activeRegion = target?.contains(document.activeElement) ? region : "";
    if (target) {
      target.hidden = collapsed;
    }
    for (const control of /** @type {NodeListOf<HTMLElement>} */ (
      document.querySelectorAll('[data-collapse-region="' + region + '"]')
    )) {
      control.setAttribute("aria-expanded", String(!collapsed));
    }
    for (const control of /** @type {NodeListOf<HTMLElement>} */ (
      document.querySelectorAll('[data-restore-region="' + region + '"]')
    )) {
      control.hidden = !collapsed;
      control.setAttribute("aria-expanded", String(!collapsed));
    }
    if (collapsed && activeRegion) {
      focusRegion(region, true);
    }
  }

  const secondaryRails = /** @type {HTMLElement | null} */ (
    document.querySelector(".secondary-rails")
  );
  if (secondaryRails) {
    secondaryRails.hidden = secondarySheetQuery.matches
      ? !["context-rail", "runtime-inspector"].includes(mobileOpenRegion)
      : preferences.collapsedRegions.includes("context-rail") &&
        preferences.collapsedRegions.includes("runtime-inspector");
  }

  for (const panel of COLLAPSIBLE_PANELS) {
    const collapsed = preferences.collapsedPanels.includes(panel);
    for (const content of /** @type {NodeListOf<HTMLElement>} */ (
      document.querySelectorAll('[data-panel-content="' + panel + '"]')
    )) {
      content.hidden = collapsed;
    }
    for (const control of /** @type {NodeListOf<HTMLElement>} */ (
      document.querySelectorAll('[data-collapse-panel="' + panel + '"]')
    )) {
      control.setAttribute("aria-expanded", String(!collapsed));
      control.textContent = collapsed ? "Expand" : "Collapse";
      const existingLabel = control.getAttribute("aria-label") || "";
      const panelLabel = existingLabel.replace("Collapse ", "").replace("Expand ", "");
      control.setAttribute("aria-label", (collapsed ? "Expand " : "Collapse ") + panelLabel);
    }
  }

  syncModalShellState();

  applyChatDefaults();
}

function applyChatDefaults() {
  for (const control of /** @type {NodeListOf<HTMLInputElement>} */ (
    document.querySelectorAll("[data-chat-default]")
  )) {
    const key = /** @type {HTMLInputElement} */ (control).dataset.chatDefault;
    if (!(key in preferences.chatDefaults)) continue;
    const value = preferences.chatDefaults[key];
    if (control.type === "checkbox") {
      control.checked = Boolean(value);
    } else {
      control.value = String(value);
    }
  }
}

function setChatDefault(control) {
  const key = control.dataset.chatDefault;
  if (!key || !(key in preferences.chatDefaults)) return;
  preferences.chatDefaults[key] = control.type === "checkbox" ? control.checked : control.value;
  savePreferences();
}

function syncModalShellState() {
  const isModalOpen = mobileOpenRegion !== null;
  const primary = document.getElementById("primary-rail");
  const context = document.getElementById("context-rail");
  const inspector = document.getElementById("runtime-inspector");
  const workspace = document.querySelector(".control-ui-workspace");
  const secondary = document.querySelector(".secondary-rails");
  const setBackgroundState = (target, isBackground) => {
    if (!target) return;
    target.inert = isBackground;
    if (isBackground) target.setAttribute("aria-hidden", "true");
    else target.removeAttribute("aria-hidden");
  };
  const setDialogState = (target, isActiveSheet) => {
    if (!target) return;
    if (isActiveSheet) {
      target.setAttribute("role", "dialog");
      target.setAttribute("aria-modal", "true");
    } else {
      target.removeAttribute("role");
      target.removeAttribute("aria-modal");
    }
  };

  setBackgroundState(primary, isModalOpen && mobileOpenRegion !== "primary-rail");
  setBackgroundState(workspace, isModalOpen);
  setBackgroundState(secondary, isModalOpen && mobileOpenRegion === "primary-rail");
  setBackgroundState(context, isModalOpen && mobileOpenRegion !== "context-rail");
  setBackgroundState(inspector, isModalOpen && mobileOpenRegion !== "runtime-inspector");
  setDialogState(primary, mobileOpenRegion === "primary-rail");
  setDialogState(context, mobileOpenRegion === "context-rail");
  setDialogState(inspector, mobileOpenRegion === "runtime-inspector");

  const backdrop = /** @type {HTMLElement | null} */ (
    document.querySelector("[data-close-mobile-sheets]")
  );
  if (backdrop) backdrop.hidden = !isModalOpen;
  if (isModalOpen) {
    document.body.style.overflow = "hidden";
  } else {
    document.body.style.removeProperty("overflow");
  }
}

function setWorkspaceMode(mode) {
  if (!WORKSPACE_MODES.includes(mode)) return;
  preferences.mode = mode;
  preferences.collapsedRegions = regionsForWorkspaceMode(mode);
  closeMobileSheet(false);
  applyPreferences();
  savePreferences();
}

function togglePanel(panel) {
  if (!COLLAPSIBLE_PANELS.includes(panel)) return;
  const collapsed = new Set(preferences.collapsedPanels);
  if (collapsed.has(panel)) collapsed.delete(panel);
  else collapsed.add(panel);
  preferences.collapsedPanels = Array.from(collapsed);
  applyPreferences();
  savePreferences();
}

function regionUsesMobileSheet(region) {
  return region === "primary-rail" ? primarySheetQuery.matches : secondarySheetQuery.matches;
}

function toggleRegion(region) {
  if (!COLLAPSIBLE_REGIONS.includes(region)) return;
  if (regionUsesMobileSheet(region)) {
    if (mobileOpenRegion === region) closeMobileSheet();
    else openMobileSheet(region, document.activeElement);
    return;
  }
  const collapsed = new Set(preferences.collapsedRegions);
  if (collapsed.has(region)) collapsed.delete(region);
  else collapsed.add(region);
  preferences.collapsedRegions = normalizeCollapsedRegions(Array.from(collapsed));
  preferences.mode = workspaceModeForRegions(preferences.collapsedRegions);
  applyPreferences();
  savePreferences();
  focusRegion(region, preferences.collapsedRegions.includes(region));
}

function openMobileSheet(region, returnFocus) {
  if (!regionUsesMobileSheet(region)) return;
  mobileReturnFocus = returnFocus;
  mobileOpenRegion = region;
  applyPreferences();
  const target = document.getElementById(region);
  if (target) {
    target.tabIndex = -1;
    const focusTarget = /** @type {HTMLElement | null} */ (
      target.querySelector(
        'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )
    );
    (focusTarget || target).focus();
  }
}

function closeMobileSheet(restoreFocus = true) {
  if (!mobileOpenRegion) return;
  const focusTarget = mobileReturnFocus;
  mobileOpenRegion = null;
  mobileReturnFocus = null;
  applyPreferences();
  if (restoreFocus && focusTarget?.isConnected) focusTarget.focus();
}

function trapMobileSheetFocus(event) {
  if (!mobileOpenRegion || event.key !== "Tab") return;
  const target = document.getElementById(mobileOpenRegion);
  if (!target) return;
  const focusable = /** @type {HTMLElement[]} */ (
    Array.from(
      target.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    )
  ).filter((element) => !element.hidden);
  if (focusable.length === 0) {
    event.preventDefault();
    target.focus();
    return;
  }
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!target.contains(document.activeElement)) {
    event.preventDefault();
    first.focus();
  } else if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function handleMobileSheetBackdrop() {
  closeMobileSheet();
}

function handleMobileSheetKeydown(event) {
  if (event.key === "Escape" && mobileOpenRegion) {
    event.preventDefault();
    closeMobileSheet();
    return;
  }
  trapMobileSheetFocus(event);
}

function handleMobileSheetRoute(route) {
  closeMobileSheet();
  setRoute(route);
}

function focusRegion(region, collapsing) {
  const restoreControl = /** @type {HTMLElement | null} */ (
    document.querySelector('[data-restore-region="' + region + '"]:not([hidden])')
  );
  if (collapsing) {
    restoreControl?.focus();
    return;
  }
  const target = document.getElementById(region);
  if (target) {
    target.tabIndex = -1;
    target.focus();
  }
}

function setTheme(theme) {
  if (!THEMES.includes(theme)) return;
  preferences.theme = theme;
  applyPreferences();
  savePreferences();
}

let currentRoute = null;

function setRoute(route) {
  if (!ROUTES.includes(route)) route = "overview";
  const changed = route !== currentRoute;
  currentRoute = route;
  for (const view of /** @type {NodeListOf<HTMLElement>} */ (
    document.querySelectorAll("[data-route-view]")
  )) {
    view.hidden = view.dataset.routeView !== route;
  }
  for (const link of /** @type {NodeListOf<HTMLElement>} */ (
    document.querySelectorAll("[data-route]")
  )) {
    if (link.dataset.route === route) {
      link.setAttribute("aria-current", "page");
    } else {
      link.removeAttribute("aria-current");
    }
  }
  // #120: a route change is a context switch for keyboard and screen-reader users too, so
  // focus follows the new view instead of staying on the link that was just used.
  if (changed) {
    const activeView = /** @type {HTMLElement[]} */ (
      Array.from(document.querySelectorAll("[data-route-view]"))
    ).find((view) => view.dataset.routeView === route);
    const heading = activeView
      ? /** @type {HTMLElement | null} */ (activeView.querySelector("h1"))
      : null;
    if (heading) {
      heading.tabIndex = -1;
      heading.focus();
    }
  }
  void sessionsView.setActive(route === "sessions");
  void chatView.setActive(route === "chat");
}

for (const control of document.querySelectorAll("[data-collapse-region]")) {
  control.addEventListener("click", () =>
    toggleRegion(/** @type {HTMLElement} */ (control).dataset.collapseRegion),
  );
}
for (const control of document.querySelectorAll("[data-restore-region]")) {
  control.addEventListener("click", () =>
    toggleRegion(/** @type {HTMLElement} */ (control).dataset.restoreRegion),
  );
}
for (const control of document.querySelectorAll("[data-collapse-panel]")) {
  control.addEventListener("click", () =>
    togglePanel(/** @type {HTMLElement} */ (control).dataset.collapsePanel),
  );
}
for (const control of document.querySelectorAll("button[data-workspace-mode]")) {
  control.addEventListener("click", () =>
    setWorkspaceMode(/** @type {HTMLElement} */ (control).dataset.workspaceMode),
  );
}
for (const control of document.querySelectorAll("button[data-theme]")) {
  control.addEventListener("click", () =>
    setTheme(/** @type {HTMLElement} */ (control).dataset.theme),
  );
}
for (const control of document.querySelectorAll("[data-chat-default]")) {
  control.addEventListener("change", () => setChatDefault(control));
}
for (const link of document.querySelectorAll("[data-route]")) {
  link.addEventListener("click", () => {
    handleMobileSheetRoute(/** @type {HTMLElement} */ (link).dataset.route);
  });
}
for (const control of document.querySelectorAll("[data-close-mobile-sheets]")) {
  control.addEventListener("click", handleMobileSheetBackdrop);
}
document.addEventListener("keydown", handleMobileSheetKeydown);
for (const query of [primarySheetQuery, secondarySheetQuery]) {
  query.addEventListener("change", () => {
    closeMobileSheet(false);
    applyPreferences();
  });
}
window.addEventListener("hashchange", () => {
  handleMobileSheetRoute(window.location.hash.replace(/^#route-/, ""));
});

applyPreferences();
savePreferences();
