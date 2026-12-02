/**
 * Listen first. A server on a database loads its store before it can answer anything, and
 * until now nothing listened meanwhile: a restart looked like a server that was gone, and
 * whatever stood in front of it (a load balancer, a browser, a health check) could not tell a
 * start from an outage. `listenFirst` opens the port at once and answers every request 503
 * with Retry-After and one JSON sentence until the server is attached and `ready()` is called;
 * `/api/health` says the same, so a health check waits instead of failing over.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

/** What a request is answered while the store loads. */
export const LOADING_MESSAGE = "The server is still loading. Try again in a moment.";

/** Seconds a client is asked to wait before it asks again. */
export const LOADING_RETRY_S = 2;

/** Answer one request "still loading". */
export function answerLoading(res: ServerResponse): void {
  res.writeHead(503, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "retry-after": String(LOADING_RETRY_S),
  });
  res.end(JSON.stringify({ ok: false, loading: true, error: LOADING_MESSAGE }));
}

/** Refuse a websocket upgrade "still loading": the client's reconnect finds the server later. */
export function refuseUpgradeLoading(socket: Duplex): void {
  socket.end(
    `HTTP/1.1 503 Service Unavailable\r\nRetry-After: ${LOADING_RETRY_S}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

export interface Standby {
  /** The listening server; hand it to `HenosisServer.attach`. */
  readonly http: Server;
  /** The port it listens on (the one asked for, or the one the system gave for 0). */
  readonly port: number;
  /** The server is attached: from now its own listeners answer and these do nothing. */
  ready(): void;
}

/** Open the port and answer "still loading" until `ready()`. */
export function listenFirst(port: number, hostname = "127.0.0.1"): Promise<Standby> {
  const http = createServer();
  let loading = true;
  http.on("request", (_req: IncomingMessage, res: ServerResponse) => {
    if (loading) answerLoading(res);
  });
  http.on("upgrade", (_req: IncomingMessage, socket: Duplex) => {
    if (loading) refuseUpgradeLoading(socket);
  });
  return new Promise((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, hostname, () => {
      http.removeListener("error", reject);
      const addr = http.address();
      resolve({
        http,
        port: typeof addr === "object" && addr ? addr.port : port,
        ready: () => {
          loading = false;
        },
      });
    });
  });
}
