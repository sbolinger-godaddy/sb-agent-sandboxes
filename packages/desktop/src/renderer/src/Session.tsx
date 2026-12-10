import type { TranscriptItem } from "@sb-agent-sandboxes/client/transcript";
import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";
import type { SessionView, SubscriptionStatus } from "../../shared/ipc.js";
import { sessionState } from "./Sessions.js";

export function SessionScreen({ id, onBack }: { id: string; onBack(): void }) {
  const [view, setView] = useState<SessionView | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [draft, setDraft] = useState("");
  const [answer, setAnswer] = useState("");
  const [sending, setSending] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  const follow = useRef(true);

  useEffect(() => {
    const off = window.sb.onSessionUpdate((v) => {
      if (v.session.id === id) setView(v);
    });
    void window.sb.openSession(id).then((result) => {
      if (result.ok) setView(result.value);
      else setError(result.error);
    });
    return off;
  }, [id]);

  // Keep the newest output in view unless the operator scrolled up.
  useEffect(() => {
    if (follow.current) bottom.current?.scrollIntoView({ block: "end" });
  });

  const onScroll = (event: React.UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  const send = async (event?: FormEvent) => {
    event?.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setSending(true);
    const result = await window.sb.sendMessage(id, text);
    setSending(false);
    if (result.ok) {
      setDraft("");
      setError(undefined);
      follow.current = true;
    } else setError(result.error);
  };

  const submitAnswer = async (event: FormEvent) => {
    event.preventDefault();
    const text = answer.trim();
    if (!text) return;
    setSending(true);
    const result = await window.sb.answer(id, text);
    setSending(false);
    if (result.ok) {
      setAnswer("");
      setError(undefined);
    } else setError(result.error);
  };

  const onComposerKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void send();
  };

  if (!view) {
    return (
      <section className="panel">
        <button type="button" onClick={onBack}>
          ← Sessions
        </button>
        {error ? <p className="error">{error}</p> : <p className="status">Opening…</p>}
      </section>
    );
  }

  const { session, transcript, subscription } = view;
  const question = transcript.question ?? session.question;
  const state = sessionState(session);

  return (
    <section className="session">
      <div className="session-header row space">
        <div className="row">
          <button type="button" onClick={onBack}>
            ← Sessions
          </button>
          <h1>
            Session {session.id} <span className="muted">· {session.profile}</span>
          </h1>
          <span className={`state ${state.replace(" ", "-")}`}>{state}</span>
        </div>
        <SubscriptionLine status={subscription} archived={session.archived} />
      </div>

      <div className="transcript" onScroll={onScroll}>
        {transcript.items.length === 0 && (
          <p className="status">
            No messages yet. The server streams events from now on; earlier history appears only if
            this app saw it before.
          </p>
        )}
        {transcript.items.map((item) => (
          <Item key={item.id} item={item} />
        ))}
        <div ref={bottom} />
      </div>

      {question !== undefined && !session.archived && (
        <form className="question-box" onSubmit={submitAnswer}>
          <p className="question-label">The agent is waiting for your answer</p>
          <pre className="question-text">{question}</pre>
          <div className="row">
            <input
              aria-label="Your answer"
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              placeholder="Your answer"
            />
            <button type="submit" className="primary" disabled={sending || answer.trim() === ""}>
              Answer
            </button>
          </div>
        </form>
      )}

      {error && <p className="error">{error}</p>}

      {!session.archived && (
        <form className="composer" onSubmit={send}>
          <textarea
            aria-label="Message"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onComposerKey}
            placeholder="Message the agent (⌘/Ctrl+Enter to send)"
            rows={3}
          />
          <button type="submit" className="primary" disabled={sending || draft.trim() === ""}>
            Send
          </button>
        </form>
      )}
    </section>
  );
}

function SubscriptionLine({ status, archived }: { status: SubscriptionStatus; archived: boolean }) {
  if (archived) return <span className="muted">archived: read-only</span>;
  switch (status.state) {
    case "open":
      return <span className="muted">live</span>;
    case "connecting":
      return <span className="muted">connecting to events…</span>;
    case "retrying":
      return (
        <span className="warn">
          events disconnected ({status.error}); retrying in {Math.ceil(status.inMs / 1000)} s
        </span>
      );
    case "stopped":
      return <span className="bad">events stopped: {status.error}</span>;
  }
}

function Item({ item }: { item: TranscriptItem }) {
  switch (item.kind) {
    case "user":
      return (
        <div className="msg user">
          <div className="who">You</div>
          <pre>{item.text}</pre>
        </div>
      );
    case "assistant":
      return (
        <div className={item.streaming ? "msg assistant streaming" : "msg assistant"}>
          <div className="who">Agent</div>
          <pre>{item.text}</pre>
        </div>
      );
    case "tool":
      return <Tool item={item} />;
    case "question":
      return (
        <div className="marker question">
          <span>? asked:</span> <pre>{item.question}</pre>
        </div>
      );
    case "sandbox.recreated":
      return <div className="marker">The sandbox was recreated; earlier files are gone.</div>;
    case "done":
      return <div className="marker done">done</div>;
    case "error":
      return (
        <div className="marker bad">
          Run ended without an answer: {item.reason}
          {item.message ? `: ${item.message}` : ""}
        </div>
      );
    case "gap":
      return (
        <div className="marker gap">Disconnected for a while: events in between are missing.</div>
      );
  }
}

const STATUS_ICON = { running: "…", ok: "✓", error: "✗", unknown: "?" } as const;

function Tool({ item }: { item: Extract<TranscriptItem, { kind: "tool" }> }) {
  const [open, setOpen] = useState(item.status === "running");
  useEffect(() => {
    if (item.status === "running") setOpen(true);
  }, [item.status]);
  const args = item.arguments.length > 160 ? `${item.arguments.slice(0, 160)}…` : item.arguments;
  return (
    <div className={`tool ${item.status}`}>
      <button
        type="button"
        className="tool-head"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        <span className="icon">{STATUS_ICON[item.status]}</span>
        <span className="name">{item.name}</span>
        <span className="args">{args}</span>
      </button>
      {open && (
        <div className="tool-body">
          {item.arguments.length > 160 && <pre className="tool-args">{item.arguments}</pre>}
          {item.truncated && <p className="muted small">(output truncated to the last 64 KiB)</p>}
          {item.output !== "" && <pre className="tool-output">{item.output}</pre>}
          {item.result !== undefined && item.result.trimEnd() !== item.output.trimEnd() && (
            <>
              <p className="muted small">Result</p>
              <pre className="tool-output">{item.result}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}
