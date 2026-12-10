/**
 * Boots the main process entry with a stub `electron` module: it must
 * register every bridge channel, create a hardened window, refuse
 * window.open and navigation, and refuse IPC from other senders.
 * (A real Electron run is in docs/desktop.md: `pnpm dev`.)
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { Channels } from "../shared/ipc.js";
import { tempDir } from "./testing/helpers.js";

const userData = await tempDir.make("sb-desktop-boot-");
const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
const windows: FakeWindow[] = [];
const sessionHandlers: Record<string, (...args: never[]) => void> = {};

class FakeWebContents {
  listeners = new Map<string, (...args: unknown[]) => void>();
  openHandler: (() => { action: string }) | undefined;
  sent: unknown[] = [];
  on(event: string, fn: (...args: unknown[]) => void) {
    this.listeners.set(event, fn);
  }
  setWindowOpenHandler(fn: () => { action: string }) {
    this.openHandler = fn;
  }
  send(...args: unknown[]) {
    this.sent.push(args);
  }
}

class FakeWindow {
  webContents = new FakeWebContents();
  loaded: string[] = [];
  constructor(readonly options: { webPreferences: Record<string, unknown> }) {
    windows.push(this);
  }
  once() {}
  on() {}
  isDestroyed() {
    return false;
  }
  loadFile(path: string) {
    this.loaded.push(path);
    return Promise.resolve();
  }
  loadURL(url: string) {
    this.loaded.push(url);
    return Promise.resolve();
  }
}

vi.mock("electron", () => ({
  app: {
    whenReady: () => Promise.resolve(),
    getPath: () => userData,
    getAppPath: () => userData,
    setPath: () => {},
    setName: () => {},
    commandLine: { hasSwitch: () => true },
    requestSingleInstanceLock: () => true,
    on: () => {},
    quit: () => {},
    exit: () => {},
  },
  BrowserWindow: FakeWindow,
  Notification: { isSupported: () => false },
  clipboard: { writeText: () => {} },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) =>
      handlers.set(channel, fn),
  },
  session: {
    defaultSession: {
      setPermissionRequestHandler: (fn: never) => {
        sessionHandlers.permission = fn;
      },
      setPermissionCheckHandler: (fn: never) => {
        sessionHandlers.check = fn;
      },
      webRequest: {
        onHeadersReceived: (fn: never) => {
          sessionHandlers.headers = fn;
        },
        onBeforeRequest: (fn: never) => {
          sessionHandlers.request = fn;
        },
      },
    },
  },
}));

afterAll(() => tempDir.cleanup());

describe("main process boot", () => {
  it("registers the bridge and opens one hardened window", async () => {
    await import("./index.js");
    await vi.waitFor(() => expect(windows).toHaveLength(1));
    const win = windows[0] as FakeWindow;
    expect(win.options.webPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
    });
    expect(String(win.options.webPreferences.preload)).toMatch(/preload[/\\]index\.cjs$/);
    expect(win.loaded[0]).toMatch(/renderer[/\\]index\.html$/);
    expect(win.webContents.openHandler?.()).toEqual({ action: "deny" });

    const prevented = vi.fn();
    win.webContents.listeners.get("will-navigate")?.(
      { preventDefault: prevented },
      "https://example.com/",
    );
    expect(prevented).toHaveBeenCalled();

    for (const channel of Object.values(Channels)) {
      if (channel.endsWith("-event")) continue;
      expect(handlers.has(channel), channel).toBe(true);
    }
    // Only the app window may call the bridge.
    const getSettings = handlers.get(Channels.getSettings);
    expect(() => getSettings?.({ sender: {} })).toThrow(/refused/);
    expect(await getSettings?.({ sender: win.webContents })).toMatchObject({ hostPort: 7878 });

    // No permissions; remote requests cancelled; CSP header set.
    const permission = vi.fn();
    (sessionHandlers.permission as (...a: unknown[]) => void)({}, "media", permission);
    expect(permission).toHaveBeenCalledWith(false);
    const request = vi.fn();
    (sessionHandlers.request as (...a: unknown[]) => void)(
      { url: "https://example.com/x.js" },
      request,
    );
    expect(request).toHaveBeenCalledWith({ cancel: true });
    const headers = vi.fn();
    (sessionHandlers.headers as (...a: unknown[]) => void)({ responseHeaders: {} }, headers);
    expect(headers.mock.calls[0]?.[0].responseHeaders["Content-Security-Policy"][0]).toContain(
      "default-src 'none'",
    );
  });
});
