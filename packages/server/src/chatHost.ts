/**
 * ChatHost: the authoritative actor for one organisation's groups and chats. It owns the chat
 * log, persists it on every event at store/chat/<org>.json, reloads it on start and fans events
 * out to subscribers. Beside the log it keeps the live "answering" board: which agent member
 * was mentioned in which group and has not replied yet, sent with the snapshot and as it
 * changes, never written to disk. The bridge between a mention and an agent's session lives in
 * the server, which owns the project and session hosts.
 *
 * A subscriber is sent what is theirs to read and nothing else (packages/chat visibility.ts):
 * the whole of the groups they are in, the name and people of a group they may find, and a
 * council's private instructions only when they are a party to them. The same rule shapes the
 * snapshot, every event after it, and the folded state the HTTP routes answer.
 */
import {
  type Answering,
  AnsweringBoard,
  Chat,
  type ChatDirectory,
  type ChatEvent,
  type ChatServerMessage,
  type ChatState,
  changesAccess,
  eventVisible,
  type Finds,
  isMember,
  type SerializedChat,
  viewChat,
  visibleEvents,
} from "@henosis/chat";
import { FileStore, type LiveStore, LogWriter } from "./store/index.js";

export interface ChatSubscriber {
  userId: string | null;
  send(msg: ChatServerMessage | { type: "error"; message: string }): void;
  /** The same message already written out, for a line every reader of it gets alike. */
  sendRaw?: ((text: string) => void) | undefined;
}

export interface ChatHostOptions {
  root: string;
  /** Where the chat log is read and flushed; a `FileStore` on `root` when absent. */
  store?: LiveStore | undefined;
  orgId: string;
  directory: ChatDirectory;
  log?: (line: string) => void;
}

export class ChatHost {
  readonly chat: Chat;
  readonly orgId: string;
  private readonly writer: LogWriter;
  private readonly subscribers = new Set<ChatSubscriber>();
  private readonly board = new AnsweringBoard();
  /** Who may know of a group they are not in: the people inside its scope and its leads. */
  private readonly finds: Finds;

  constructor(opts: ChatHostOptions) {
    this.orgId = opts.orgId;
    const store = opts.store ?? new FileStore(opts.root);
    const existing = store.readLog("chat", opts.orgId) as SerializedChat | null;
    this.writer = new LogWriter(store, "chat", opts.orgId, existing);
    this.chat = existing
      ? Chat.fromSerialized(existing, { directory: opts.directory })
      : Chat.create(opts.orgId, { directory: opts.directory });
    const dir = opts.directory;
    this.finds = (group, userId) =>
      Boolean(dir.inScope?.(userId, group.scope)) || dir.isLead(userId, group.scope);
    this.chat.onEvent((e) => this.onEvent(e));
    this.flush();
  }

  state(): ChatState {
    return this.chat.state();
  }

  /** The folded state as one person may read it; nobody in particular reads no group. */
  stateFor(userId: string | null | undefined): ChatState {
    return viewChat(this.chat.state(), userId || null, this.finds);
  }

  subscribe(sub: ChatSubscriber): void {
    this.subscribers.add(sub);
    this.snapshot(sub);
  }

  unsubscribe(sub: ChatSubscriber): void {
    this.subscribers.delete(sub);
  }

  /** Mentions still waiting on an agent, in one group or everywhere. */
  answering(groupId?: string): Answering[] {
    return groupId ? this.board.inGroup(groupId) : this.board.all();
  }

  /** A mention reached the agent's session: everyone in the group sees it answering. */
  startAnswering(a: Answering): void {
    this.board.start(a);
    this.tellGroup(a.groupId, { type: "chat.answering", on: true, answering: a });
  }

  /** The agent could not be reached (or the server gave up on it): the line goes away. */
  stopAnswering(groupId: string, sessionId: string): void {
    const was = this.board.stop(groupId, sessionId);
    if (was) this.tellGroup(groupId, { type: "chat.answering", on: false, answering: was });
  }

  flush(): void {
    this.writer.flush(this.chat.log.serialize());
  }

  close(): void {
    this.flush();
  }

  /** Everything a subscriber may read, from the start: on subscribe, and when what they may read changed. */
  private snapshot(sub: ChatSubscriber): void {
    const state = this.chat.state();
    sub.send({
      type: "chat.snapshot",
      orgId: this.orgId,
      events: visibleEvents(state, this.chat.events(), sub.userId, this.finds),
      answering: this.board.all().filter((a) => this.inGroup(sub, a.groupId)),
    });
  }

  private inGroup(sub: ChatSubscriber, groupId: string): boolean {
    const g = this.chat.state().groups[groupId];
    return Boolean(g && sub.userId && isMember(g, sub.userId));
  }

  /** A live line of one group goes to the people of that group. */
  private tellGroup(groupId: string, msg: ChatServerMessage): void {
    let text: string | null = null;
    for (const s of this.subscribers) {
      if (!this.inGroup(s, groupId)) continue;
      if (s.sendRaw) {
        text ??= JSON.stringify(msg);
        s.sendRaw(text);
      } else s.send(msg);
    }
  }

  private onEvent(e: ChatEvent): void {
    // Every event lands on disk before anyone else sees it: a crash never loses a message.
    this.flush();
    const state = this.chat.state();
    // One event, written out once: everyone who may read it is handed the same text.
    let text: string | null = null;
    for (const s of this.subscribers) {
      // Added to a group, or taken out of one: the log they hold is no longer the right one.
      if (changesAccess(state, e, s.userId)) this.snapshot(s);
      else if (eventVisible(state, e, s.userId, this.finds)) {
        if (s.sendRaw) {
          text ??= JSON.stringify({ type: "chat.event", event: e });
          s.sendRaw(text);
        } else s.send({ type: "chat.event", event: e });
      }
    }
    // The reply itself ends the "answering" line; clients fold the event the same way.
    const done = this.board.clearedBy(e);
    if (done) this.tellGroup(done.groupId, { type: "chat.answering", on: false, answering: done });
  }
}
