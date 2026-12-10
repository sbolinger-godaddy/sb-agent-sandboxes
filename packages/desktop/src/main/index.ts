/**
 * Electron main process: one window, the IPC handlers behind the preload
 * bridge, and native notifications. All state is in `Controller`.
 *
 * Window hardening: context isolation, no Node in the renderer, the OS
 * sandbox, web security on, a strict CSP (set in index.html and as a
 * response header), no new windows, no navigation away from the app, no
 * permission grants, and no remote content: the renderer loads only the
 * bundled files (or the local dev server in `pnpm dev`).
 */
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  BrowserWindow,
  clipboard,
  type IpcMainInvokeEvent,
  ipcMain,
  Notification,
  session,
} from "electron";
import { contentSecurityPolicy } from "../shared/csp.js";
import { Channels, type SessionView, type Settings } from "../shared/ipc.js";
import { listAwsProfiles } from "./aws-config.js";
import { Controller } from "./controller.js";
import { missingForConnect, SettingsStore } from "./settings.js";
import { TranscriptCache } from "./transcript-cache.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const devServerUrl = process.env.ELECTRON_RENDERER_URL;

const CONTENT_SECURITY_POLICY = contentSecurityPolicy(
  devServerUrl ? new URL(devServerUrl).origin : undefined,
);

// A stable, readable userData directory, rather than one named after the
// package; `--user-data-dir` (used by tests) still wins.
app.setName("sb agent sandboxes");
if (!app.commandLine.hasSwitch("user-data-dir")) {
  app.setPath("userData", join(app.getPath("appData"), "sb-agent-sandboxes-desktop"));
}

let window: BrowserWindow | undefined;
let controller: Controller | undefined;

/** Only our own window may call the bridge. */
function fromApp(event: IpcMainInvokeEvent): boolean {
  return window !== undefined && event.sender === window.webContents;
}

function handle<A extends unknown[], R>(channel: string, fn: (...args: A) => Promise<R> | R): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromApp(event)) throw new Error("refused: not the app window");
    return fn(...(args as A));
  });
}

const str = (value: unknown, max = 1_000_000): string => {
  if (typeof value !== "string" || value.length > max) throw new Error("invalid argument");
  return value;
};

function send(channel: string, payload: unknown): void {
  if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
}

function notifyQuestion(sessionId: string, question: string): void {
  if (!Notification.isSupported()) return;
  const notification = new Notification({
    title: `Session ${sessionId} needs your input`,
    // Plain text; truncated so a long question does not fill the screen.
    body: question.length > 200 ? `${question.slice(0, 200)}…` : question,
  });
  notification.on("click", () => {
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    send(Channels.focusSessionEvent, sessionId);
  });
  notification.show();
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 720,
    minHeight: 480,
    title: "sb agent sandboxes",
    show: false,
    webPreferences: {
      preload: join(here, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: true,
    },
  });
  win.once("ready-to-show", () => win.show());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, url) => {
    if (!isAppUrl(url)) event.preventDefault();
  });
  win.webContents.on("will-redirect", (event, url) => {
    if (!isAppUrl(url)) event.preventDefault();
  });
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
  if (devServerUrl) void win.loadURL(devServerUrl);
  else void win.loadFile(join(here, "../renderer/index.html"));
  return win;
}

function isAppUrl(url: string): boolean {
  if (devServerUrl) return url.startsWith(new URL(devServerUrl).origin);
  return url.startsWith("file://") && url.includes("/renderer/index.html");
}

async function start(): Promise<void> {
  await app.whenReady();
  const userData = app.getPath("userData");
  const settings = new SettingsStore(userData);
  // Connection defaults for this machine: `SB_DESKTOP_CONFIG`, or the
  // gitignored `sb.desktop.local.json` next to the package. Never committed.
  const seedPath = process.env.SB_DESKTOP_CONFIG || join(app.getAppPath(), "sb.desktop.local.json");
  await settings.load(seedPath);
  const cache = new TranscriptCache(join(userData, "transcripts"));

  // No permission (camera, notifications via the web API, ...) for web content.
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) =>
    callback(false),
  );
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [CONTENT_SECURITY_POLICY],
      },
    });
  });
  // Only the app's own files and the dev server; nothing remote.
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const url = details.url;
    const allowed =
      url.startsWith("file://") ||
      url.startsWith("devtools://") ||
      url.startsWith("data:") ||
      (devServerUrl !== undefined &&
        (url.startsWith(new URL(devServerUrl).origin) ||
          url.startsWith(new URL(devServerUrl).origin.replace(/^http/, "ws"))));
    callback({ cancel: !allowed });
  });

  controller = new Controller({
    settings,
    cache,
    // Overrides for unusual setups and tests: the AWS CLI's path, and the STS
    // endpoint (must equal the server's `api.auth.stsEndpoint`).
    ...(process.env.SB_DESKTOP_AWS_CLI ? { awsPath: process.env.SB_DESKTOP_AWS_CLI } : {}),
    ...(process.env.SB_DESKTOP_STS_ENDPOINT
      ? { stsEndpoint: process.env.SB_DESKTOP_STS_ENDPOINT }
      : {}),
    onConnectionStatus: (status) => send(Channels.connectionStatusEvent, status),
    onSessionUpdate: (view: SessionView) => send(Channels.sessionUpdateEvent, view),
    onQuestion: notifyQuestion,
  });
  const c = controller;

  handle(Channels.getSettings, () => settings.get());
  handle(Channels.saveSettings, (patch: Partial<Settings>) => {
    if (typeof patch !== "object" || patch === null) throw new Error("invalid argument");
    return settings.update(patch);
  });
  handle(Channels.listAwsProfiles, () => listAwsProfiles());
  handle(Channels.connect, () => c.connect());
  handle(Channels.disconnect, () => c.disconnect());
  handle(Channels.connectionStatus, () => c.connectionStatus());
  handle(Channels.listSessions, () => c.listSessions());
  handle(Channels.createSession, (profile: unknown) => c.createSession(str(profile, 64)));
  handle(Channels.archiveSession, (id: unknown) => c.archiveSession(str(id, 128)));
  handle(Channels.openSession, (id: unknown) => c.openSession(str(id, 128)));
  handle(Channels.closeSession, () => undefined);
  handle(Channels.sendMessage, (id: unknown, text: unknown) =>
    c.sendMessage(str(id, 128), str(text)),
  );
  handle(Channels.answer, (id: unknown, text: unknown) =>
    c.answer(str(id, 128), str(text, 100_000)),
  );
  handle(Channels.copyText, (text: unknown) => clipboard.writeText(str(text, 10_000)));

  window = createWindow();
  window.on("closed", () => {
    window = undefined;
  });
  // Everything known: connect now, so the window opens on Sessions.
  if (missingForConnect(settings.get()).length === 0) void c.connect();
  app.on("activate", () => {
    if (!window) window = createWindow();
  });
}

// No other origin, protocol or window: refuse anything a renderer might try.
app.on("web-contents-created", (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
let quitting = false;
app.on("before-quit", (event) => {
  if (quitting || !controller) return;
  quitting = true;
  event.preventDefault();
  void controller.disconnect().finally(() => app.quit());
});
// Whatever happens, the SSM child does not outlive the app.
process.on("exit", () => controller?.killNow());

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (window) {
      if (window.isMinimized()) window.restore();
      window.focus();
    }
  });
  start().catch((error: unknown) => {
    console.error("sb desktop failed to start:", error);
    app.exit(1);
  });
}
