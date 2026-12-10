/**
 * The preload bridge: the renderer's only way to reach the main process.
 * It exposes `window.sb` (the typed `SbBridge`), whose functions forward to
 * fixed IPC channels. No Electron or Node object crosses into the page.
 * Runs sandboxed, so it may import only `electron` (bundled to CommonJS).
 */
import { contextBridge, type IpcRendererEvent, ipcRenderer } from "electron";
import { Channels, type SbBridge } from "../shared/ipc.js";

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const wrapped = (_event: IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

const bridge: SbBridge = {
  getSettings: () => ipcRenderer.invoke(Channels.getSettings),
  saveSettings: (settings) => ipcRenderer.invoke(Channels.saveSettings, settings),
  listAwsProfiles: () => ipcRenderer.invoke(Channels.listAwsProfiles),
  connect: () => ipcRenderer.invoke(Channels.connect),
  disconnect: () => ipcRenderer.invoke(Channels.disconnect),
  connectionStatus: () => ipcRenderer.invoke(Channels.connectionStatus),
  onConnectionStatus: (listener) => subscribe(Channels.connectionStatusEvent, listener),
  listSessions: () => ipcRenderer.invoke(Channels.listSessions),
  createSession: (profile) => ipcRenderer.invoke(Channels.createSession, profile),
  archiveSession: (id) => ipcRenderer.invoke(Channels.archiveSession, id),
  openSession: (id) => ipcRenderer.invoke(Channels.openSession, id),
  closeSession: (id) => ipcRenderer.invoke(Channels.closeSession, id),
  sendMessage: (id, text) => ipcRenderer.invoke(Channels.sendMessage, id, text),
  answer: (id, text) => ipcRenderer.invoke(Channels.answer, id, text),
  onSessionUpdate: (listener) => subscribe(Channels.sessionUpdateEvent, listener),
  onFocusSession: (listener) => subscribe(Channels.focusSessionEvent, listener),
  copyText: (text) => ipcRenderer.invoke(Channels.copyText, text),
};

contextBridge.exposeInMainWorld("sb", bridge);
