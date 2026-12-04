import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildBrowserArgs,
  buildX11VncArgs,
  buildXvfbArgs,
  DEFAULT_DESKTOP_CONFIG,
  desktopDisplay,
  formatDesktopAction,
  isDesktopToolName,
  isSafeBrowserUrl,
  resolveDesktopConfig,
} from "@pi-phoenix/core";

describe("desktop config (#78)", () => {
  it("defaults to disabled, persistent, and authenticated", () => {
    const config = resolveDesktopConfig(undefined);
    assert.equal(config.enabled, false, "the desktop must be opt-in");
    assert.equal(config.persist, true, "logins survive by default (owner decision)");
    assert.equal(config.vnc.enabled, true);
    assert.equal(config.vnc.port, 5900);
    assert.equal(config.display, 99);
  });

  it("reads a partial config without requiring a merged default section", () => {
    // phoenix.config.json gets no per-section default merge (#57), so `{}` must be safe.
    const config = resolveDesktopConfig({ enabled: true });
    assert.equal(config.enabled, true);
    assert.equal(config.geometry, DEFAULT_DESKTOP_CONFIG.geometry);
    assert.equal(config.profileDir, DEFAULT_DESKTOP_CONFIG.profileDir);
    assert.equal(config.vnc.enabled, true);
    assert.equal(config.vnc.port, 5900);
    assert.equal(config.vnc.bind, "0.0.0.0");
    assert.equal(config.vnc.password, undefined, "unset means generate one and make it readable");
  });

  it("falls back on invalid values instead of throwing", () => {
    const config = resolveDesktopConfig({
      display: 500,
      geometry: "wide",
      profileDir: "relative/path",
      browser: "chromium; rm -rf /",
      screenshotMaxBytes: 1,
      inputSettleMs: -5,
      vnc: { port: 80, bind: "not an address" },
    });
    assert.equal(config.display, DEFAULT_DESKTOP_CONFIG.display);
    assert.equal(config.geometry, DEFAULT_DESKTOP_CONFIG.geometry);
    assert.equal(config.profileDir, DEFAULT_DESKTOP_CONFIG.profileDir);
    assert.equal(config.browser, DEFAULT_DESKTOP_CONFIG.browser);
    assert.equal(config.screenshotMaxBytes, DEFAULT_DESKTOP_CONFIG.screenshotMaxBytes);
    assert.equal(config.inputSettleMs, DEFAULT_DESKTOP_CONFIG.inputSettleMs);
    assert.equal(config.vnc.port, DEFAULT_DESKTOP_CONFIG.vnc.port);
    assert.equal(config.vnc.bind, DEFAULT_DESKTOP_CONFIG.vnc.bind);
  });

  it("can be made disposable explicitly", () => {
    assert.equal(resolveDesktopConfig({ persist: false }).persist, false);
  });
});

describe("desktop command shapes (#78)", () => {
  const config = resolveDesktopConfig({ enabled: true });

  it("keeps X off the network — VNC is the only remote path", () => {
    const args = buildXvfbArgs(config);
    assert.deepEqual(args, [":99", "-screen", "0", "1280x800x24", "-nolisten", "tcp", "-ac"]);
    assert.equal(desktopDisplay(config), ":99");
  });

  it("always authenticates VNC and binds where asked", () => {
    const args = buildX11VncArgs(config, "/run/vnc.pass");
    assert.ok(args.includes("-rfbauth"), "unauthenticated VNC is never acceptable");
    assert.equal(args[args.indexOf("-rfbauth") + 1], "/run/vnc.pass");
    assert.equal(args[args.indexOf("-listen") + 1], "0.0.0.0");
    assert.equal(args[args.indexOf("-rfbport") + 1], "5900");
  });

  it("gives the browser a persistent profile and a container-safe sandbox setting", () => {
    const args = buildBrowserArgs(config, "https://example.com");
    assert.ok(args.includes(`--user-data-dir=${config.profileDir}`));
    assert.ok(args.includes("--no-sandbox"), "user namespaces are unavailable in this container");
    assert.ok(args.includes("--disable-dev-shm-usage"), "/dev/shm is 64 MB by default");
    assert.ok(
      args.includes("--test-type"),
      "suppresses the --no-sandbox infobar in every screenshot",
    );
    assert.ok(args.includes("--window-size=1280,800"));
    assert.deepEqual(args.slice(-2), ["--", "https://example.com"]);
    assert.deepEqual(buildBrowserArgs(config).slice(-2), ["--", "about:blank"]);
  });

  it("inserts `--` before the browser URL and rejects flag-shaped URLs (#240)", () => {
    for (const safe of [
      "https://example.com",
      "http://localhost:8080/path?q=1-2",
      "about:blank",
      "file:///tmp/report.html",
      " https://example.com ",
    ]) {
      assert.equal(isSafeBrowserUrl(safe), true, `${safe} should be accepted`);
      const args = buildBrowserArgs(config, safe);
      assert.deepEqual(args.slice(-2), ["--", safe.trim()]);
    }

    for (const unsafe of [
      "--gpu-launcher=id",
      "--remote-debugging-port=9222",
      "-flag",
      "  --no-sandbox",
      "",
      "   ",
      "https://example.com\n--flag",
      "https://example.com\u0000",
    ]) {
      assert.equal(isSafeBrowserUrl(unsafe), false, `${JSON.stringify(unsafe)} must be rejected`);
      assert.throws(() => buildBrowserArgs(config, unsafe), /Unsafe browser URL/);
    }
  });
});

describe("desktop action log (#78)", () => {
  it("writes one JSON line and strips control characters", () => {
    const line = formatDesktopAction({
      ts: "2026-12-01T14:00:00.000Z",
      action: "type",
      text: "hello\u0000\u001b[31mworld",
      window: "Inbox — Chromium",
    });
    assert.equal(line.endsWith("\n"), true);
    assert.equal(line.trimEnd().includes("\n"), false, "one action per line");
    const parsed = JSON.parse(line) as { action: string; text: string; window: string };
    assert.equal(parsed.action, "type");
    // The whole ANSI sequence goes, not just the ESC byte.
    assert.equal(parsed.text, "helloworld");
    assert.equal(parsed.window, "Inbox — Chromium");
  });

  it("caps long text so the log cannot be used as a data sink", () => {
    const line = formatDesktopAction({
      ts: "2026-12-01T14:00:00.000Z",
      action: "type",
      text: "x".repeat(5_000),
    });
    const parsed = JSON.parse(line) as { text: string };
    assert.equal(parsed.text.length, 200);
  });

  it("names exactly the three desktop tools", () => {
    assert.equal(isDesktopToolName("desktop_screenshot"), true);
    assert.equal(isDesktopToolName("desktop_input"), true);
    assert.equal(isDesktopToolName("desktop_status"), true);
    assert.equal(isDesktopToolName("desktop_everything"), false);
  });
});
