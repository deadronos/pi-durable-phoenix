const sessionsView = createSessionsView({
  ui: createControlUiKit({ document }),
  apiFetch,
  withTokenQuery,
  renderAsyncState,
  setKv,
  // #126: a wedged session belongs in the operator's Attention list, not only in the store.
  onWedged: (count) => {
    wedgedSessions = count;
    applyAttention();
  },
  // #120: Sessions is read-only, but a main/chat session can be opened in Chat.
  onOpenInChat: (sessionKey) => {
    setRoute("chat");
    void chatView.select(sessionKey);
  },
});
const chatView = createChatView({
  ui: createControlUiKit({ document }),
  apiFetch,
  withTokenQuery,
  renderAsyncState,
  presets: () => preferences.chatDefaults,
});
setRoute(
  window.location.hash.replace(/^#route-/, "") ||
    preferences.chatDefaults.defaultLanding ||
    "overview",
);
void bootstrap();
