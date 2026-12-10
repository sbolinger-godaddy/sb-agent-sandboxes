/**
 * The renderer: Connect, Sessions and Session screens. It talks only to
 * `window.sb` (the preload bridge). Every string from the API, the model
 * or the sandbox is rendered as React text, which escapes it: no
 * `dangerouslySetInnerHTML`, no markdown, no links.
 */
import { useCallback, useEffect, useState } from "react";
import type { ConnectionStatus, SessionSummary, Settings } from "../../shared/ipc.js";
import { ConnectScreen } from "./Connect.js";
import { SessionScreen } from "./Session.js";
import { SessionsScreen } from "./Sessions.js";

export function App() {
  const [settings, setSettings] = useState<Settings | undefined>();
  const [status, setStatus] = useState<ConnectionStatus>({ state: "disconnected" });
  const [openId, setOpenId] = useState<string | undefined>();
  const [showConnect, setShowConnect] = useState(false);

  useEffect(() => {
    void window.sb.getSettings().then(setSettings);
    void window.sb.connectionStatus().then(setStatus);
    const offStatus = window.sb.onConnectionStatus(setStatus);
    const offFocus = window.sb.onFocusSession((id) => {
      setShowConnect(false);
      setOpenId(id);
    });
    return () => {
      offStatus();
      offFocus();
    };
  }, []);

  const saveSettings = useCallback(async (patch: Partial<Settings>) => {
    setSettings(await window.sb.saveSettings(patch));
  }, []);

  if (!settings) return <div className="loading">Loading…</div>;

  const connected = status.state === "connected" || status.state === "reconnecting";
  // Connect is shown on request, or when the app cannot get to Sessions by
  // itself (settings missing, or the connection failed). While connecting
  // from a prepared machine the user sees only the status pill.
  const screen =
    showConnect || (!connected && status.state !== "starting")
      ? "connect"
      : !connected
        ? "connecting"
        : openId
          ? "session"
          : "sessions";

  return (
    <div className="app">
      <header className="topbar">
        <span className="brand">sb agent sandboxes</span>
        <nav>
          <button
            type="button"
            className={screen === "connect" ? "tab active" : "tab"}
            onClick={() => setShowConnect(true)}
          >
            Connection
          </button>
          <button
            type="button"
            className={screen === "sessions" ? "tab active" : "tab"}
            disabled={!connected}
            onClick={() => {
              setShowConnect(false);
              setOpenId(undefined);
            }}
          >
            Sessions
          </button>
        </nav>
        <StatusPill status={status} />
      </header>
      <main className="content">
        {screen === "connect" && (
          <ConnectScreen
            settings={settings}
            status={status}
            onSave={saveSettings}
            onConnected={() => setShowConnect(false)}
          />
        )}
        {screen === "connecting" && <p className="status busy">Connecting to the sandbox host…</p>}
        {screen === "sessions" && (
          <SessionsScreen
            defaultProfile={settings.defaultProfile}
            recentProfiles={settings.recentProfiles}
            onOpen={(session: SessionSummary) => setOpenId(session.id)}
            onProfilesChanged={() => void window.sb.getSettings().then(setSettings)}
          />
        )}
        {screen === "session" && openId && (
          <SessionScreen key={openId} id={openId} onBack={() => setOpenId(undefined)} />
        )}
      </main>
    </div>
  );
}

function StatusPill({ status }: { status: ConnectionStatus }) {
  const [label, tone] = ((): [string, string] => {
    switch (status.state) {
      case "connected":
        return [`connected · local port ${status.localPort}`, "ok"];
      case "starting":
        return ["connecting…", "busy"];
      case "reconnecting":
        return ["reconnecting…", "busy"];
      case "sso-expired":
        return ["SSO login expired", "bad"];
      case "error":
        return ["error", "bad"];
      case "disconnected":
        return ["disconnected", "idle"];
    }
  })();
  return <span className={`pill ${tone}`}>{label}</span>;
}
