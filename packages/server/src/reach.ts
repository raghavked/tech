/**
 * Reaching a person when the app is closed (docs/30_notifications.md).
 *
 * The inbox (notify.ts) is where every notice is kept; this is what leaves the server for the
 * few that wait on a person (reachRules.ts `waitsOn`): a web push to each device the person
 * subscribed, and a mail when the server has a mailer and no device was reached.
 *
 * - Devices are per person, in a document of the person's own (`devices-<hash>`), beside
 *   their quiet hours and whether they want mail. A push endpoint is checked against the push
 *   services browsers use when it is saved and again when it is dialled (webpush.ts).
 * - Nothing is sent from the event path. A notice becomes jobs in a queue that is a store
 *   document (`push-queue`), so what waited to be sent before a restart is sent after it. A
 *   send that fails is tried again later (30 seconds, doubling, an hour at most) and given up
 *   a day after the thing was told; a subscription the push service says is gone is removed.
 * - One notice per thing. A repeat replaces the queued one, the push carries the notice's
 *   tag so the browser replaces the shown one, and when the thing is answered, read or taken
 *   away, what is queued is dropped and what is shown is withdrawn.
 * - Quiet hours hold everything until their end, then one summary goes out.
 * - Mail goes to a proven address only, at most once per thing and once per fifteen minutes
 *   per person, and only when no device was reached within ten minutes (noticeMail.ts).
 */
import { createHash, randomBytes } from "node:crypto";
import type { Principal } from "./auth.js";
import { noSealCounts, type SealCounts, type Sealed, type Sealer } from "./keys.js";
import {
  type NoticeEmail,
  type NoticeMailer,
  readStopToken,
  renderNoticeMail,
  stopLink,
  stopToken,
} from "./noticeMail.js";
import type { Notification } from "./notify.js";
import {
  GIVE_UP_MS,
  MAIL_AFTER_MS,
  MAIL_EVERY_MS,
  NO_QUIET,
  type NoticeText,
  noticeText,
  outcomeOf,
  parseQuiet,
  type QuietHours,
  quietEnd,
  retryIn,
  SUMMARY_TAG,
  summaryOf,
  waitsOn,
} from "./reachRules.js";
import type { LiveStore } from "./store/index.js";
import {
  checkPushEndpoint,
  encryptPush,
  type PushKeys,
  type Vapid,
  validPushKeys,
  vapidAuthorization,
} from "./webpush.js";

export type Platform = "web" | "ios" | "android" | "desktop";

/** One device of one person. */
export interface Device {
  id: string;
  platform: Platform;
  /** A native device token; for a browser, its push endpoint. */
  token: string;
  endpoint?: string;
  /** The browser's push keys, opened. They are held here only; the store has them sealed. */
  keys?: PushKeys;
  /**
   * The keys as the store has them (`sealedKeys` in the document). Beside `keys` it is the
   * seal they were read under or last written with; without `keys`, neither of this server's
   * secrets opens it and it is written back as it was.
   */
  sealedKeys?: Sealed;
  /** What the device called itself: "Chrome on macOS". */
  label: string;
  addedAt: number;
  /** When a push service last accepted a notice for this device; null when none has yet. */
  lastReachedAt: number | null;
  /** The push service's status when it last refused a notice outright (a changed server key). */
  refused?: number;
  /** The kinds this device does not want, as its Settings page has them. */
  muted: string[];
  /** The device's pause, in ms since the epoch; null when not paused. Mentions come through. */
  pausedUntil: number | null;
  /** The tags of notices this device was sent and that were not withdrawn yet, with when. */
  shown: Record<string, number>;
}

interface Person {
  userId: string;
  devices: Device[];
  quiet: QuietHours;
  mailOff: boolean;
  /** The address a verified sign-in proved, where the server learns it that way. */
  address: string | null;
  mailedAt: number;
  /** One mail per thing: the tags already mailed, with when. */
  mailed: Record<string, number>;
}

/** One thing to send, or to try again. */
export interface ReachJob {
  id: string;
  type: "push" | "withdraw" | "mail";
  userId: string;
  deviceId?: string;
  tag: string;
  text?: NoticeText;
  createdAt: number;
  attempts: number;
  nextAt: number;
  /** It waited out quiet hours: at their end it goes with the others as one summary. */
  held?: boolean;
  /** A test notice a person asked for: it is not tied to anything in the inbox. */
  test?: boolean;
}

/** How many devices one person may subscribe; the oldest goes when one more arrives. */
export const MAX_DEVICES_PER_PERSON = 10;
/** The queue is bounded: past this the oldest jobs make room. */
export const MAX_QUEUE = 5000;
export const QUEUE_DOC = "push-queue";
export const DEVICES_DOC_PREFIX = "devices-";
const TEST_TAG = "henosis:test";
const PUSH_TTL_S = GIVE_UP_MS / 1000;
const SEND_TIMEOUT_MS = 15_000;
const REST_MS = 5000;
const KEEP_MAILED_MS = 30 * 24 * 60 * 60 * 1000;
const KEEP_SHOWN_MS = 2 * GIVE_UP_MS;

/** The derived key push keys are sealed with, and what binds a sealed value to its device. */
const SEAL_INFO = "push.devices.v1";
const sealAad = (userId: string, deviceId: string): string => `${userId}\n${deviceId}`;

function sealedOf(raw: unknown): Sealed | null {
  if (!isRecord(raw) || raw.v !== 1) return null;
  if (typeof raw.iv !== "string" || typeof raw.tag !== "string" || typeof raw.data !== "string")
    return null;
  return {
    v: 1,
    iv: raw.iv,
    tag: raw.tag,
    data: raw.data,
    ...(typeof raw.kid === "string" ? { kid: raw.kid } : {}),
  };
}

function plainKeysOf(raw: unknown): PushKeys | null {
  return isRecord(raw) && typeof raw.p256dh === "string" && typeof raw.auth === "string"
    ? { p256dh: raw.p256dh, auth: raw.auth }
    : null;
}

/** How a device's push keys stand in the store: sealed under which secret, or not sealed. */
type KeysUnder = "current" | "previous" | "plain" | "unreadable" | "none";

function readKeys(
  sealer: Sealer | null,
  userId: string,
  d: Record<string, unknown>,
): { keys?: PushKeys; sealedKeys?: Sealed; under: KeysUnder } {
  const sealed = sealedOf(d.sealedKeys);
  if (sealed) {
    const opened = sealer?.open(SEAL_INFO, sealAad(userId, String(d.id)), sealed) ?? null;
    let keys: PushKeys | null = null;
    try {
      keys = opened ? plainKeysOf(JSON.parse(opened.value)) : null;
    } catch {
      keys = null;
    }
    if (opened && keys) return { keys, sealedKeys: sealed, under: opened.under };
    return { sealedKeys: sealed, under: "unreadable" };
  }
  // A row stored before keys were sealed: read as it is, sealed when it is next written.
  const plain = plainKeysOf(d.keys);
  return plain ? { keys: plain, under: "plain" } : { under: "none" };
}

/**
 * What `henosis keys rotate --dry-run` counts of the devices, from the store alone: push keys
 * by the secret they open under. A row that is not sealed yet counts with the previous ones,
 * because the same run seals it.
 */
export function countDeviceSeals(store: LiveStore, sealer: Sealer): SealCounts {
  const out = noSealCounts();
  if (!sealer.configured) return out;
  for (const name of store.listDocs()) {
    if (!name.startsWith(DEVICES_DOC_PREFIX)) continue;
    const raw = store.readDoc(name);
    if (!isRecord(raw) || typeof raw.userId !== "string" || !Array.isArray(raw.devices)) continue;
    for (const d of raw.devices) {
      if (!isRecord(d) || typeof d.id !== "string") continue;
      const { under } = readKeys(sealer, raw.userId, d);
      if (under === "current") out.current += 1;
      else if (under === "previous" || under === "plain") out.previous += 1;
      else if (under === "unreadable") out.unreadable += 1;
    }
  }
  return out;
}

export function devicesDocOf(userId: string): string {
  return `${DEVICES_DOC_PREFIX}${createHash("sha256").update(userId).digest("hex").slice(0, 40)}`;
}

/** A refusal a route answers with: the status and the sentence. */
export class ReachError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "ReachError";
  }
}

export interface ReachOptions {
  store: LiveStore;
  /** The server's push key pair; without one, web push is off. */
  vapid?: Vapid | null | undefined;
  /** Push hosts whoever runs the server allows beside the browsers' own (`HENOSIS_PUSH_HOSTS`). */
  pushHosts?: readonly string[] | undefined;
  /** The mailer and the address mail comes from; without both, nothing is mailed. */
  mail?: { mailer: NoticeMailer; from: string } | null | undefined;
  /** Where the web app is served: the links in a mail point there. */
  appUrl?: string | null | undefined;
  /** What the stop link is signed with (the keys secret, or the push private key). */
  secret?: string | null | undefined;
  /**
   * The secret before the current one (`HENOSIS_KEYS_SECRET_PREVIOUS`): a stop link in a mail
   * that was sent before the secret changed is still honoured while this is given.
   */
  previousSecret?: string | null | undefined;
  /**
   * Seals a browser's push keys before they are stored (keys.ts). Without one, or with one
   * that has no secret, the keys are stored as the browser gave them.
   */
  sealer?: Sealer | null | undefined;
  /**
   * The proven address of a person where the server itself knows (built-in accounts). When
   * absent, the address is the one a verified sign-in last carried (`seen`).
   */
  emailOf?: ((userId: string) => string | null) | undefined;
  /** Whether the thing behind a tag still waits unread in the person's inbox. */
  waiting: (userId: string, tag: string) => boolean;
  /** Whether a notice is of a private session: its push and mail then say nothing of it. */
  isPrivate?: ((n: Notification) => boolean) | undefined;
  /** The needs-you figure for a person now, for the badge a withdrawal carries. */
  badge?: ((userId: string) => number) | undefined;
  fetch?: typeof fetch | undefined;
  now?: (() => number) | undefined;
  log?: ((line: string) => void) | undefined;
  /** False in tests: nothing is sent until `run()` is called. */
  timers?: boolean | undefined;
}

/** What Settings, Notifications shows a person. */
export interface ReachView {
  push: { on: boolean; publicKey: string | null };
  email: {
    /** The server can mail: it has a mailer, a sender, the app's address and a secret to sign with. */
    available: boolean;
    /** The person's proven address, or null when none is proven. */
    address: string | null;
    on: boolean;
  };
  quiet: QuietHours;
  devices: {
    id: string;
    platform: Platform;
    label: string;
    addedAt: number;
    lastReachedAt: number | null;
    /** The server can send to it: a browser with keys, on a server that has push on. */
    reachable: boolean;
    /** The push service refused the last notice outright. */
    refused: boolean;
    muted: string[];
    pausedUntil: number | null;
  }[];
}

export interface DeviceInput {
  platform: Platform;
  token?: string | undefined;
  endpoint?: string | undefined;
  keys?: PushKeys | undefined;
  label?: string | undefined;
  muted?: string[] | undefined;
  pausedUntil?: number | null | undefined;
}

const DEFAULT_LABEL: Record<Platform, string> = {
  web: "A browser",
  ios: "An iPhone or iPad",
  android: "An Android device",
  desktop: "A desktop",
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function cleanLabel(raw: unknown, platform: Platform): string {
  const s =
    typeof raw === "string"
      ? Array.from(raw)
          .filter((ch) => ch >= " " && ch !== "\u007f")
          .join("")
          .trim()
          .slice(0, 60)
      : "";
  return s || DEFAULT_LABEL[platform];
}

const cleanMuted = (raw: unknown): string[] =>
  Array.isArray(raw)
    ? [...new Set(raw.filter((k): k is string => typeof k === "string" && k.length <= 24))].slice(
        0,
        24,
      )
    : [];

const cleanPause = (raw: unknown): number | null =>
  typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : null;

/** Apple ends a subscription that is sent messages it does not show, so nothing is withdrawn there. */
const showsEveryPush = (d: Device): boolean => /(^|\.)push\.apple\.com$/.test(hostOf(d.endpoint));

function hostOf(endpoint: string | undefined): string {
  try {
    return endpoint ? new URL(endpoint).hostname.toLowerCase() : "";
  } catch {
    return "";
  }
}

export class Reach {
  private readonly store: LiveStore;
  private readonly people = new Map<string, Person>();
  private jobs: ReachJob[] = [];
  private readonly unsaved = new Set<string>();
  private queueUnsaved = false;
  private saveTimer: NodeJS.Timeout | null = null;
  private release: (() => void) | null = null;
  private runTimer: NodeJS.Timeout | null = null;
  private chain: Promise<void> = Promise.resolve();
  private counter = 0;
  private closed = false;
  /** After a run that could not do its work, nothing is tried before this time. */
  private restUntil = 0;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly fetch: typeof fetch;
  private readonly hosts: readonly string[];
  private readonly sealer: Sealer | null;
  /** How each device's keys stood when they were read or last written. */
  private readonly under = new WeakMap<Device, KeysUnder>();

  constructor(private readonly opts: ReachOptions) {
    this.sealer = opts.sealer?.configured ? opts.sealer : null;
    this.store = opts.store;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
    this.fetch = opts.fetch ?? fetch;
    this.hosts = opts.pushHosts ?? [];
    this.load();
    this.arm();
  }

  // ---- What is kept ---------------------------------------------------------------------

  private load(): void {
    try {
      for (const name of this.store.listDocs()) {
        if (!name.startsWith(DEVICES_DOC_PREFIX)) continue;
        const p = this.personOf(this.store.readDoc(name));
        if (p) this.people.set(p.userId, p);
      }
    } catch {
      /* start empty */
    }
    this.adoptOld();
    try {
      const kept = this.store.readDoc(QUEUE_DOC);
      if (isRecord(kept) && Array.isArray(kept.jobs))
        this.jobs = (kept.jobs as unknown[]).filter(
          (j): j is ReachJob =>
            isRecord(j) &&
            typeof j.id === "string" &&
            typeof j.userId === "string" &&
            typeof j.tag === "string" &&
            typeof j.createdAt === "number" &&
            typeof j.nextAt === "number" &&
            (j.type === "push" || j.type === "withdraw" || j.type === "mail"),
        );
    } catch {
      /* start empty */
    }
  }

  /** The devices document of a person as it reads from the store, or null when it is not one. */
  private personOf(raw: unknown): Person | null {
    if (!isRecord(raw) || typeof raw.userId !== "string") return null;
    const devices: Device[] = [];
    for (const d of Array.isArray(raw.devices) ? raw.devices : []) {
      if (!isRecord(d) || typeof d.id !== "string" || typeof d.token !== "string") continue;
      const platform = d.platform;
      if (
        platform !== "web" &&
        platform !== "ios" &&
        platform !== "android" &&
        platform !== "desktop"
      )
        continue;
      const { under, ...keys } = readKeys(this.sealer, raw.userId, d);
      const device: Device = {
        id: d.id,
        platform,
        token: d.token,
        ...(typeof d.endpoint === "string" ? { endpoint: d.endpoint } : {}),
        ...keys,
        label: cleanLabel(d.label, platform),
        addedAt: typeof d.addedAt === "number" ? d.addedAt : 0,
        lastReachedAt: typeof d.lastReachedAt === "number" ? d.lastReachedAt : null,
        ...(typeof d.refused === "number" ? { refused: d.refused } : {}),
        muted: cleanMuted(d.muted),
        pausedUntil: cleanPause(d.pausedUntil),
        shown: isRecord(d.shown) ? (d.shown as Record<string, number>) : {},
      };
      this.under.set(device, under);
      devices.push(device);
    }
    const quiet = parseQuiet(raw.quiet, NO_QUIET);
    return {
      userId: raw.userId,
      devices,
      quiet: typeof quiet === "string" ? NO_QUIET : quiet,
      mailOff: raw.mailOff === true,
      address: typeof raw.address === "string" ? raw.address : null,
      mailedAt: typeof raw.mailedAt === "number" ? raw.mailedAt : 0,
      mailed: isRecord(raw.mailed) ? (raw.mailed as Record<string, number>) : {},
    };
  }

  /**
   * Before devices had a document per person they were one list in the `push` document, with
   * a token and nothing to send with. The native tokens move to their person; a browser entry
   * had no keys and could never be sent to, so it is left behind.
   */
  private adoptOld(): void {
    let old: unknown;
    try {
      old = this.store.readDoc("push");
    } catch {
      return;
    }
    if (!isRecord(old) || !Array.isArray(old.subs) || old.subs.length === 0) return;
    for (const s of old.subs) {
      if (!isRecord(s) || typeof s.userId !== "string" || typeof s.token !== "string") continue;
      if (s.platform !== "ios" && s.platform !== "android" && s.platform !== "desktop") continue;
      const p = this.person(s.userId);
      if (p.devices.some((d) => d.platform === s.platform && d.token === s.token)) continue;
      p.devices.push(this.newDevice(s.platform, s.token, {}));
      this.unsaved.add(p.userId);
    }
    try {
      this.store.writeDoc("push", { subs: [] });
    } catch (err) {
      this.log(`reach: the old push list was not cleared: ${messageOf(err)}`);
    }
    this.flush();
  }

  /** Read again a person's document another process wrote (a store several instances share). */
  reload(names: string[]): void {
    for (const name of names) {
      if (!name.startsWith(DEVICES_DOC_PREFIX)) continue;
      try {
        const p = this.personOf(this.store.readDoc(name));
        if (p && !this.unsaved.has(p.userId)) this.people.set(p.userId, p);
      } catch {
        /* keep what is held */
      }
    }
  }

  private person(userId: string): Person {
    let p = this.people.get(userId);
    if (!p) {
      p = {
        userId,
        devices: [],
        quiet: { ...NO_QUIET },
        mailOff: false,
        address: null,
        mailedAt: 0,
        mailed: {},
      };
      this.people.set(userId, p);
    }
    return p;
  }

  private newDevice(platform: Platform, token: string, more: Partial<Device>): Device {
    return {
      id: randomBytes(8).toString("hex"),
      platform,
      token,
      label: DEFAULT_LABEL[platform],
      addedAt: this.now(),
      lastReachedAt: null,
      muted: [],
      pausedUntil: null,
      shown: {},
      ...more,
    };
  }

  /** A person's document changed: it is written a moment later, with the queue. */
  private changed(userId?: string): void {
    if (userId) this.unsaved.add(userId);
    else this.queueUnsaved = true;
    if (this.saveTimer) return;
    // A store that acknowledges nothing before it is stored waits for this write too.
    this.release = this.store.hold?.() ?? null;
    this.saveTimer = setTimeout(() => this.flush(), 20);
    this.saveTimer.unref();
  }

  /** Write every document that changed since the last write. */
  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const now = this.now();
    try {
      for (const userId of this.unsaved) {
        const p = this.people.get(userId);
        if (!p) continue;
        for (const [tag, at] of Object.entries(p.mailed))
          if (now - at > KEEP_MAILED_MS) delete p.mailed[tag];
        for (const d of p.devices)
          for (const [tag, at] of Object.entries(d.shown))
            if (now - at > KEEP_SHOWN_MS) delete d.shown[tag];
        try {
          this.store.writeDoc(devicesDocOf(userId), this.stored(p));
        } catch (err) {
          this.log(`reach: the devices of ${userId} were not kept: ${messageOf(err)}`);
        }
      }
      this.unsaved.clear();
      if (this.queueUnsaved) {
        this.queueUnsaved = false;
        try {
          this.store.writeDoc(QUEUE_DOC, { jobs: this.jobs });
        } catch (err) {
          this.log(`reach: the queue was not kept: ${messageOf(err)}`);
        }
      }
    } finally {
      const release = this.release;
      this.release = null;
      release?.();
    }
  }

  /**
   * A person's document as the store keeps it: each browser's push keys sealed under the
   * current secret. A seal that is already current is written again as it is; one the
   * previous secret made, and keys that were stored before sealing, are sealed afresh here,
   * so any write of the document brings it up to date. A seal neither secret opens is
   * written back untouched: with the right secret it opens again.
   */
  private stored(p: Person): Record<string, unknown> {
    const sealer = this.sealer;
    const devices = p.devices.map((d) => {
      const { keys, sealedKeys, ...rest } = d;
      if (!keys) return sealedKeys ? { ...rest, sealedKeys } : rest;
      if (!sealer) return { ...rest, keys };
      if (!sealedKeys || this.under.get(d) !== "current") {
        d.sealedKeys = sealer.seal(SEAL_INFO, sealAad(p.userId, d.id), JSON.stringify(keys));
        this.under.set(d, "current");
      }
      return { ...rest, sealedKeys: d.sealedKeys };
    });
    return { ...p, devices };
  }

  /**
   * `henosis keys rotate` (sealing.ts): push keys the previous secret sealed, and keys stored
   * before they were sealed at all, are sealed under the current secret and written. The
   * count is of devices; a dry run writes nothing.
   */
  rotate(dry: boolean): SealCounts & { rotated: number } {
    const out = { ...noSealCounts(), rotated: 0 };
    if (!this.sealer) return out;
    for (const p of this.people.values()) {
      let stale = false;
      for (const d of p.devices) {
        const under = this.under.get(d) ?? (d.keys ? "plain" : "none");
        if (under === "current") out.current += 1;
        else if (under === "unreadable") out.unreadable += 1;
        else if (under === "previous" || under === "plain") {
          out.previous += 1;
          stale = true;
        }
      }
      if (stale && !dry) this.unsaved.add(p.userId);
    }
    if (!dry && out.previous > 0) {
      this.flush();
      out.rotated = out.previous;
    }
    return out;
  }

  /** Stop the timers and write what is held; nothing is sent after. */
  close(): void {
    this.closed = true;
    if (this.runTimer) clearTimeout(this.runTimer);
    this.runTimer = null;
    this.flush();
  }

  // ---- What a person sets ---------------------------------------------------------------

  private get pushOn(): boolean {
    return Boolean(this.opts.vapid);
  }

  /** Mail can go out: a mailer, a sender, somewhere for the links to point and a secret to sign with. */
  get mailOn(): boolean {
    return Boolean(
      this.opts.mail?.mailer && this.opts.mail.from && this.appUrl && this.opts.secret,
    );
  }

  private get appUrl(): string | null {
    const raw = this.opts.appUrl?.trim();
    if (!raw) return null;
    try {
      const u = new URL(raw);
      return u.protocol === "https:" || u.protocol === "http:" ? raw : null;
    } catch {
      return null;
    }
  }

  private reachable(d: Device): boolean {
    return this.pushOn && d.platform === "web" && Boolean(d.endpoint && d.keys);
  }

  private addressOf(userId: string): string | null {
    if (this.opts.emailOf) return this.opts.emailOf(userId);
    return this.people.get(userId)?.address ?? null;
  }

  /** A verified sign-in: the address it proved is the one mail goes to. */
  seen(who: Principal): void {
    if (this.opts.emailOf || !who.verified) return;
    const known = this.people.get(who.userId);
    const email = who.email?.trim() || null;
    if ((known?.address ?? null) === email) return;
    this.person(who.userId).address = email;
    this.changed(who.userId);
  }

  devices(userId: string): Device[] {
    return this.people.get(userId)?.devices ?? [];
  }

  view(userId: string): ReachView {
    const p = this.people.get(userId);
    return {
      push: { on: this.pushOn, publicKey: this.opts.vapid?.publicKey ?? null },
      email: {
        available: this.mailOn,
        address: this.addressOf(userId),
        on: !p?.mailOff,
      },
      quiet: p?.quiet ?? { ...NO_QUIET },
      devices: (p?.devices ?? []).map((d) => ({
        id: d.id,
        platform: d.platform,
        label: d.label,
        addedAt: d.addedAt,
        lastReachedAt: d.lastReachedAt,
        reachable: this.reachable(d),
        refused: d.refused !== undefined,
        muted: d.muted,
        pausedUntil: d.pausedUntil,
      })),
    };
  }

  /**
   * Save one device of a person. A browser gives its push endpoint and keys; the endpoint
   * must be one of a push service browsers use, or the device is refused here and the server
   * never dials an address a person chose. The same device saved again keeps its id.
   */
  saveDevice(userId: string, input: DeviceInput): Device {
    const p = this.person(userId);
    let device: Device;
    if (input.platform === "web") {
      if (!this.pushOn)
        throw new ReachError(
          409,
          "This server has no push key, so it cannot send notices to a browser. Whoever runs it sets HENOSIS_VAPID_PUBLIC_KEY and HENOSIS_VAPID_PRIVATE_KEY.",
        );
      const endpoint = input.endpoint?.trim();
      if (!endpoint || !input.keys)
        throw new ReachError(400, "A browser subscribes with its push address and its keys.");
      const checked = checkPushEndpoint(endpoint, this.hosts);
      if (!checked.ok) throw new ReachError(400, checked.reason);
      if (!validPushKeys(input.keys))
        throw new ReachError(400, "Those are not a browser's push keys.");
      const keys = { p256dh: input.keys.p256dh, auth: input.keys.auth };
      // A browser is one person's at a time: signed in as someone else, it leaves the other's list.
      for (const other of this.people.values()) {
        if (other === p) continue;
        const theirs = other.devices.find((d) => d.platform === "web" && d.endpoint === endpoint);
        if (!theirs) continue;
        this.forget(other, theirs);
        this.unsaved.add(other.userId);
      }
      const earlier = p.devices.find((d) => d.platform === "web" && d.endpoint === endpoint);
      device = earlier ?? this.newDevice("web", endpoint, { endpoint });
      device.keys = keys;
      delete device.sealedKeys;
      this.under.set(device, "plain");
      delete device.refused;
      if (!earlier) p.devices.push(device);
    } else {
      const token = input.token?.trim();
      if (!token) throw new ReachError(400, "A device subscribes with its token.");
      const earlier = p.devices.find((d) => d.platform === input.platform && d.token === token);
      device = earlier ?? this.newDevice(input.platform, token, {});
      if (!earlier) p.devices.push(device);
    }
    if (input.label !== undefined) device.label = cleanLabel(input.label, device.platform);
    if (input.muted !== undefined) device.muted = cleanMuted(input.muted);
    if (input.pausedUntil !== undefined) device.pausedUntil = cleanPause(input.pausedUntil);
    // A person keeps a handful of devices: past that, the oldest makes room.
    while (p.devices.length > MAX_DEVICES_PER_PERSON) {
      const oldest = p.devices.reduce((a, b) => (b.addedAt < a.addedAt ? b : a));
      if (oldest === device) break;
      this.forget(p, oldest);
    }
    this.unsaved.add(userId);
    this.flush();
    return device;
  }

  private forget(p: Person, device: Device): void {
    p.devices = p.devices.filter((d) => d !== device);
    const before = this.jobs.length;
    this.jobs = this.jobs.filter((j) => !(j.userId === p.userId && j.deviceId === device.id));
    if (this.jobs.length !== before) this.queueUnsaved = true;
  }

  /** "Turn off on this device", or a device taken off the list from another one. */
  removeDevice(userId: string, deviceId: string): boolean {
    const p = this.people.get(userId);
    const device = p?.devices.find((d) => d.id === deviceId);
    if (!p || !device) return false;
    this.forget(p, device);
    this.unsaved.add(userId);
    this.flush();
    return true;
  }

  /** "Sign out everywhere": every device of the person leaves the list. */
  removeDevices(userId: string): number {
    const p = this.people.get(userId);
    if (!p || p.devices.length === 0) return 0;
    const n = p.devices.length;
    for (const d of [...p.devices]) this.forget(p, d);
    this.unsaved.add(userId);
    this.flush();
    return n;
  }

  /** What a device's own Settings page says it wants: the kinds it mutes, and its pause. */
  setDevicePrefs(
    userId: string,
    deviceId: string,
    prefs: { muted?: unknown; pausedUntil?: unknown },
  ): boolean {
    const device = this.people.get(userId)?.devices.find((d) => d.id === deviceId);
    if (!device) return false;
    if (prefs.muted !== undefined) device.muted = cleanMuted(prefs.muted);
    if (prefs.pausedUntil !== undefined) device.pausedUntil = cleanPause(prefs.pausedUntil);
    this.unsaved.add(userId);
    this.flush();
    return true;
  }

  /** Quiet hours and whether mail is wanted. */
  setPrefs(userId: string, prefs: { quiet?: unknown; email?: unknown }): void {
    const p = this.person(userId);
    if (prefs.quiet !== undefined) {
      const next = parseQuiet(prefs.quiet, p.quiet);
      if (typeof next === "string") throw new ReachError(400, next);
      p.quiet = next;
    }
    if (prefs.email !== undefined) {
      if (typeof prefs.email !== "boolean") throw new ReachError(400, "Email is either on or off.");
      this.setMail(p, prefs.email);
    }
    this.unsaved.add(userId);
    this.flush();
    this.arm();
  }

  private setMail(p: Person, on: boolean): void {
    p.mailOff = !on;
    if (on) return;
    const before = this.jobs.length;
    this.jobs = this.jobs.filter((j) => !(j.type === "mail" && j.userId === p.userId));
    if (this.jobs.length !== before) this.queueUnsaved = true;
  }

  /** The stop link of a person's mails, or null when this server cannot sign one. */
  stopUrl(userId: string): string | null {
    const app = this.appUrl;
    return app && this.opts.secret ? stopLink(app, stopToken(this.opts.secret, userId)) : null;
  }

  /**
   * The stop link was followed: the person named in the token gets no more mail, or gets it
   * again (`resume`). Null when this server did not sign the token.
   */
  stopMail(token: string, resume: boolean): "stopped" | "resumed" | null {
    // A mail sent before the secret changed carries a link the previous secret signed.
    const userId =
      (this.opts.secret ? readStopToken(this.opts.secret, token) : null) ??
      (this.opts.previousSecret ? readStopToken(this.opts.previousSecret, token) : null);
    if (!userId) return null;
    this.setMail(this.person(userId), resume);
    this.unsaved.add(userId);
    this.flush();
    return resume ? "resumed" : "stopped";
  }

  /** "Send a test notice": one push to one device, so a person sees it arrive. */
  test(userId: string, deviceId: string): void {
    const device = this.people.get(userId)?.devices.find((d) => d.id === deviceId);
    if (!device) throw new ReachError(404, "That device is not on your list.");
    if (!this.reachable(device))
      throw new ReachError(409, "This server cannot send to that device.");
    const now = this.now();
    this.put({
      type: "push",
      userId,
      deviceId,
      tag: TEST_TAG,
      text: {
        kind: "followup",
        tag: TEST_TAG,
        title: "Henosis can reach this device.",
        body: "A thing that waits on you will show like this.",
        route: "#/settings",
        link: "henosis://inbox",
        at: now,
      },
      nextAt: now,
      test: true,
    });
    this.arm();
  }

  // ---- What the inbox tells (notify.ts `NoticeWatcher`) ---------------------------------

  /** A notice was filed, or replaced an earlier one of the same thing. */
  filed(n: Notification): void {
    if (!waitsOn(n)) return;
    const now = this.now();
    const p = this.people.get(n.userId);
    let isPrivate = false;
    try {
      isPrivate = this.opts.isPrivate?.(n) ?? false;
    } catch {
      // What cannot be shown not to be private is told as private.
      isPrivate = true;
    }
    const text = noticeText(n, isPrivate);
    const quiet = p ? quietEnd(p.quiet, now) : null;
    let reachable = 0;
    let wanted = 0;
    for (const d of p?.devices ?? []) {
      if (!this.reachable(d)) continue;
      reachable += 1;
      if (d.muted.includes(n.kind)) continue;
      // A pause silences everything but a mention, as it does in the app.
      if (n.kind !== "mention" && d.pausedUntil !== null && d.pausedUntil > now) continue;
      wanted += 1;
      this.put({
        type: "push",
        userId: n.userId,
        deviceId: d.id,
        tag: n.tag,
        text,
        nextAt: quiet ?? now,
        ...(quiet !== null ? { held: true } : {}),
      });
    }
    // Mail: to a proven address, once per thing, and not for a kind every device mutes.
    if (
      this.mailOn &&
      !p?.mailOff &&
      !p?.mailed[n.tag] &&
      (reachable === 0 || wanted > 0) &&
      this.addressOf(n.userId)
    ) {
      // With a device to reach, the mail waits ten minutes for the push to arrive there.
      const due = reachable === 0 ? now : now + MAIL_AFTER_MS;
      this.put({
        type: "mail",
        userId: n.userId,
        tag: n.tag,
        text,
        nextAt: Math.max(due, quiet ?? 0),
        ...(quiet !== null ? { held: true } : {}),
      });
    }
    this.arm();
  }

  /**
   * The thing no longer waits on this person: it was decided somewhere, they read it, or
   * they left the place it came from. What is queued is dropped; what a device shows is
   * withdrawn.
   */
  gone(userId: string, n: Pick<Notification, "tag">): void {
    const before = this.jobs.length;
    this.jobs = this.jobs.filter(
      (j) => !(j.userId === userId && j.tag === n.tag && j.type !== "withdraw"),
    );
    if (this.jobs.length !== before) this.changed();
    const p = this.people.get(userId);
    if (!p) return;
    const now = this.now();
    for (const d of p.devices) {
      if (d.shown[n.tag] === undefined) continue;
      delete d.shown[n.tag];
      this.changed(userId);
      if (!this.reachable(d) || showsEveryPush(d)) continue;
      this.put({ type: "withdraw", userId, deviceId: d.id, tag: n.tag, nextAt: now });
    }
    this.arm();
  }

  /** Queue a job; one of the same kind for the same device and thing is replaced, keeping its age. */
  private put(job: Omit<ReachJob, "id" | "createdAt" | "attempts">): void {
    const i = this.jobs.findIndex(
      (j) =>
        j.type === job.type &&
        j.userId === job.userId &&
        j.deviceId === job.deviceId &&
        j.tag === job.tag,
    );
    this.counter += 1;
    const full: ReachJob = {
      ...job,
      id: `j${this.now().toString(36)}${this.counter.toString(36)}`,
      createdAt: this.now(),
      attempts: 0,
    };
    if (i >= 0) {
      const earlier = this.jobs[i] as ReachJob;
      // A mail already waiting keeps its time: a repeat does not put it off.
      this.jobs[i] =
        job.type === "mail" ? { ...earlier, ...(job.text ? { text: job.text } : {}) } : full;
    } else this.jobs.push(full);
    if (this.jobs.length > MAX_QUEUE) {
      this.log(
        `reach: the queue is full; ${this.jobs.length - MAX_QUEUE} of the oldest were let go`,
      );
      this.jobs.splice(0, this.jobs.length - MAX_QUEUE);
    }
    this.changed();
  }

  /** What waits to be sent, for the tests and the operator's log. */
  pending(): ReachJob[] {
    return this.jobs.map((j) => ({ ...j }));
  }

  // ---- Sending --------------------------------------------------------------------------

  /** Wake when the next job is due. */
  private arm(): void {
    if (this.opts.timers === false || this.closed) return;
    if (this.runTimer) clearTimeout(this.runTimer);
    this.runTimer = null;
    if (this.jobs.length === 0) return;
    let next = Number.POSITIVE_INFINITY;
    for (const j of this.jobs) if (j.nextAt < next) next = j.nextAt;
    const wait = Math.min(Math.max(0, next - this.now(), this.restUntil - this.now()), 2 ** 31 - 1);
    this.runTimer = setTimeout(() => {
      this.runTimer = null;
      void this.run();
    }, wait);
    this.runTimer.unref();
  }

  /** Send everything that is due. One run at a time; a failure of one job is that job's alone. */
  run(): Promise<void> {
    this.chain = this.chain
      .then(() => this.pump())
      .catch((err: unknown) => {
        // What is due stays due: it is looked at again in a while, not at once.
        this.restUntil = this.now() + REST_MS;
        this.log(`reach: a run failed: ${messageOf(err)}`);
      })
      .then(() => this.arm());
    return this.chain;
  }

  private drop(jobs: ReachJob[]): void {
    if (jobs.length === 0) return;
    const gone = new Set(jobs);
    this.jobs = this.jobs.filter((j) => !gone.has(j));
    this.changed();
  }

  private later(jobs: ReachJob[], now: number, retryAfterMs: number | null): void {
    for (const j of jobs) {
      j.attempts += 1;
      j.nextAt = now + Math.max(retryIn(j.attempts), retryAfterMs ?? 0);
    }
    this.changed();
  }

  private async pump(): Promise<void> {
    if (this.closed) return;
    // A database is served by one process at a time (store/lease.ts): one that does not
    // hold it sends nothing, so no notice is sent twice.
    if (this.store.holds && !(await this.store.holds())) {
      this.restUntil = this.now() + REST_MS;
      return;
    }
    const now = this.now();
    // A day after the thing was told, a send that still fails is given up.
    const stale = this.jobs.filter((j) => now - j.createdAt >= GIVE_UP_MS);
    if (stale.length > 0) {
      this.log(`reach: gave up on ${stale.length} that could not be sent in a day`);
      this.drop(stale);
    }
    const due = this.jobs.filter((j) => j.nextAt <= now);
    if (due.length === 0) return;
    const byDevice = new Map<string, ReachJob[]>();
    const mailByPerson = new Map<string, ReachJob[]>();
    for (const j of due) {
      const groups = j.type === "mail" ? mailByPerson : byDevice;
      const key = j.type === "mail" ? j.userId : `${j.userId}\n${j.deviceId ?? ""}`;
      const list = groups.get(key);
      if (list) list.push(j);
      else groups.set(key, [j]);
    }
    const work = [...byDevice.values()].map((jobs) => () => this.sendToDevice(jobs, now));
    // A handful of push services are called at a time, never all the devices at once.
    for (let i = 0; i < work.length; i += 8)
      await Promise.all(work.slice(i, i + 8).map((w) => w()));
    for (const jobs of mailByPerson.values()) await this.sendMail(jobs, now);
  }

  private async sendToDevice(jobs: ReachJob[], now: number): Promise<void> {
    const first = jobs[0] as ReachJob;
    const p = this.people.get(first.userId);
    const device = p?.devices.find((d) => d.id === first.deviceId);
    if (!p || !device || !this.reachable(device)) return this.drop(jobs);
    const notices: ReachJob[] = [];
    const withdrawals: ReachJob[] = [];
    const quiet = quietEnd(p.quiet, now);
    for (const j of jobs) {
      if (j.type === "withdraw") withdrawals.push(j);
      else if (!j.text || (!j.test && !this.opts.waiting(j.userId, j.tag))) this.drop([j]);
      else if (quiet !== null && !j.test) {
        // Still quiet (the hours changed, or a retry came due inside them): held to the end.
        j.nextAt = quiet;
        j.held = true;
        this.changed();
      } else notices.push(j);
    }
    // What quiet hours held goes out as one summary; one thing held goes out as itself.
    const held = notices.filter((j) => j.held);
    const batches: { jobs: ReachJob[]; text: NoticeText }[] = [];
    if (held.length > 1)
      batches.push({
        jobs: held,
        text: summaryOf(
          held.map((j) => j.text as NoticeText),
          now,
        ),
      });
    for (const j of held.length > 1 ? notices.filter((x) => !x.held) : notices)
      batches.push({ jobs: [j], text: j.text as NoticeText });
    for (const b of batches) {
      const done = await this.push(p, device, { v: 1, type: "notice", ...b.text }, b.text.tag);
      if (done.outcome === "gone") return this.lost(p, device);
      if (done.outcome === "sent") {
        device.lastReachedAt = now;
        delete device.refused;
        if (!b.jobs.some((j) => j.test)) {
          const tag = b.text.tag;
          if (b.jobs.length > 1 || this.opts.waiting(p.userId, tag)) device.shown[tag] = now;
          // It was answered while the request was on its way: what was just shown is withdrawn.
          else if (!showsEveryPush(device))
            this.put({ type: "withdraw", userId: p.userId, deviceId: device.id, tag, nextAt: now });
        }
        this.changed(p.userId);
        // A device was reached: the mail that waited for that is not sent.
        const tags = new Set(b.jobs.map((j) => j.tag));
        this.drop([
          ...b.jobs,
          ...this.jobs.filter((j) => j.type === "mail" && j.userId === p.userId && tags.has(j.tag)),
        ]);
      } else if (done.outcome === "refused") {
        device.refused = done.status;
        this.changed(p.userId);
        this.log(
          `reach: a push service refused a notice with ${done.status}; it is not sent again`,
        );
        this.drop(b.jobs);
      } else this.later(b.jobs, now, done.retryAfterMs);
    }
    for (const j of withdrawals) {
      let needsYou: number | undefined;
      try {
        needsYou = this.opts.badge?.(p.userId);
      } catch {
        needsYou = undefined;
      }
      const done = await this.push(
        p,
        device,
        { v: 1, type: "withdraw", tag: j.tag, ...(needsYou !== undefined ? { needsYou } : {}) },
        j.tag,
      );
      if (done.outcome === "gone") return this.lost(p, device);
      if (done.outcome === "retry") this.later([j], now, done.retryAfterMs);
      else this.drop([j]);
    }
  }

  /** The push service says the subscription no longer exists: the device comes off the list. */
  private lost(p: Person, device: Device): void {
    this.forget(p, device);
    this.changed(p.userId);
    this.changed();
    this.log(`reach: a push subscription of ${p.userId} is gone; the device was removed`);
  }

  /** One request to a push service: encrypted for the device, signed as this server. */
  private async push(
    p: Person,
    device: Device,
    message: Record<string, unknown>,
    tag: string,
  ): Promise<{
    outcome: ReturnType<typeof outcomeOf>;
    status: number;
    retryAfterMs: number | null;
  }> {
    const vapid = this.opts.vapid;
    // The address is checked again as it is dialled: the list of hosts may have changed.
    const checked = checkPushEndpoint(device.endpoint ?? "", this.hosts);
    if (!vapid || !device.keys || !checked.ok)
      return { outcome: "gone", status: 0, retryAfterMs: null };
    try {
      const body = encryptPush(Buffer.from(JSON.stringify(message), "utf8"), device.keys);
      const res = await this.fetch(checked.url, {
        method: "POST",
        headers: {
          authorization: vapidAuthorization(vapid, checked.url.href, this.now()),
          "content-encoding": "aes128gcm",
          "content-type": "application/octet-stream",
          ttl: String(PUSH_TTL_S),
          urgency: "high",
          // One message per thing at the push service too: a later one replaces an undelivered one.
          topic: createHash("sha256")
            .update(`${p.userId}\n${tag}`)
            .digest("base64url")
            .slice(0, 32),
        },
        body,
        // A push service that answers "go elsewhere" is not followed there.
        redirect: "manual",
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      const after = Number(res.headers.get("retry-after"));
      await res.arrayBuffer().catch(() => undefined);
      return {
        outcome: outcomeOf(res.status),
        status: res.status,
        retryAfterMs: Number.isFinite(after) && after > 0 ? Math.min(after, 3600) * 1000 : null,
      };
    } catch (err) {
      this.log(`reach: a push service did not answer: ${messageOf(err)}`);
      return { outcome: "retry", status: 0, retryAfterMs: null };
    }
  }

  private async sendMail(jobs: ReachJob[], now: number): Promise<void> {
    const userId = (jobs[0] as ReachJob).userId;
    const mail = this.opts.mail;
    const app = this.appUrl;
    const stop = this.stopUrl(userId);
    const to = this.addressOf(userId);
    const p = this.person(userId);
    if (!mail || !app || !stop || !to || p.mailOff) return this.drop(jobs);
    const live: ReachJob[] = [];
    for (const j of jobs) {
      if (!j.text || p.mailed[j.tag] || !this.opts.waiting(userId, j.tag)) this.drop([j]);
      else live.push(j);
    }
    if (live.length === 0) return;
    const wait = Math.max(quietEnd(p.quiet, now) ?? 0, p.mailedAt ? p.mailedAt + MAIL_EVERY_MS : 0);
    if (wait > now) {
      // Quiet hours, or a mail went out less than fifteen minutes ago: these go as one, later.
      for (const j of live) j.nextAt = wait;
      this.changed();
      return;
    }
    const rendered = renderNoticeMail({
      items: live.map((j) => j.text as NoticeText),
      appUrl: app,
      stopUrl: stop,
    });
    const email: NoticeEmail = { from: mail.from, to: [to], ...rendered };
    try {
      await mail.mailer.send(email);
    } catch (err) {
      this.log(`reach: a mail was not sent: ${messageOf(err)}`);
      return this.later(live, now, null);
    }
    p.mailedAt = now;
    for (const j of live) p.mailed[j.tag] = now;
    this.changed(userId);
    this.drop(live);
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export { SUMMARY_TAG };
