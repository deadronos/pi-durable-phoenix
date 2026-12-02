const PREFERENCE_STORAGE_KEY = "phoenix_control_ui_preferences_v1";
const PREFERENCE_VERSION = 1;
const WORKSPACE_MODES = ["expanded", "compact", "focus"];
const THEMES = ["ember", "bone", "graphite"];
const COLLAPSIBLE_REGIONS = ["primary-rail", "context-rail", "runtime-inspector"];
const COLLAPSIBLE_PANELS = [
  "blue-slot",
  "green-slot",
  "runtime-pulse",
  "attention",
  "usage",
  "backups",
  "audit",
];
const ROUTES = ["overview", "chat", "sessions", "runtime", "settings"];

// #120: only preferences that the client actually reads are offered in Settings. A toggle
// that is never consulted is worse than no toggle at all.
function defaultChatDefaults() {
  return {
    showToolActivity: true,
    expandToolOutput: false,
    preserveDrafts: true,
    enterSends: true,
    defaultLanding: "overview",
    defaultChatScope: "shared-main",
  };
}

function defaultPreferences() {
  return {
    version: PREFERENCE_VERSION,
    theme: "ember",
    mode: "expanded",
    collapsedRegions: [],
    collapsedPanels: [],
    chatDefaults: defaultChatDefaults(),
  };
}

function normalizedStrings(value) {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value.filter((item) => typeof item === "string")));
}

const WORKSPACE_PRESETS = {
  expanded: [],
  compact: ["context-rail", "runtime-inspector"],
  focus: [...COLLAPSIBLE_REGIONS],
};

function regionsForWorkspaceMode(mode) {
  return [...(WORKSPACE_PRESETS[mode] || WORKSPACE_PRESETS.expanded)];
}

// #120: collapsedRegions is the source of truth and every region collapses on its own.
// The named workspace modes are shortcuts that write a preset; a manual toggle never snaps
// back to the nearest preset (which used to reopen primary-rail and re-collapse the
// inspector). A combination that matches no preset is simply reported as "custom".
function workspaceModeForRegions(regions) {
  const collapsed = new Set(regions);
  for (const mode of WORKSPACE_MODES) {
    const preset = WORKSPACE_PRESETS[mode];
    if (preset.length === collapsed.size && preset.every((region) => collapsed.has(region))) {
      return mode;
    }
  }
  return "custom";
}

function normalizeCollapsedRegions(regions) {
  const collapsed = new Set(normalizedStrings(regions));
  return COLLAPSIBLE_REGIONS.filter((region) => collapsed.has(region));
}

function renderAsyncState(target, state, safeMessage, options = {}) {
  if (!target) return;
  target.dataset.asyncState = state;
  target.setAttribute("aria-busy", String(state === "loading"));
  // #120: a single assertive announcement is enough. quiet keeps secondary panels from
  // shouting the same failure six times at a screen reader.
  const assertive = !options.quiet && (state === "error" || state === "unauthorized");
  target.setAttribute("role", assertive ? "alert" : "status");
  target.setAttribute("aria-live", assertive ? "assertive" : "polite");
  target.textContent = safeMessage;
}

function loadPreferences() {
  const defaults = defaultPreferences();
  try {
    const stored = localStorage.getItem(PREFERENCE_STORAGE_KEY);
    if (!stored) return defaults;
    const parsed = JSON.parse(stored);
    if (!parsed || typeof parsed !== "object" || parsed.version !== PREFERENCE_VERSION) {
      return defaults;
    }
    const storedChat =
      parsed.chatDefaults && typeof parsed.chatDefaults === "object" ? parsed.chatDefaults : {};
    const chatDefaults = {
      showToolActivity:
        typeof storedChat.showToolActivity === "boolean"
          ? storedChat.showToolActivity
          : defaults.chatDefaults.showToolActivity,
      expandToolOutput:
        typeof storedChat.expandToolOutput === "boolean"
          ? storedChat.expandToolOutput
          : defaults.chatDefaults.expandToolOutput,
      preserveDrafts:
        typeof storedChat.preserveDrafts === "boolean"
          ? storedChat.preserveDrafts
          : defaults.chatDefaults.preserveDrafts,
      enterSends:
        typeof storedChat.enterSends === "boolean"
          ? storedChat.enterSends
          : defaults.chatDefaults.enterSends,
      defaultLanding: ["overview", "chat", "sessions", "runtime"].includes(
        storedChat.defaultLanding,
      )
        ? storedChat.defaultLanding
        : defaults.chatDefaults.defaultLanding,
      defaultChatScope: ["shared-main", "independent"].includes(storedChat.defaultChatScope)
        ? storedChat.defaultChatScope
        : defaults.chatDefaults.defaultChatScope,
    };
    // Older builds persisted a mode alongside the regions. Regions win; mode is only
    // used to reconstruct them when the stored object has no collapsedRegions array.
    const storedMode = WORKSPACE_MODES.includes(parsed.mode) ? parsed.mode : defaults.mode;
    const requestedRegions = Array.isArray(parsed.collapsedRegions)
      ? normalizeCollapsedRegions(parsed.collapsedRegions)
      : regionsForWorkspaceMode(storedMode);
    return {
      version: PREFERENCE_VERSION,
      theme: THEMES.includes(parsed.theme) ? parsed.theme : defaults.theme,
      mode: workspaceModeForRegions(requestedRegions),
      collapsedRegions: requestedRegions,
      collapsedPanels: normalizedStrings(parsed.collapsedPanels).filter((panel) =>
        COLLAPSIBLE_PANELS.includes(panel),
      ),
      chatDefaults,
    };
  } catch {
    return defaults;
  }
}
