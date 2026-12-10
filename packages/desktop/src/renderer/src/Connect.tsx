import { type FormEvent, useEffect, useState } from "react";
import type { ConnectionStatus, Settings } from "../../shared/ipc.js";

const AWS_DOCUMENT = "AWS-StartPortForwardingSession";

export function ConnectScreen(props: {
  settings: Settings;
  status: ConnectionStatus;
  onSave(patch: Partial<Settings>): Promise<void>;
  onConnected(): void;
}) {
  const { settings, status } = props;
  const [profiles, setProfiles] = useState<string[]>([]);
  const [form, setForm] = useState({
    awsProfile: settings.awsProfile,
    region: settings.region,
    instanceId: settings.instanceId,
    hostPort: String(settings.hostPort),
    ssmDocument: settings.ssmDocument,
    audience: settings.audience,
    defaultProfile: settings.defaultProfile,
  });
  const [formError, setFormError] = useState<string | undefined>();

  useEffect(() => {
    void window.sb.listAwsProfiles().then(setProfiles);
  }, []);

  const busy = status.state === "starting";
  const connected = status.state === "connected" || status.state === "reconnecting";

  const connect = async (event?: FormEvent) => {
    event?.preventDefault();
    setFormError(undefined);
    const hostPort = Number(form.hostPort);
    if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) {
      setFormError("Host port must be a number from 1 to 65535.");
      return;
    }
    await props.onSave({ ...form, hostPort });
    const saved = await window.sb.getSettings();
    const dropped = (
      ["awsProfile", "region", "instanceId", "ssmDocument", "defaultProfile"] as const
    ).filter((key) => form[key].trim() !== "" && saved[key] !== form[key].trim());
    if (dropped.length > 0) {
      setFormError(`Not a valid value: ${dropped.join(", ")}.`);
      return;
    }
    const result = await window.sb.connect();
    if (result.ok) props.onConnected();
  };

  const field = (key: keyof typeof form) => ({
    value: form[key],
    onChange: (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value }),
    disabled: busy || connected,
  });

  return (
    <section className="panel connect">
      <h1>Connect to a control plane</h1>
      <p className="hint">
        The app starts an SSM port-forward to the sandbox host and signs every API request with your
        AWS credentials (SigV4), like <code>sb --auth sigv4</code>. Put these values in a gitignored{" "}
        <code>sb.desktop.local.json</code> next to the package and the app connects on launch
        without this screen.
      </p>
      <form onSubmit={connect} className="grid">
        <label htmlFor="awsProfile">AWS profile</label>
        <div>
          <input
            id="awsProfile"
            list="aws-profiles"
            placeholder="my-operator-profile"
            {...field("awsProfile")}
          />
          <datalist id="aws-profiles">
            {profiles.map((p) => (
              <option key={p} value={p} />
            ))}
          </datalist>
          {profiles.length > 0 && (
            <select
              aria-label="Profiles in the AWS config"
              value=""
              disabled={busy || connected}
              onChange={(e) => e.target.value && setForm({ ...form, awsProfile: e.target.value })}
            >
              <option value="">Choose from ~/.aws/config…</option>
              {profiles.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          )}
        </div>

        <label htmlFor="region">Region</label>
        <input id="region" placeholder="us-east-1" {...field("region")} />

        <label htmlFor="instanceId">Instance id</label>
        <input id="instanceId" placeholder="i-0123456789abcdef0" {...field("instanceId")} />

        <label htmlFor="hostPort">Host port</label>
        <input id="hostPort" inputMode="numeric" {...field("hostPort")} />

        <label htmlFor="ssmDocument">SSM document</label>
        <div>
          <input id="ssmDocument" {...field("ssmDocument")} />
          <span className="hint small">
            {form.ssmDocument === AWS_DOCUMENT
              ? "AWS's document; forwards to the host port above."
              : "Your deployment's document (e.g. sb-api-port-forward); it pins the host port."}
          </span>
        </div>

        <label htmlFor="audience">SigV4 audience</label>
        <input id="audience" placeholder="(server default)" {...field("audience")} />

        <label htmlFor="defaultProfile">Default sandbox profile</label>
        <input id="defaultProfile" placeholder="base" {...field("defaultProfile")} />

        <div />
        <div className="actions">
          {!connected && (
            <button type="submit" className="primary" disabled={busy}>
              {busy ? "Connecting…" : "Connect"}
            </button>
          )}
          {(connected || busy) && (
            <button type="button" onClick={() => void window.sb.disconnect()}>
              Disconnect
            </button>
          )}
        </div>
      </form>
      {formError && <p className="error">{formError}</p>}
      <StatusLine status={status} onRetry={() => void connect()} />
    </section>
  );
}

function StatusLine({ status, onRetry }: { status: ConnectionStatus; onRetry(): void }) {
  switch (status.state) {
    case "disconnected":
      return <p className="status">Not connected.</p>;
    case "starting":
      return <p className="status busy">{status.detail}…</p>;
    case "connected":
      return (
        <p className="status ok">
          Connected through the port-forward on local port {status.localPort}.
        </p>
      );
    case "reconnecting":
      return <p className="status busy">{status.detail}</p>;
    case "sso-expired":
      return (
        <div className="status bad">
          <p>
            The AWS SSO session for <strong>{status.profile}</strong> has expired. Sign in again in
            a terminal, then retry:
          </p>
          <CopyableCommand command={status.command} />
          <button type="button" className="primary" onClick={onRetry}>
            Retry
          </button>
          {status.stderr && <Details title="AWS CLI output" text={status.stderr} />}
        </div>
      );
    case "error":
      return (
        <div className="status bad">
          <p>{status.message}</p>
          <button type="button" onClick={onRetry}>
            Retry
          </button>
          {status.stderr && <Details title="AWS CLI output" text={status.stderr} />}
        </div>
      );
  }
}

function CopyableCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="command">
      <code>{command}</code>
      <button
        type="button"
        onClick={() => {
          void window.sb.copyText(command).then(() => setCopied(true));
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

function Details({ title, text }: { title: string; text: string }) {
  return (
    <details className="stderr">
      <summary>{title}</summary>
      <pre>{text}</pre>
    </details>
  );
}
