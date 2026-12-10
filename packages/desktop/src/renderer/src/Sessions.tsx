import { type FormEvent, useCallback, useEffect, useState } from "react";
import type { SessionSummary } from "../../shared/ipc.js";

export function sessionState(s: SessionSummary): "archived" | "needs input" | "busy" | "idle" {
  if (s.archived) return "archived";
  if (s.question !== undefined) return "needs input";
  if (s.busy) return "busy";
  return "idle";
}

export function SessionsScreen(props: {
  defaultProfile: string;
  recentProfiles: string[];
  onOpen(session: SessionSummary): void;
  onProfilesChanged(): void;
}) {
  const [sessions, setSessions] = useState<SessionSummary[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [profile, setProfile] = useState(props.defaultProfile);
  const [pickProfile, setPickProfile] = useState(false);
  const [creating, setCreating] = useState(false);
  const [showArchived, setShowArchived] = useState(false);

  const refresh = useCallback(async () => {
    const result = await window.sb.listSessions();
    if (result.ok) {
      setSessions([...result.value].sort((a, b) => b.createdAt - a.createdAt));
      setError(undefined);
    } else {
      setError(result.error);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 10_000);
    return () => clearInterval(timer);
  }, [refresh]);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    const name = profile.trim();
    if (!name) return;
    setCreating(true);
    const result = await window.sb.createSession(name);
    setCreating(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    props.onProfilesChanged();
    props.onOpen(result.value);
  };

  const archive = async (s: SessionSummary) => {
    if (
      !window.confirm(
        `Archive session ${s.id}? Its sandbox is destroyed; the conversation is kept.`,
      )
    )
      return;
    const result = await window.sb.archiveSession(s.id);
    if (!result.ok) setError(result.error);
    await refresh();
  };

  const shown = sessions?.filter((s) => showArchived || !s.archived);

  return (
    <section className="panel sessions">
      <div className="row space">
        <h1>Sessions</h1>
        <button type="button" onClick={() => void refresh()}>
          Refresh
        </button>
      </div>
      <form className="row new-session" onSubmit={create}>
        <button type="submit" className="primary" disabled={creating || profile.trim() === ""}>
          {creating ? "Creating…" : "New session"}
        </button>
        {pickProfile ? (
          <>
            <label htmlFor="profile">sandbox profile</label>
            <input
              id="profile"
              list="recent-profiles"
              placeholder={props.defaultProfile}
              value={profile}
              onChange={(e) => setProfile(e.target.value)}
            />
            <datalist id="recent-profiles">
              {[props.defaultProfile, ...props.recentProfiles]
                .filter((p, i, all) => all.indexOf(p) === i)
                .map((p) => (
                  <option key={p} value={p} />
                ))}
            </datalist>
          </>
        ) : (
          <span className="hint small">
            with sandbox profile <code>{profile}</code>{" "}
            <button type="button" className="link" onClick={() => setPickProfile(true)}>
              change
            </button>
          </span>
        )}
      </form>
      {error && <p className="error">{error}</p>}
      {!shown ? (
        <p className="status">Loading…</p>
      ) : shown.length === 0 ? (
        <p className="status">No sessions yet.</p>
      ) : (
        <table className="list">
          <thead>
            <tr>
              <th>Id</th>
              <th>Profile</th>
              <th>State</th>
              <th>Created</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {shown.map((s) => {
              const state = sessionState(s);
              return (
                <tr key={s.id} className={s.archived ? "archived" : ""}>
                  <td>
                    <button type="button" className="link" onClick={() => props.onOpen(s)}>
                      {s.id}
                    </button>
                  </td>
                  <td>{s.profile}</td>
                  <td>
                    <span className={`state ${state.replace(" ", "-")}`}>{state}</span>
                  </td>
                  <td>{new Date(s.createdAt).toLocaleString()}</td>
                  <td className="right">
                    {!s.archived && (
                      <button type="button" onClick={() => void archive(s)}>
                        Archive
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <label className="checkbox">
        <input
          type="checkbox"
          checked={showArchived}
          onChange={(e) => setShowArchived(e.target.checked)}
        />
        Show archived
      </label>
    </section>
  );
}
