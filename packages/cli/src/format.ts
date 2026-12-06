import type { SessionEvent } from "@sb-agent-sandboxes/control-plane";

/**
 * Terminal rendering of one event. Text from the agent and the sandbox is
 * untrusted: control characters other than newline and tab are stripped so
 * output cannot drive the operator's terminal (escape sequences, title
 * changes, cursor movement).
 */
export function sanitize(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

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
