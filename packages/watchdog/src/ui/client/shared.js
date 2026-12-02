function createControlUiKit({ document }) {
  const byId = (id) => document.getElementById(id);
  const element = (tag, text, className = "") => {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = className;
    return node;
  };
  const label = (value) => value[0].toUpperCase() + value.slice(1).replaceAll("-", " ");
  const sessionStateLabel = (state) =>
    ["idle", "running", "waiting", "done", "failed", "interrupted", "archived"].includes(state)
      ? label(state)
      : "Unknown";
  async function readJson(apiFetch, baseUrl, path, signal) {
    const response = await apiFetch(baseUrl + path, { signal });
    if (!response.ok) throw response.status;
    return response.json();
  }
  function openEventStream(stream, isCurrent, onError, onEvent) {
    stream.onerror = () => {
      if (isCurrent(stream)) onError(stream);
    };
    const listen = (event, handle) => {
      stream.addEventListener(event, (message) => {
        if (!isCurrent(stream)) return;
        let value;
        try {
          value = JSON.parse(message.data);
        } catch {
          /* ignore malformed frames */
          return;
        }
        handle(value);
      });
    };
    onEvent(listen);
    return stream;
  }
  return { byId, element, label, sessionStateLabel, readJson, openEventStream };
}
