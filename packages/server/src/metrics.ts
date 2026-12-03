/**
 * What whoever runs the server watches (docs/20_hosting.md, "Metrics and request ids").
 *
 * - `GET /api/metrics` answers the Prometheus text format: process memory, event loop delay,
 *   open sockets, hosted sessions, events appended, model calls and tokens by provider, the
 *   store's waiting writes, whether the database is away, and request counts and durations by
 *   route class. No label carries a workspace, a person or a path: a route class is the word
 *   after `/api/`, from a fixed list.
 * - Every response carries `x-request-id`, and every line the server logs while it answers
 *   that request ends with `req=<id>`, so a line can be tied to the request that caused it.
 *
 * Who reads the metrics: on a one-organisation server its admins, or anyone holding the
 * operator's token; on a server of workspaces only the operator's token
 * (`HENOSIS_METRICS_TOKEN`), and without one the route does not exist. A number here is about
 * the whole server, so no workspace's admin is shown it on a server of several.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type IntervalHistogram, monitorEventLoopDelay } from "node:perf_hooks";
import type { Usage } from "@henosis/protocol";

export const METRICS_PATH = "/api/metrics";
export const REQUEST_ID_HEADER = "x-request-id";

/** The request a piece of work belongs to, wherever it has got to. */
const requests = new AsyncLocalStorage<{ id: string }>();

/** The id of the request being answered right now, or null outside any. */
export function currentRequestId(): string | null {
  return requests.getStore()?.id ?? null;
}

/** A log line with the request it is about, when it is about one. */
export function withRequestId(line: string): string {
  const id = currentRequestId();
  return id ? `${line} req=${id}` : line;
}

/** A caller's own request id is kept when it is plainly an id; anything else gets a new one. */
const GIVEN_ID = /^[A-Za-z0-9._-]{8,64}$/;

/** Route classes: the word after `/api/`. Anything else is `other`, so labels stay few. */
const CLASSES = new Set([
  "auth",
  "accounts",
  "health",
  "me",
  "rail",
  "glance",
  "projects",
  "sessions",
  "workspaces",
  "invites",
  "governance",
  "usage",
  "search",
  "memory",
  "chat",
  "desk",
  "agents",
  "teams",
  "network",
  "connectors",
  "providers",
  "skills",
  "benchmarks",
  "notifications",
  "push",
  "integrations",
  "orgs",
  "sso",
  "metrics",
  "export",
]);

/** Seconds: the upper bounds of the duration histogram's buckets. */
const BUCKETS = [0.005, 0.025, 0.1, 0.25, 1, 2.5, 10];

export function routeClass(pathname: string): string {
  const parts = pathname.split("/").filter(Boolean);
  if (parts[0] === "health") return "health";
  if (parts[0] !== "api") return "other";
  const word = parts[1] ?? "";
  return CLASSES.has(word) ? word : "other";
}

/** Whether a bearer token is the operator's metrics token (compared in constant time). */
export function isMetricsToken(given: string | null, expected: string | null | undefined): boolean {
  if (!given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** What the server itself knows at the moment of a scrape. */
export interface Gauges {
  openSockets: number;
  hostedSessions: number;
  openProjects: number;
  storeWaiting: number;
  databaseAway: boolean;
}

interface Timed {
  count: number;
  sum: number;
  buckets: number[];
}

const label = (v: string): string =>
  v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ");

export class Metrics {
  private readonly requestCounts = new Map<string, number>();
  private readonly durations = new Map<string, Timed>();
  private readonly events = new Map<string, number>();
  private readonly modelCalls = new Map<string, number>();
  private readonly modelTokens = new Map<string, number>();
  private readonly loop: IntervalHistogram;
  private readonly startedAt = Date.now();

  constructor() {
    this.loop = monitorEventLoopDelay({ resolution: 20 });
    this.loop.enable();
  }

  close(): void {
    this.loop.disable();
  }

  /**
   * Answer one request under an id: the id goes out on the response, the work runs with it in
   * reach of every log line, and when the response ends the request is counted and timed.
   */
  track(req: IncomingMessage, res: ServerResponse, pathname: string, work: () => void): void {
    const given = req.headers[REQUEST_ID_HEADER];
    const id =
      typeof given === "string" && GIVEN_ID.test(given) ? given : randomBytes(8).toString("hex");
    res.setHeader(REQUEST_ID_HEADER, id);
    const started = process.hrtime.bigint();
    const cls = routeClass(pathname);
    const method = req.method ?? "GET";
    let counted = false;
    const done = () => {
      if (counted) return;
      counted = true;
      const seconds = Number(process.hrtime.bigint() - started) / 1e9;
      const key = `${cls}|${method}|${res.statusCode}`;
      this.requestCounts.set(key, (this.requestCounts.get(key) ?? 0) + 1);
      let t = this.durations.get(cls);
      if (!t) {
        t = { count: 0, sum: 0, buckets: BUCKETS.map(() => 0) };
        this.durations.set(cls, t);
      }
      t.count += 1;
      t.sum += seconds;
      t.buckets = t.buckets.map((n, i) => (seconds <= (BUCKETS[i] as number) ? n + 1 : n));
    };
    res.once("finish", done);
    res.once("close", done);
    requests.run({ id }, work);
  }

  /** An event was appended to a log of this kind. */
  event(log: "session" | "ledger" | "chat" | "memory"): void {
    this.events.set(log, (this.events.get(log) ?? 0) + 1);
  }

  /** A model answered: one call, and its tokens, for a provider. */
  model(provider: string | null, usage: Partial<Usage> | undefined): void {
    const p = provider || "unknown";
    this.modelCalls.set(p, (this.modelCalls.get(p) ?? 0) + 1);
    const add = (direction: string, n: number | undefined) => {
      if (!n) return;
      const key = `${p}|${direction}`;
      this.modelTokens.set(key, (this.modelTokens.get(key) ?? 0) + n);
    };
    add("input", usage?.input);
    add("output", usage?.output);
    add("cache_read", usage?.cacheRead);
    add("cache_write", usage?.cacheWrite);
  }

  /** The Prometheus text exposition of everything counted, with the gauges of this moment. */
  render(g: Gauges): string {
    const out: string[] = [];
    const metric = (name: string, type: string, help: string, lines: string[]) => {
      out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...lines);
    };
    const mem = process.memoryUsage();
    metric("process_resident_memory_bytes", "gauge", "Resident memory of the server process.", [
      `process_resident_memory_bytes ${mem.rss}`,
    ]);
    metric("henosis_heap_used_bytes", "gauge", "Heap in use by the server process.", [
      `henosis_heap_used_bytes ${mem.heapUsed}`,
    ]);
    metric("henosis_uptime_seconds", "gauge", "Seconds since this process started serving.", [
      `henosis_uptime_seconds ${Math.round((Date.now() - this.startedAt) / 1000)}`,
    ]);
    const lag = (n: number) => (Number.isFinite(n) ? n / 1e9 : 0);
    metric(
      "henosis_event_loop_delay_seconds",
      "gauge",
      "Event loop delay since the last scrape: its mean and its worst.",
      [
        `henosis_event_loop_delay_seconds{stat="mean"} ${lag(this.loop.mean)}`,
        `henosis_event_loop_delay_seconds{stat="max"} ${lag(this.loop.max)}`,
      ],
    );
    this.loop.reset();
    metric("henosis_open_sockets", "gauge", "Websocket connections open now.", [
      `henosis_open_sockets ${g.openSockets}`,
    ]);
    metric("henosis_hosted_sessions", "gauge", "Sessions held in memory now.", [
      `henosis_hosted_sessions ${g.hostedSessions}`,
    ]);
    metric("henosis_open_projects", "gauge", "Projects whose ledger is open now.", [
      `henosis_open_projects ${g.openProjects}`,
    ]);
    metric(
      "henosis_store_queue_depth",
      "gauge",
      "Writes waiting to reach the durable store (0 for a folder store).",
      [`henosis_store_queue_depth ${g.storeWaiting}`],
    );
    metric("henosis_database_away", "gauge", "1 while the database is not answering.", [
      `henosis_database_away ${g.databaseAway ? 1 : 0}`,
    ]);
    metric(
      "henosis_events_appended_total",
      "counter",
      "Events appended since start, by log.",
      [...this.events].map(([log, n]) => `henosis_events_appended_total{log="${label(log)}"} ${n}`),
    );
    metric(
      "henosis_model_calls_total",
      "counter",
      "Model calls answered since start, by provider.",
      [...this.modelCalls].map(
        ([p, n]) => `henosis_model_calls_total{provider="${label(p)}"} ${n}`,
      ),
    );
    metric(
      "henosis_model_tokens_total",
      "counter",
      "Tokens since start, by provider and direction.",
      [...this.modelTokens].map(([key, n]) => {
        const [p, direction] = key.split("|");
        return `henosis_model_tokens_total{provider="${label(p ?? "")}",direction="${direction}"} ${n}`;
      }),
    );
    metric(
      "henosis_http_requests_total",
      "counter",
      "Requests answered since start, by route class, method and status.",
      [...this.requestCounts].map(([key, n]) => {
        const [cls, method, status] = key.split("|");
        return `henosis_http_requests_total{class="${cls}",method="${label(method ?? "")}",status="${status}"} ${n}`;
      }),
    );
    const timed: string[] = [];
    for (const [cls, t] of this.durations) {
      BUCKETS.forEach((le, i) => {
        timed.push(
          `henosis_http_request_duration_seconds_bucket{class="${cls}",le="${le}"} ${t.buckets[i]}`,
        );
      });
      timed.push(
        `henosis_http_request_duration_seconds_bucket{class="${cls}",le="+Inf"} ${t.count}`,
        `henosis_http_request_duration_seconds_sum{class="${cls}"} ${t.sum}`,
        `henosis_http_request_duration_seconds_count{class="${cls}"} ${t.count}`,
      );
    }
    metric(
      "henosis_http_request_duration_seconds",
      "histogram",
      "How long requests took, by route class.",
      timed,
    );
    return `${out.join("\n")}\n`;
  }
}
