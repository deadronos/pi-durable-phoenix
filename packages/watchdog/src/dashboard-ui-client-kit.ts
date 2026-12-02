import { readUiAsset } from "./dashboard-ui-assets.ts";

/** Test-facing export of the exact browser implementation in `ui/client/shared.js`. */
export const createControlUiKit = new Function(
  `${readUiAsset("client/shared.js")}; return createControlUiKit;`,
)() as (environment: {
  document: { getElementById: (id: string) => unknown; createElement: (tag: string) => unknown };
}) => {
  byId: (id: string) => unknown;
  element: (tag: string, text: string, className?: string) => unknown;
  label: (value: string) => string;
  sessionStateLabel: (state: string) => string;
  readJson: (
    apiFetch: (
      url: string,
      init: { signal?: AbortSignal },
    ) => Promise<{
      ok: boolean;
      status: number;
      json: () => Promise<unknown>;
    }>,
    baseUrl: string,
    path: string,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  openEventStream: (
    stream: unknown,
    isCurrent: (stream: unknown) => boolean,
    onError: (stream: unknown) => void,
    onEvent: (listen: (event: string, handler: (value: unknown) => void) => void) => void,
    options?: { ignoreHandlerErrors?: boolean },
  ) => unknown;
  renderChatTranscript: (
    transcript: unknown,
    entries: unknown[],
    expandToolOutput: boolean,
    dateFormat: Intl.DateTimeFormat,
  ) => void;
  renderSessionsTranscript: (
    transcript: unknown,
    page: unknown,
    date: (value: number) => string,
  ) => void;
  sameTranscriptPage: (previous: unknown, next: unknown) => boolean;
};
