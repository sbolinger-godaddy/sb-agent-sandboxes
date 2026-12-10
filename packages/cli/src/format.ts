import { type SessionEvent, sanitize } from "@sb-agent-sandboxes/client";

export { sanitize };

/**
 * Terminal rendering of one event. Text from the agent and the sandbox is
 * untrusted: `sanitize` strips control characters other than newline and
 * tab so output cannot drive the operator's terminal (escape sequences,
 * title changes, cursor movement).
 */
const MAX_ARGS = 200;

export function formatEvent(event: SessionEvent): string | undefined {
  switch (event.type) {
    case "user.message":
      return undefined;
    case "assistant.delta":
      return sanitize(event.text);
    case "assistant.message":
      return "\n";
    case "tool.started": {
      const args = JSON.stringify(event.arguments);
      const shown = args.length > MAX_ARGS ? `${args.slice(0, MAX_ARGS)}…` : args;
      return `\n▶ ${sanitize(event.name)} ${sanitize(shown)}\n`;
    }
    case "tool.output":
      return sanitize(event.text);
    case "tool.finished":
      return event.isError ? `✗ ${sanitize(event.name)} failed\n` : `✓ ${sanitize(event.name)}\n`;
    case "question":
      return `\n? ${sanitize(event.question)}\n  (answer with: sb answer ${event.sessionId} "...")\n`;
    case "sandbox.recreated":
      return "\n[sandbox was recreated; earlier files are gone]\n";
    case "done":
      return "\n[done]\n";
    case "error":
      return `\n[run ended without an answer: ${event.reason}${event.message ? `: ${sanitize(event.message)}` : ""}]\n`;
  }
}
