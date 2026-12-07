/**
 * The local API: HTTP + WebSocket on loopback (see `protocol.ts`).
 *
 * Security contract:
 * - Binds to 127.0.0.1 / ::1 only (the config schema allows nothing else).
 * - Every request, including WebSocket upgrades, is authenticated by the
 *   `Authenticator` before routing; failures get 401 with no detail.
 * - Sessions are bound to the principal that created them: every session
 *   route passes `Principal.id` to the `SessionManager`, which answers 404
 *   for another principal's session.
 * - No CORS: no `Access-Control-*` headers are ever sent, and requests
 *   carrying an `Origin` header are refused, so a web page in the operator's
 *   browser cannot drive the API even if it learned the token.
 * - Each request is logged with method, route, status, duration and session
 *   id. Bodies, message text, tool output and tokens are never logged.
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import { type WebSocket, WebSocketServer } from "ws";
import type { z } from "zod";
import type { ApiTlsOptions } from "../auth/mtls.js";
import type { Logger } from "../log.js";
import { SessionError, type SessionManager } from "../sessions/manager.js";
import type { Authenticator, Principal } from "./auth.js";
import { watchSession } from "./events.js";
import {
  AnswerBodySchema,
  type ApiErrorBody,
  CreateSessionBodySchema,
  SendMessageBodySchema,
} from "./protocol.js";

const MAX_BODY_BYTES = 2 * 1024 * 1024;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface ApiServerOptions {
  sessions: SessionManager;
  authenticator: Authenticator;
  logger: Logger;
  host: "127.0.0.1" | "::1";
  port: number;
  /** Serve HTTPS (required for mTLS). Default plain HTTP on loopback. */
  tls?: ApiTlsOptions;
}

export interface ApiServer {
  readonly url: string;
  close(): Promise<void>;
}

type Route =
  | { kind: "list" }
  | { kind: "create" }
  | { kind: "get"; id: string }
  | { kind: "message"; id: string }
  | { kind: "answer"; id: string }
  | { kind: "archive"; id: string }
  | { kind: "events"; id: string };

function route(method: string, pathname: string): Route | undefined {
  if (pathname === "/v1/sessions") {
    if (method === "GET") return { kind: "list" };
    if (method === "POST") return { kind: "create" };
    return undefined;
  }
  const match = /^\/v1\/sessions\/(\d{1,15})(?:\/(messages|answer|archive|events))?$/.exec(
    pathname,
  );
  if (!match) return undefined;
  const id = match[1] as string;
  const action = match[2];
  if (action === undefined) return method === "GET" ? { kind: "get", id } : undefined;
  if (action === "events") return method === "GET" ? { kind: "events", id } : undefined;
  if (method !== "POST") return undefined;
  return action === "messages"
    ? { kind: "message", id }
    : action === "answer"
      ? { kind: "answer", id }
      : { kind: "archive", id };
}

async function readJson<T>(request: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  const type = request.headers["content-type"] ?? "";
  if (!/^application\/json\b/i.test(type)) {
    throw new HttpError(415, "unsupported_media_type", "expected application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "too_large", "request body too large");
    chunks.push(chunk);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json", "request body is not valid JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => i.path.join(".") || "(body)").join(", ");
    throw new HttpError(400, "invalid_request", `invalid fields: ${fields}`);
  }
  return parsed.data;
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(payload);
}

function errorBody(code: string, message: string): ApiErrorBody {
  return { error: { code, message } };
}

function sessionErrorStatus(error: SessionError): number {
  switch (error.code) {
    case "not_found":
      return 404;
    case "unknown_profile":
      return 400;
    case "archived":
    case "no_question":
      return 409;
  }
}

export async function startApiServer(options: ApiServerOptions): Promise<ApiServer> {
  const { sessions, authenticator, logger } = options;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const sockets = new Set<WebSocket>();

  const handle = async (
    request: IncomingMessage,
    response: ServerResponse,
    r: Route,
    principal: Principal,
  ) => {
    const owner = principal.id;
    switch (r.kind) {
      case "list":
        return send(response, 200, { sessions: await sessions.list(owner) });
      case "create": {
        const body = await readJson(request, CreateSessionBodySchema);
        return send(response, 201, await sessions.create(owner, body.profile));
      }
      case "get":
        return send(response, 200, await sessions.get(owner, r.id));
      case "message": {
        const body = await readJson(request, SendMessageBodySchema);
        const submission = await sessions.send(owner, r.id, body.text, body.requestId);
        return send(response, 202, { submissionId: String(submission.id) });
      }
      case "answer": {
        const body = await readJson(request, AnswerBodySchema);
        await sessions.answer(owner, r.id, body.text);
        return send(response, 200, { ok: true });
      }
      case "archive":
        return send(response, 200, await sessions.archive(owner, r.id));
      case "events":
        throw new HttpError(426, "upgrade_required", "connect with a WebSocket");
    }
  };

  /** Shared gate for HTTP and upgrades: origin check, auth, routing. */
  const admit = async (request: IncomingMessage) => {
    if (request.headers.origin !== undefined) {
      throw new HttpError(403, "forbidden", "browser origins are not allowed");
    }
    const principal = await authenticator.authenticate(request);
    if (!principal) throw new HttpError(401, "unauthorized", "missing or invalid credentials");
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    const r = route(request.method ?? "GET", pathname);
    if (!r) throw new HttpError(404, "not_found", "no such route");
    return { principal, route: r, pathname };
  };

  const onRequest = (request: IncomingMessage, response: ServerResponse) => {
    const started = Date.now();
    const requestId = randomUUID();
    let sessionId: string | undefined;
    let routeKind: string | undefined;
    response.on("finish", () =>
      logger.info("api request", {
        requestId,
        method: request.method,
        route: routeKind,
        sessionId,
        status: response.statusCode,
        ms: Date.now() - started,
      }),
    );
    void (async () => {
      try {
        const admitted = await admit(request);
        routeKind = admitted.route.kind;
        sessionId = "id" in admitted.route ? admitted.route.id : undefined;
        await handle(request, response, admitted.route, admitted.principal);
        if (admitted.route.kind === "create" && response.statusCode === 201) sessionId = "(new)";
      } catch (error) {
        if (error instanceof HttpError) {
          send(response, error.status, errorBody(error.code, error.message));
        } else if (error instanceof SessionError) {
          send(response, sessionErrorStatus(error), errorBody(error.code, error.message));
        } else {
          logger.error("api request failed", {
            requestId,
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          send(response, 500, errorBody("internal", "internal error"));
        }
      }
    })();
  };
  const tls = options.tls;
  const server: Server = tls
    ? createHttpsServer(
        {
          key: tls.key,
          cert: tls.cert,
          minVersion: "TLSv1.3",
          requestCert: tls.requestClientCert,
          // With a client CA, the handshake itself refuses unverified chains.
          rejectUnauthorized: tls.requestClientCert && tls.clientCa !== undefined,
          ...(tls.clientCa ? { ca: tls.clientCa } : {}),
        },
        onRequest,
      )
    : createServer(onRequest);

  server.on("upgrade", (request, socket, head) => {
    void (async () => {
      let sessionId: string | undefined;
      try {
        const admitted = await admit(request);
        if (admitted.route.kind !== "events")
          throw new HttpError(404, "not_found", "no such route");
        sessionId = admitted.route.id;
        const conversation = await sessions.conversation(admitted.principal.id, sessionId);
        const id = sessionId;
        wss.handleUpgrade(request, socket, head, (ws) => {
          sockets.add(ws);
          logger.info("api subscribe", { sessionId: id });
          const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
          const subscription = watchSession(
            id,
            conversation,
            (event) => {
              if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
            },
            context,
          );
          subscription.catch((error: unknown) => {
            logger.warn("api subscribe failed", {
              sessionId: id,
              error: error instanceof Error ? error.message : String(error),
            });
            ws.close(1011, "subscription failed");
          });
          ws.on("close", () => {
            sockets.delete(ws);
            cancel();
            void subscription.then((s) => s.stop()).catch(() => {});
            logger.info("api unsubscribe", { sessionId: id });
          });
          ws.on("message", () => {
            // Client frames carry nothing; the socket is server-to-client only.
          });
        });
      } catch (error) {
        const status =
          error instanceof HttpError
            ? error.status
            : error instanceof SessionError
              ? sessionErrorStatus(error)
              : 500;
        logger.info("api subscribe refused", { sessionId, status });
        socket.end(
          `HTTP/1.1 ${status} ${status === 401 ? "Unauthorized" : "Refused"}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`,
        );
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
  const url = `${tls ? "https" : "http"}://${host}:${address.port}`;
  logger.info("api listening", { url });

  return {
    url,
    close: async () => {
      for (const ws of sockets) ws.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
