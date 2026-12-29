/**
 * Thread hubs for Hermes gateway conversations: cards in a pinned thread, linked from the gateway's
 * links file, auto-linking caps, or the client. Cards are written to the event sink (never
 * `message.dispatch`) and rewritten only when activity moves. Manual links persist atomically; hub
 * links are derived. Polls every 30s idle, 5s after a change.
 */
import { CommandId, EventId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  HermesChatLinkSaveError,
  HermesChatSeenError,
  type HermesChatHubsResult,
  type HermesChatLinkInput,
  type HermesChatLinksResult,
  type HermesChatMarkSeenInput,
  type HermesChatMarkSeenResult,
  type HermesChatThreadConversation,
  type HermesChatThreadConversationsInput,
  type HermesChatThreadConversationsResult,
  type HermesChatUnlinkInput,
} from "@t3tools/contracts/hermesChat";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveEnabledHermesInstance, resolveHermesHome } from "./hermesCronState.ts";
import { readHermesActiveChatSessions } from "./hermesGateway.ts";
import {
  HERMES_CHAT_SEEN_FILENAME,
  parseHermesChatSeen,
  serializeHermesChatSeen,
} from "./hermesChatSeen.ts";
import { isoFromSeconds } from "./hermesRunTranscript.ts";
import {
  makeHermesChatReader,
  readHermesChatTranscript,
  type HermesChatChannelsRow,
} from "./hermesChatState.ts";
import {
  conversationInHub,
  effectiveLinkedConversations,
  fnv1a,
  makeHermesHubLinksTailer,
  type EffectiveHermesChatLink,
  type HermesHubLinksTail,
  type HermesHubLinksTailer,
} from "./hermesChatHubs.ts";

const STATE_FILENAME = "hermes-chat-links.json";
/** File the gateway appends link requests to, under the Hermes home. */
const LINKS_FILENAME = "t3-hub-links.jsonl";
const IDLE_INTERVAL = Duration.seconds(30);
const AFTER_CHANGE_INTERVAL = Duration.seconds(5);
/** Conversations older than this leave the hub window, like the chat list. */
const HUB_WINDOW_SECONDS = 30 * 24 * 60 * 60;
/** Longest card summary or detail line. */
const CARD_TEXT_MAX = 200;
/** Most pills one thread shows; each costs a store read per refresh. Newest first. */
const THREAD_CONVERSATIONS_MAX = 20;
/** Id prefix every hub card turn item carries, so restarts recognize their own. */
const CARD_ID_PREFIX = ":hermes-chat:";

const PersistedLink = Schema.Struct({
  threadId: Schema.String,
  sessionKey: Schema.String,
  linkedAt: Schema.String,
});
const PersistedDetached = Schema.Struct({
  threadId: Schema.String,
  sessionKey: Schema.String,
});
const PersistedTailCursor = Schema.Struct({
  offset: Schema.Number,
  prefixHash: Schema.String,
});
const PersistedState = Schema.Struct({
  version: Schema.Literal(1),
  links: Schema.Array(PersistedLink),
  detached: Schema.optional(Schema.Array(PersistedDetached)),
  tailCursors: Schema.optional(Schema.Record(Schema.String, PersistedTailCursor)),
});
const PersistedStateJson = Schema.fromJsonString(PersistedState);
const decodePersistedState = Schema.decodeUnknownEffect(PersistedStateJson);
const encodePersistedState = Schema.encodeEffect(PersistedStateJson);

interface DetachedLink {
  readonly threadId: ThreadId;
  readonly sessionKey: string;
}

interface ManualLink extends DetachedLink {
  /** ISO. */
  readonly linkedAt: string;
}

function linkKey(threadId: ThreadId, sessionKey: string): string {
  return `${threadId}\u0000${sessionKey}`;
}

function clip(value: string): string {
  return value.length <= CARD_TEXT_MAX ? value : `${value.slice(0, CARD_TEXT_MAX - 1).trimEnd()}…`;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** The hub a links-file line names, by id first, then by name, case-insensitively. */
function resolveHub<T extends { id: string; name: string }>(
  hubs: readonly T[],
  named: string,
): T | null {
  const key = named.trim().toLowerCase();
  if (!key) return null;
  return (
    hubs.find((hub) => hub.id.toLowerCase() === key) ??
    hubs.find((hub) => hub.name.toLowerCase() === key) ??
    null
  );
}

// Hermes titles a fresh conversation from its trigger until it names it.
const PLACEHOLDER_TITLE = /^\[Triggering message id:/;

/**
 * A card's title, as the conversation panel names the same conversation
 * (client-runtime hermesChatConversationTitle): a Discord thread by its own
 * name, otherwise Hermes's title, otherwise the channel and who it is with.
 */
function cardTitle(conversation: {
  readonly title: string | null;
  readonly displayName: string | null;
  readonly userName: string | null;
  readonly chatType: string | null;
}): string | null {
  const title =
    conversation.title !== null && !PLACEHOLDER_TITLE.test(conversation.title)
      ? conversation.title
      : null;
  const place = conversation.displayName?.split(" / ").at(-1)?.trim() || null;
  if (conversation.chatType === "dm") return conversation.userName ?? title;
  if (conversation.chatType === "thread" && place) return place;
  if (title) return title;
  if (place && conversation.userName) return `${place} · ${conversation.userName}`;
  return place ?? conversation.userName;
}

/** Activity key of a card the thread already holds, from its updatedAt. */
function activityKeyFromUpdatedAt(updatedAt: DateTime.DateTime): string {
  return (DateTime.toEpochMillis(updatedAt) / 1000).toFixed(3);
}

/**
 * Written-state marker for a card that was taken down. Turn items cannot be
 * deleted, so a detached card is rewritten with outcome `cancelled` and clients
 * leave it out of the timeline.
 */
const DETACHED_CARD = "detached";
/** Written-state marker for a card whose text predates the current title rule. */
const STALE_CARD = "stale";

export class HermesChatHubService extends Context.Service<
  HermesChatHubService,
  {
    /** Every configured hub, with how many conversations currently sit in its thread. */
    readonly listHubs: Effect.Effect<HermesChatHubsResult>;
    /** Links a gateway conversation's card into a thread. */
    readonly link: (
      input: HermesChatLinkInput,
    ) => Effect.Effect<HermesChatLinksResult, HermesChatLinkSaveError>;
    /** Detaches a conversation's card; every thread's when threadId is omitted. */
    readonly unlink: (
      input: HermesChatUnlinkInput,
    ) => Effect.Effect<HermesChatLinksResult, HermesChatLinkSaveError>;
    /** Every link that currently holds, manual and hub-derived. */
    readonly links: Effect.Effect<HermesChatLinksResult>;
    /** The links that currently hold: manual plus hub-derived, newest activity first. */
    readonly effectiveLinkedConversations: Effect.Effect<ReadonlyArray<EffectiveHermesChatLink>>;
    /**
     * The conversations linked to one thread, with whether each runs in the gateway now and
     * when the user last saw it. A conversation never seen before is seeded as seen at its
     * current activity, so it starts quiet.
     */
    readonly threadConversations: (
      input: HermesChatThreadConversationsInput,
    ) => Effect.Effect<HermesChatThreadConversationsResult>;
    /** Records the user saw a linked conversation now. Unlinked keys are refused. */
    readonly markSeen: (
      input: HermesChatMarkSeenInput,
    ) => Effect.Effect<HermesChatMarkSeenResult, HermesChatSeenError>;
    /** One watcher pass: tail the links file, then write cards that moved. */
    readonly sync: Effect.Effect<void>;
    /** Starts the watcher loop. Called once from the orchestration reactor. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3-hermes/hermes/HermesChatHubService") {}

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;

  const statePath = path.join(config.stateDir, STATE_FILENAME);
  const seenPath = path.join(config.stateDir, HERMES_CHAT_SEEN_FILENAME);
  const seenMutex = yield* Semaphore.make(1);
  /** Held by whatever changes the links: a watcher pass, a link, or an unlink. */
  const passMutex = yield* Semaphore.make(1);
  const wake = yield* Queue.sliding<void>(1);

  /** Manual links, keyed `${threadId}\u0000${sessionKey}`. Hub links are never stored. */
  let manualLinks = new Map<string, ManualLink>();
  /**
   * Conversations taken out of a thread, same keys, until they are linked again. Keeps an
   * auto-linking hub from deriving one straight back, and its card due for takedown until the
   * thread holds it as detached.
   */
  let detachedLinks = new Map<string, DetachedLink>();
  /** Cursors already read from each `<hermesHome>/t3-hub-links.jsonl`, keyed by resolved path. */
  const tailCursors = new Map<string, { readonly offset: number; readonly prefixHash: string }>();
  /** Whether links-file changes still need saving. */
  let linksUnsaved = false;
  /** Cards each thread already holds: item id → activity key. Seeded from the projection. */
  const writtenCards = new Map<ThreadId, Map<string, string>>();
  const chats = makeHermesChatReader();

  // A missing or unreadable file means no links, the quiet side.
  const restorePersistedLinks = Effect.gen(function* () {
    const raw = yield* fs.readFileString(statePath).pipe(Effect.orElseSucceed(() => ""));
    if (!raw.trim()) return;
    const decoded = yield* decodePersistedState(raw).pipe(Effect.option);
    if (Option.isNone(decoded)) return;
    for (const entry of decoded.value.links) {
      const threadId = entry.threadId.trim();
      const sessionKey = entry.sessionKey.trim();
      if (!threadId || !sessionKey || !entry.linkedAt.trim()) continue;
      const link = { threadId: ThreadId.make(threadId), sessionKey, linkedAt: entry.linkedAt };
      manualLinks.set(linkKey(link.threadId, link.sessionKey), link);
    }
    for (const entry of decoded.value.detached ?? []) {
      const threadId = entry.threadId.trim();
      const sessionKey = entry.sessionKey.trim();
      if (!threadId || !sessionKey) continue;
      const detached = { threadId: ThreadId.make(threadId), sessionKey };
      detachedLinks.set(linkKey(detached.threadId, sessionKey), detached);
    }
    for (const [filePath, cursor] of Object.entries(decoded.value.tailCursors ?? {})) {
      const normalized = filePath.trim();
      const prefixHash = cursor.prefixHash.trim();
      if (!normalized || !prefixHash || !Number.isSafeInteger(cursor.offset) || cursor.offset <= 0)
        continue;
      tailCursors.set(path.resolve(normalized), { offset: cursor.offset, prefixHash });
    }
  });
  yield* restorePersistedLinks;

  /** Session key → ISO last-seen time. Only the user's own reading lands here. */
  const seen = parseHermesChatSeen(
    yield* fs.readFileString(seenPath).pipe(Effect.orElseSucceed(() => "")),
  );

  /** Merges `changes` under the lock and adopts them only once the write took. */
  const writeSeen = (changes: ReadonlyMap<string, string>) =>
    seenMutex.withPermits(1)(
      Effect.suspend(() =>
        writeFileStringAtomically({
          filePath: seenPath,
          contents: serializeHermesChatSeen(new Map([...seen, ...changes])),
        }),
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.tap(() =>
          Effect.sync(() => {
            for (const [key, value] of changes) seen.set(key, value);
          }),
        ),
      ),
    );

  const saveLinks = Effect.fn("HermesChatHubService.saveLinks")(function* (
    manual: ReadonlyMap<string, ManualLink>,
    detached: ReadonlyMap<string, DetachedLink>,
    cursors: ReadonlyMap<string, { readonly offset: number; readonly prefixHash: string }>,
  ) {
    const contents = yield* encodePersistedState({
      version: 1,
      links: [...manual.values()],
      detached: [...detached.values()],
      ...(cursors.size > 0
        ? {
            tailCursors: Object.fromEntries(
              [...cursors].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
            ),
          }
        : {}),
    });
    yield* writeFileStringAtomically({ filePath: statePath, contents: `${contents}\n` }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  });

  /** Applies `change` to the links, and adopts the result only once it is saved. */
  const changeLinks = (
    change: (
      manual: Map<string, ManualLink>,
      detached: Map<string, DetachedLink>,
    ) => Effect.Effect<void>,
  ) =>
    passMutex.withPermits(1)(
      Effect.gen(function* () {
        const manual = new Map(manualLinks);
        const detached = new Map(detachedLinks);
        yield* change(manual, detached);
        yield* saveLinks(manual, detached, tailCursors).pipe(
          Effect.mapError((cause) => new HermesChatLinkSaveError({ cause })),
          Effect.tap(() =>
            Effect.sync(() => {
              manualLinks = manual;
              detachedLinks = detached;
              linksUnsaved = false;
            }),
          ),
          Effect.uninterruptible,
        );
      }),
    );

  // Settings plus the Hermes home they resolve to, or null when settings fail.
  // `home` is null when Hermes is off: hubs still list, but nothing links.
  const settingsContext = Effect.gen(function* () {
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null) return null;
    const instance = resolveEnabledHermesInstance(settings);
    if (instance === null) return { settings, home: null as string | null };
    const environment = yield* mergeProviderInstanceEnvironment(instance.environment);
    return { settings, home: resolveHermesHome(environment) as string | null };
  });

  const readChannels = (dbPath: string) =>
    Effect.map(Clock.currentTimeMillis, (nowMs) =>
      chats.channels(dbPath, { sinceSeconds: nowMs / 1000 - HUB_WINDOW_SECONDS, nowMs }),
    );

  const channelsWindow = Effect.fn("HermesChatHubService.channelsWindow")(function* (
    home: string,
  ): Effect.fn.Return<readonly HermesChatChannelsRow[]> {
    return (yield* readChannels(path.join(home, "state.db"))) ?? [];
  });

  /** Manual links only, for when Hermes is off and nothing can be derived. */
  const manualLinksAsEffective = (): ReadonlyArray<EffectiveHermesChatLink> =>
    [...manualLinks.values()].map((link) => ({
      threadId: link.threadId,
      sessionKey: link.sessionKey,
      source: "manual" as const,
      activityAt: 0,
    }));

  const effectiveLinks: HermesChatHubService["Service"]["effectiveLinkedConversations"] =
    Effect.gen(function* () {
      const context = yield* settingsContext;
      if (context === null || context.home === null) return manualLinksAsEffective();
      const rows = yield* channelsWindow(context.home);
      return effectiveLinkedConversations({
        hubs: context.settings.integrations.hermesHubs,
        manualLinks: [...manualLinks.values()],
        detached: [...detachedLinks.values()],
        conversations: rows,
      });
    });

  const linksResult = Effect.gen(function* () {
    const linkedAtByKey = new Map(
      [...manualLinks.values()].map((link) => [
        linkKey(link.threadId, link.sessionKey),
        link.linkedAt,
      ]),
    );
    const links = yield* effectiveLinks;
    return {
      links: links.map((link) => ({
        sessionKey: link.sessionKey,
        threadId: link.threadId,
        source: link.source,
        linkedAt:
          link.source === "manual"
            ? (linkedAtByKey.get(linkKey(link.threadId, link.sessionKey)) ?? null)
            : null,
      })),
    } satisfies HermesChatLinksResult;
  });

  const listHubs: HermesChatHubService["Service"]["listHubs"] = Effect.gen(function* () {
    const context = yield* settingsContext;
    if (context === null) return { hubs: [] };
    const hubSettings = context.settings.integrations.hermesHubs;
    if (context.home === null) {
      // Nothing can be linked while Hermes is off, so nothing is.
      return { hubs: hubSettings.map((hub) => ({ ...hub, linkedCount: 0 })) };
    }
    const rows = yield* channelsWindow(context.home);
    const links = effectiveLinkedConversations({
      hubs: hubSettings,
      manualLinks: [...manualLinks.values()],
      detached: [...detachedLinks.values()],
      conversations: rows,
    });
    return {
      hubs: hubSettings.map((hub) => ({
        ...hub,
        linkedCount:
          hub.threadId === null ? 0 : links.filter((link) => link.threadId === hub.threadId).length,
      })),
    } satisfies HermesChatHubsResult;
  });

  const threadConversations: HermesChatHubService["Service"]["threadConversations"] = Effect.fn(
    "HermesChatHubService.threadConversations",
  )(function* (input) {
    const context = yield* settingsContext;
    if (context === null) return { availability: "unavailable" as const, conversations: [] };
    if (context.home === null) return { availability: "hermes-off" as const, conversations: [] };
    const home = context.home;
    const hubs = context.settings.integrations.hermesHubs;
    // Clients poll this for every visible thread, and most have nothing that could link one.
    const linkable =
      hubs.some(
        (hub) =>
          hub.threadId === input.threadId &&
          hub.autoLink &&
          hub.autoLinkCap > 0 &&
          hub.channels.length > 0,
      ) || [...manualLinks.values()].some((link) => link.threadId === input.threadId);
    if (!linkable) return { availability: "ready" as const, conversations: [] };
    const dbPath = path.join(home, "state.db");
    const rows = yield* readChannels(dbPath);
    if (rows === null) return { availability: "unavailable" as const, conversations: [] };
    const links = effectiveLinkedConversations({
      hubs,
      manualLinks: [...manualLinks.values()],
      detached: [...detachedLinks.values()],
      conversations: rows,
    })
      .filter((link) => link.threadId === input.threadId)
      .slice(0, THREAD_CONVERSATIONS_MAX);
    if (links.length === 0) return { availability: "ready" as const, conversations: [] };

    // Unknown (null) means no gateway answered: nothing reads as running.
    // The reader resolves null on every failure, so it never rejects.
    const running = yield* Effect.promise(() => readHermesActiveChatSessions(home));
    const conversations: HermesChatThreadConversation[] = [];
    const seeds = new Map<string, string>();
    for (const link of links) {
      // A manual link may name a conversation older than the window, so its
      // detail is read by key rather than from the window's rows.
      const conversation = yield* Effect.map(Clock.currentTimeMillis, (nowMs) =>
        chats.conversation(dbPath, link.sessionKey, nowMs),
      );
      if (conversation === null) continue;
      const lastActivityAt = isoFromSeconds(conversation.lastActivityAt);
      let lastSeenAt = seen.get(link.sessionKey) ?? null;
      if (lastSeenAt === null) {
        lastSeenAt = lastActivityAt;
        seeds.set(link.sessionKey, lastActivityAt);
      }
      conversations.push({
        sessionKey: link.sessionKey,
        displayName: conversation.displayName,
        title: conversation.title,
        userName: conversation.userName,
        chatType: conversation.chatType,
        lastActivityAt,
        running: running?.has(link.sessionKey) ?? false,
        lastSeenAt,
        source: link.source,
      });
    }
    if (seeds.size > 0) {
      // A failed seed only means the next read seeds again; the read never fails.
      yield* writeSeen(seeds).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not save Hermes chat seen state").pipe(
            Effect.annotateLogs({ seenPath, cause }),
          ),
        ),
      );
    }
    conversations.sort((a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt));
    return { availability: "ready" as const, conversations };
  });

  const markSeen: HermesChatHubService["Service"]["markSeen"] = Effect.fn(
    "HermesChatHubService.markSeen",
  )(function* (input) {
    const links = yield* effectiveLinks;
    if (!links.some((link) => link.sessionKey === input.sessionKey)) {
      return yield* new HermesChatSeenError({
        reason: "unknownConversation",
        detail: "No thread links a conversation with that key.",
      });
    }
    const lastSeenAt = DateTime.formatIso(yield* DateTime.now);
    yield* writeSeen(new Map([[input.sessionKey, lastSeenAt]])).pipe(
      Effect.mapError(
        (cause) =>
          new HermesChatSeenError({
            reason: "writeFailed",
            detail: "Could not save the conversation's seen state.",
            cause,
          }),
      ),
    );
    return { sessionKey: input.sessionKey, lastSeenAt };
  });

  const link: HermesChatHubService["Service"]["link"] = Effect.fn("HermesChatHubService.link")(
    function* (input) {
      const linkedAt = DateTime.formatIso(yield* DateTime.now);
      const key = linkKey(input.threadId, input.sessionKey);
      yield* changeLinks((manual, detached) =>
        Effect.sync(() => {
          detached.delete(key);
          manual.set(key, { threadId: input.threadId, sessionKey: input.sessionKey, linkedAt });
        }),
      );
      // The card appears on the next pass; wake it now rather than waiting.
      yield* Queue.offer(wake, undefined);
      return yield* linksResult;
    },
  );

  const unlink: HermesChatHubService["Service"]["unlink"] = Effect.fn(
    "HermesChatHubService.unlink",
  )(function* (input) {
    yield* changeLinks((manual, detached) =>
      Effect.gen(function* () {
        // A named thread is detached whether or not a link still holds: a card outlives its link
        // when newer conversations push it past the hub's cap.
        const threadIds =
          input.threadId !== undefined
            ? [input.threadId]
            : (yield* effectiveLinks)
                .filter((link) => link.sessionKey === input.sessionKey)
                .map((link) => link.threadId);
        for (const threadId of threadIds) {
          const key = linkKey(threadId, input.sessionKey);
          manual.delete(key);
          detached.set(key, { threadId, sessionKey: input.sessionKey });
        }
      }),
    );
    // The card comes down on the next pass; wake it now rather than waiting.
    yield* Queue.offer(wake, undefined);
    return yield* linksResult;
  });

  // ── Watcher ────────────────────────────────────────────────────────────

  // The gateway rejects a mark-unread for a thread with no completed run; the
  // card is still there, so that rejection is expected and only logged.
  const dispatch = (command: OrchestrationV2ServerCommand) =>
    orchestrator.dispatch(command).pipe(
      Effect.catchTags({
        OrchestratorCommandPreviouslyRejectedError: () => Effect.void,
        OrchestratorDispatchError: (error) =>
          Effect.logWarning("Hermes chat hub could not mark its thread unread").pipe(
            Effect.annotateLogs({ cause: error.cause }),
          ),
      }),
      Effect.asVoid,
    );

  // One tailer per links file, seeded from persisted cursors so restarts and
  // HERMES_HOME switches do not replay already-processed lines.
  let tailerState: { readonly filePath: string; readonly tailer: HermesHubLinksTailer } | null =
    null;
  const linksTailer = (home: string) => {
    const filePath = path.resolve(home, LINKS_FILENAME);
    if (tailerState?.filePath !== filePath) {
      tailerState = {
        filePath,
        tailer: makeHermesHubLinksTailer(filePath, tailCursors.get(filePath)),
      };
    }
    return tailerState;
  };

  /**
   * Cards a thread already holds: item id → activity key, or DETACHED_CARD.
   * Seeded from the projection on first use, so a restart never rewrites a
   * card the thread already has. Null for a thread that does not exist: it
   * must not hold up every other thread's cards.
   */
  const writtenFor = Effect.fn("HermesChatHubService.writtenFor")(function* (threadId: ThreadId) {
    const known = writtenCards.get(threadId);
    if (known !== undefined) return known;
    const records = yield* projections
      .getThreadRecords(threadId, ["turnItems"], { turnItemRunIds: [null] })
      .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
    if (records === null) return null;
    const seeded = new Map(
      records.turnItems
        .filter((item) => item.id.startsWith(`${threadId}${CARD_ID_PREFIX}`))
        .map((item) => [
          item.id as string,
          item.type === "notification" && item.outcome === "cancelled"
            ? DETACHED_CARD
            : // Cards written before titles skipped Hermes's placeholder
              // get one rewrite to pick up the conversation's real name.
              item.type === "notification" && PLACEHOLDER_TITLE.test(item.summary)
              ? STALE_CARD
              : activityKeyFromUpdatedAt(item.updatedAt),
        ]),
    );
    writtenCards.set(threadId, seeded);
    return seeded;
  });

  /** One pass. Returns whether anything changed, which shortens the next tick. */
  const pass = Effect.gen(function* () {
    const context = yield* settingsContext;
    if (context === null) return false;
    // With Hermes off nothing is read from it, but a detached card still comes down.
    const home = context.home ?? "";
    const hubSettings = context.home === null ? [] : context.settings.integrations.hermesHubs;

    let changed = false;
    // With no hub, only links made by hand have cards to write.
    const rows =
      hubSettings.length > 0 || (context.home !== null && manualLinks.size > 0)
        ? yield* channelsWindow(home)
        : [];

    // Links-file lines become manual links to the named hub's thread. Guards:
    // the hub must exist and have a thread, and for links the conversation
    // must sit in the window with a channel the hub names.
    // With no hub the file is left unread, so its lines wait for one.
    let tail: HermesHubLinksTail = { lines: [], skipped: 0 };
    if (hubSettings.length > 0) {
      const { filePath, tailer } = linksTailer(home);
      const previous = tailer.cursor();
      tail = tailer.read();
      const next = tailer.cursor();
      if (next.offset !== previous.offset || next.prefixHash !== previous.prefixHash) {
        if (next.offset > 0 && next.prefixHash !== null) {
          tailCursors.set(filePath, { offset: next.offset, prefixHash: next.prefixHash });
        } else {
          tailCursors.delete(filePath);
        }
        linksUnsaved = true;
      }
      if (tail.skipped > 0) {
        yield* Effect.logWarning("Hermes hub links file had unreadable lines").pipe(
          Effect.annotateLogs({ filePath, skipped: tail.skipped }),
        );
      }
    }
    const ignore = (sessionKey: string, hub: string, reason: string) =>
      Effect.logWarning("Hermes hub link line ignored").pipe(
        Effect.annotateLogs({ sessionKey, hub, reason }),
      );
    for (const line of tail.lines) {
      const hub = resolveHub(hubSettings, line.hub);
      if (hub === null) {
        yield* ignore(line.sessionKey, line.hub, "unknownHub");
        continue;
      }
      if (hub.threadId === null) {
        yield* ignore(line.sessionKey, line.hub, "hubHasNoThread");
        continue;
      }
      if (line.action === "unlink") {
        const key = linkKey(hub.threadId, line.sessionKey);
        if (manualLinks.delete(key)) {
          detachedLinks.set(key, { threadId: hub.threadId, sessionKey: line.sessionKey });
          linksUnsaved = true;
          changed = true;
        }
        continue;
      }
      const row = rows.find((entry) => entry.sessionKey === line.sessionKey);
      if (row === undefined) {
        yield* ignore(line.sessionKey, line.hub, "conversationNotInWindow");
        continue;
      }
      if (!conversationInHub(row, hub)) {
        yield* ignore(line.sessionKey, line.hub, "channelNotInHub");
        continue;
      }
      const linkedAt = line.at?.trim() || DateTime.formatIso(yield* DateTime.now);
      detachedLinks.delete(linkKey(hub.threadId, line.sessionKey));
      manualLinks.set(linkKey(hub.threadId, line.sessionKey), {
        threadId: hub.threadId,
        sessionKey: line.sessionKey,
        linkedAt,
      });
      linksUnsaved = true;
      changed = true;
    }
    if (linksUnsaved) {
      // Nobody waits on these lines, so they apply now and the save is retried next pass.
      yield* saveLinks(manualLinks, detachedLinks, tailCursors).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            linksUnsaved = false;
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not save Hermes chat links").pipe(
            Effect.annotateLogs({ statePath, cause }),
          ),
        ),
      );
    }

    // Cards: one per effective link, written or edited only when its
    // conversation's activity moved since the thread last held it.
    const links = effectiveLinkedConversations({
      hubs: hubSettings,
      manualLinks: [...manualLinks.values()],
      detached: [...detachedLinks.values()],
      conversations: rows,
    });
    const dbPath = path.join(home, "state.db");
    const events: OrchestrationV2DomainEvent[] = [];
    const nowMillis = yield* Clock.currentTimeMillis;
    const pending: Array<{ readonly item: OrchestrationV2TurnItem; readonly activityKey: string }> =
      [];
    /** Each thread with news, and the event that carries it. */
    const unreadThreads = new Map<ThreadId, EventId>();
    for (const link of links) {
      const row = rows.find((entry) => entry.sessionKey === link.sessionKey);
      if (row === undefined) continue;
      const activityKey = row.lastActivityAt.toFixed(3);
      const itemId = TurnItemId.make(`${link.threadId}${CARD_ID_PREFIX}${link.sessionKey}`);
      const written = yield* writtenFor(link.threadId);
      if (written === null) continue;
      const previous = written.get(itemId);
      if (previous === activityKey) continue;

      // The conversation's detail is only worth a read once it moved.
      const detail = yield* Effect.sync(() => readHermesChatTranscript(dbPath, link.sessionKey, 0));
      const conversation = detail?.conversation ?? null;
      if (conversation === null) continue;
      const summary = clip(oneLine(cardTitle(conversation) ?? link.sessionKey));
      const preview = conversation.latestMessagePreview;
      const at = DateTime.makeUnsafe(Math.round(row.lastActivityAt * 1000));
      const item: OrchestrationV2TurnItem = {
        id: itemId,
        threadId: link.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        // Placed by the turn item position store when the item is written.
        ordinal: 0,
        status: "completed",
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        type: "notification",
        source: { kind: "hermes_chat", sessionKey: link.sessionKey },
        outcome: "updated",
        summary,
        ...(preview === null ? {} : { detail: clip(oneLine(preview)) }),
      };
      const placed = yield* positions.normalize(item);
      // A re-link can land on the activity a card had before it was
      // detached, so its event id needs more than the content to be new.
      const eventId = EventId.make(
        `${itemId}:${activityKey}:${fnv1a(`${summary}|${preview ?? ""}`)}${
          previous === DETACHED_CARD ? `:relinked:${nowMillis}` : ""
        }`,
      );
      events.push({
        id: eventId,
        type: "turn-item.updated",
        threadId: link.threadId,
        occurredAt: placed.updatedAt,
        payload: placed,
      });
      pending.push({ item: placed, activityKey });
      unreadThreads.set(link.threadId, eventId);
    }
    // Detached conversations: take their cards down. Turn items cannot be
    // deleted, so the card is rewritten as `cancelled`, which clients leave
    // out of the timeline.
    for (const target of detachedLinks.values()) {
      const itemId = TurnItemId.make(`${target.threadId}${CARD_ID_PREFIX}${target.sessionKey}`);
      const written = yield* writtenFor(target.threadId);
      if (written === null) continue;
      const previous = written.get(itemId);
      if (previous === undefined || previous === DETACHED_CARD) continue;
      const records = yield* projections.getThreadRecords(target.threadId, ["turnItems"], {
        turnItemRunIds: [null],
      });
      const card = records.turnItems.find((item) => item.id === itemId);
      if (card === undefined || card.type !== "notification") {
        written.delete(itemId);
        continue;
      }
      const at = DateTime.makeUnsafe(nowMillis);
      const placed = yield* positions.normalize({ ...card, outcome: "cancelled", updatedAt: at });
      events.push({
        id: EventId.make(`${itemId}:detached:${nowMillis}`),
        type: "turn-item.updated",
        threadId: target.threadId,
        occurredAt: at,
        payload: placed,
      });
      pending.push({ item: placed, activityKey: DETACHED_CARD });
    }

    if (events.length > 0) {
      // Only mark the cards written once the write took: a failed write must
      // be retried next pass exactly as it was.
      yield* eventSink.write({ events });
      for (const { item, activityKey } of pending) {
        const written = writtenCards.get(item.threadId);
        written?.set(item.id, activityKey);
      }
      for (const [threadId, eventId] of unreadThreads) {
        yield* dispatch({
          type: "thread.mark-unread",
          // The orchestrator drops a repeated command id, so it is as new as the card's event.
          commandId: CommandId.make(`hermes-chat:unread:${eventId}`),
          threadId,
        });
      }
      changed = true;
    }
    return changed;
  });

  const safePass = passMutex.withPermits(1)(
    pass.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Hermes chat hub watcher pass failed").pipe(
          Effect.annotateLogs({ cause }),
          Effect.as(false),
        ),
      ),
    ),
  );

  const start: HermesChatHubService["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        for (;;) {
          const changed = yield* safePass;
          yield* Queue.take(wake).pipe(
            Effect.timeoutOrElse({
              duration: changed ? AFTER_CHANGE_INTERVAL : IDLE_INTERVAL,
              orElse: () => Effect.void,
            }),
          );
        }
      }),
    );

  return HermesChatHubService.of({
    listHubs,
    link,
    unlink,
    links: linksResult,
    effectiveLinkedConversations: effectiveLinks,
    threadConversations,
    markSeen,
    sync: Effect.asVoid(safePass),
    start,
  });
});

export const layer = Layer.effect(HermesChatHubService, make);
