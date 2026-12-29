/**
 * The read-only Hermes conversation surface: one gateway chat or a recent-chat picker, read on
 * demand through the environment's server. Nothing here can reply.
 */
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  describeHermesChatAvailability,
  describeHermesChatTools,
  formatHermesChatAge,
  formatHermesChatTime,
  hermesChatConversationSubtitle,
  hermesChatConversationTitle,
  hermesChatPlatformLabel,
  hermesChatTranscriptItems,
  type HermesChatTranscriptItem,
} from "@t3tools/client-runtime/state/hermesChat";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { HermesChatConversation, HermesChatMessage } from "@t3tools/contracts/hermesChat";
import { ArrowLeftRightIcon, ChevronRightIcon, MessagesSquare } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useRightPanelStore } from "~/rightPanelStore";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { RefreshIcon } from "../ui/refresh-icon";
import { ScrollArea } from "../ui/scroll-area";
import { Skeleton } from "../ui/skeleton";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { HermesSettingsButton } from "./HermesSettingsButton";
import { useHermesChatLiveRefresh } from "./useHermesChatLiveRefresh";
import { useHermesChatMarkSeen } from "./useHermesChatMarkSeen";

function Unavailable(props: {
  readonly title: string;
  readonly detail: string;
  /** Set where turning Hermes on is the next step. */
  readonly settingsEnvironmentId?: EnvironmentId | undefined;
}) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <MessagesSquare />
        </EmptyMedia>
        <EmptyTitle>{props.title}</EmptyTitle>
        <EmptyDescription>{props.detail}</EmptyDescription>
      </EmptyHeader>
      {props.settingsEnvironmentId === undefined ? null : (
        <HermesSettingsButton environmentId={props.settingsEnvironmentId} />
      )}
    </Empty>
  );
}

function LoadingRows() {
  return (
    <div className="flex flex-col gap-2 p-3" aria-busy>
      <Skeleton className="h-10" />
      <Skeleton className="h-10" />
      <Skeleton className="h-10" />
    </div>
  );
}

export function HermesChatPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly sessionKey: string | null;
}) {
  const [picking, setPicking] = useState(false);
  const open = (conversation: HermesChatConversation) => {
    setPicking(false);
    useRightPanelStore
      .getState()
      .openHermesChat(
        props.threadRef,
        conversation.sessionKey,
        hermesChatConversationTitle(conversation),
      );
  };
  if (props.sessionKey === null || picking) {
    return (
      <HermesChatPicker
        environmentId={props.environmentId}
        selectedKey={props.sessionKey}
        onOpen={open}
        {...(props.sessionKey === null ? {} : { onCancel: () => setPicking(false) })}
      />
    );
  }
  return (
    <HermesChatTranscriptView
      environmentId={props.environmentId}
      threadRef={props.threadRef}
      sessionKey={props.sessionKey}
      onSwitch={() => setPicking(true)}
    />
  );
}

function HermesChatPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly selectedKey: string | null;
  readonly onOpen: (conversation: HermesChatConversation) => void;
  readonly onCancel?: () => void;
}) {
  const query = useEnvironmentQuery(
    serverEnvironment.hermesChatList({
      environmentId: props.environmentId,
      input: { limit: 50 },
    }),
  );
  useHermesChatLiveRefresh(query);
  const result = query.data;
  const unavailable = result === null ? null : describeHermesChatAvailability(result.availability);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex items-center gap-2 border-b border-border/60 px-3 py-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">Hermes conversations</p>
          <p className="truncate text-2xs text-muted-foreground">
            Recent gateway chats, newest first
          </p>
        </div>
        {props.onCancel === undefined ? null : (
          <Button size="compact" variant="ghost" onClick={props.onCancel}>
            Cancel
          </Button>
        )}
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Refresh"
          disabled={query.isPending}
          onClick={query.refresh}
        >
          <RefreshIcon refreshing={query.isPending} />
        </Button>
      </header>
      {query.error !== null && result === null ? (
        <Unavailable title="Could not list conversations" detail={query.error} />
      ) : result === null ? (
        <LoadingRows />
      ) : unavailable !== null ? (
        <Unavailable
          title={unavailable.title}
          detail={unavailable.detail}
          settingsEnvironmentId={unavailable.opensHermesSettings && props.environmentId}
        />
      ) : result.conversations.length === 0 ? (
        <Unavailable
          title="No recent conversations"
          detail="Hermes has not talked on any messaging platform in the last 30 days."
        />
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <ul className="flex flex-col p-1.5">
            {result.conversations.map((conversation) => (
              <li key={conversation.sessionKey}>
                <button
                  type="button"
                  aria-current={conversation.sessionKey === props.selectedKey ? "true" : undefined}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent/60 aria-[current=true]:bg-accent"
                  onClick={() => props.onOpen(conversation)}
                >
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">
                        {hermesChatConversationTitle(conversation)}
                      </span>
                      <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                        {formatHermesChatAge(conversation.lastActivityAt)}
                      </span>
                    </span>
                    <span className="block truncate text-2xs text-muted-foreground">
                      {hermesChatConversationSubtitle(conversation)}
                    </span>
                    {conversation.latestMessagePreview === null ? null : (
                      <span className="block truncate text-xs text-muted-foreground/90">
                        {conversation.latestMessagePreview}
                      </span>
                    )}
                  </span>
                  <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                </button>
              </li>
            ))}
          </ul>
        </ScrollArea>
      )}
    </div>
  );
}

/**
 * Links or unlinks the open conversation's card into the thread this surface
 * belongs to. Opening a conversation never links it; only this does.
 */
function HermesChatLinkToggle(props: {
  readonly threadRef: ScopedThreadRef;
  readonly sessionKey: string;
}) {
  const environmentId = props.threadRef.environmentId;
  const canOperate = useAtomValue(serverEnvironment.hermesChatLink.permissionAtom(environmentId));
  const linksQuery = useEnvironmentQuery(
    serverEnvironment.hermesChatLinks({ environmentId, input: {} }),
  );
  const link = useAtomCommand(serverEnvironment.hermesChatLink, {
    label: "hermes conversation link",
  });
  const unlink = useAtomCommand(serverEnvironment.hermesChatUnlink, {
    label: "hermes conversation unlink",
  });
  const [busy, setBusy] = useState(false);
  const links = linksQuery.data?.links;
  if (!canOperate || links === undefined) return null;
  const linked = links.some(
    (entry) => entry.sessionKey === props.sessionKey && entry.threadId === props.threadRef.threadId,
  );
  const toggle = async () => {
    setBusy(true);
    const input = { sessionKey: props.sessionKey, threadId: props.threadRef.threadId };
    const result = linked
      ? await unlink({ environmentId, input })
      : await link({ environmentId, input });
    setBusy(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: linked ? "Could not unlink conversation" : "Could not link conversation",
          description: error instanceof Error ? error.message : String(error),
        }),
      );
      return;
    }
    linksQuery.refresh();
  };
  return (
    <Button size="compact" variant="ghost" disabled={busy} onClick={() => void toggle()}>
      {linked ? "Unlink" : "Link to this thread"}
    </Button>
  );
}

function HermesChatTranscriptView(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly sessionKey: string;
  readonly onSwitch: () => void;
}) {
  const query = useEnvironmentQuery(
    serverEnvironment.hermesChatTranscript({
      environmentId: props.environmentId,
      input: { sessionKey: props.sessionKey },
    }),
  );
  useHermesChatLiveRefresh(query);
  const result = query.data;
  const conversation = result?.conversation ?? null;
  const unavailable = result === null ? null : describeHermesChatAvailability(result.availability);
  const items = result === null ? [] : hermesChatTranscriptItems(result.messages);
  const newestId = result?.messages.at(-1)?.id ?? null;

  // Reading the transcript clears its pill's Done, once per activity it shows.
  const markSeen = useHermesChatMarkSeen(props.environmentId);
  const shownActivity = conversation?.lastActivityAt ?? null;
  const markedActivityRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records on the server that the user saw the activity this visible transcript shows
  useEffect(() => {
    // Keyed on each successful read too, so a refresh after the tab comes back marks it.
    if (markSeen === null || shownActivity === null || query.dataUpdatedAt === 0) return;
    if (document.visibilityState !== "visible") return;
    if (markedActivityRef.current === shownActivity) return;
    markedActivityRef.current = shownActivity;
    void markSeen(props.sessionKey);
  }, [markSeen, shownActivity, query.dataUpdatedAt, props.sessionKey]);

  // Follow new messages only while the reader is already at the bottom.
  const bottomRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the DOM transcript to the newest message while the reader is pinned to the bottom
  useLayoutEffect(() => {
    if (newestId !== null && pinnedRef.current) bottomRef.current?.scrollIntoView({ block: "end" });
  }, [newestId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- IntersectionObserver on the bottom sentinel tracks whether the reader is pinned
  useEffect(() => {
    const bottom = bottomRef.current;
    if (bottom === null) return;
    const observer = new IntersectionObserver(([entry]) => {
      pinnedRef.current = entry?.isIntersecting ?? true;
    });
    observer.observe(bottom);
    return () => observer.disconnect();
  }, [result === null]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex items-center gap-2 border-b border-border/60 px-3 py-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">
            {conversation === null
              ? "Hermes conversation"
              : hermesChatConversationTitle(conversation)}
          </p>
          <p className="truncate text-2xs text-muted-foreground">
            {conversation === null
              ? props.sessionKey
              : `${hermesChatConversationSubtitle(conversation)} · ${formatHermesChatAge(conversation.lastActivityAt)}`}
          </p>
        </div>
        <HermesChatLinkToggle threadRef={props.threadRef} sessionKey={props.sessionKey} />
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Switch conversation"
          onClick={props.onSwitch}
        >
          <ArrowLeftRightIcon />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Refresh"
          disabled={query.isPending}
          onClick={query.refresh}
        >
          <RefreshIcon refreshing={query.isPending} />
        </Button>
      </header>
      {query.error !== null && result === null ? (
        <Unavailable title="Could not read this conversation" detail={query.error} />
      ) : result === null ? (
        <LoadingRows />
      ) : unavailable !== null ? (
        <Unavailable
          title={unavailable.title}
          detail={unavailable.detail}
          settingsEnvironmentId={unavailable.opensHermesSettings && props.environmentId}
        />
      ) : conversation === null ? (
        <Unavailable
          title="Conversation not found"
          detail="Hermes has no conversation under this key. Switch to pick another."
        />
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-2 p-3">
            {result.truncated ? (
              <p className="text-center text-2xs text-muted-foreground">
                Showing the newest {result.messages.length} messages
              </p>
            ) : null}
            {items.map((item) => (
              <TranscriptItem key={itemKey(item)} item={item} />
            ))}
            <div ref={bottomRef} className="h-px" />
          </div>
        </ScrollArea>
      )}
      <footer className="border-t border-border/60 px-3 py-1.5 text-center text-2xs text-muted-foreground">
        Read-only. Reply in{" "}
        {conversation === null ? "the chat" : hermesChatPlatformLabel(conversation.platform)}
      </footer>
    </div>
  );
}

function itemKey(item: HermesChatTranscriptItem): string {
  return item.kind === "message" ? `message:${item.message.id}` : item.id;
}

function TranscriptItem({ item }: { readonly item: HermesChatTranscriptItem }) {
  switch (item.kind) {
    case "session":
      return (
        <p className="py-1 text-center text-2xs text-muted-foreground">
          New Hermes session · {formatHermesChatTime(item.timestamp)}
        </p>
      );
    case "tools":
      return <ToolRun item={item} />;
    case "message":
      return <MessageBubble message={item.message} />;
  }
}

function ToolRun({
  item,
}: {
  readonly item: Extract<HermesChatTranscriptItem, { kind: "tools" }>;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="text-2xs text-muted-foreground">
      <button
        type="button"
        aria-expanded={expanded}
        className="flex items-center gap-1 rounded px-1 hover:text-foreground"
        onClick={() => setExpanded((value) => !value)}
      >
        <ChevronRightIcon className={expanded ? "size-3 shrink-0 rotate-90" : "size-3 shrink-0"} />
        {describeHermesChatTools(item)}
      </button>
      {expanded ? (
        <ul className="mt-0.5 flex flex-col gap-0.5 border-l border-border/60 pl-3 font-mono">
          {item.messages.map((message) => (
            <li key={message.id} className="truncate">
              {message.text}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function MessageBubble({ message }: { readonly message: HermesChatMessage }) {
  const fromUser = message.role === "user";
  return (
    <div className={fromUser ? "flex flex-col items-end" : "flex flex-col items-start"}>
      <div
        className={
          fromUser
            ? "max-w-[85%] rounded-lg bg-secondary px-3 py-2 text-sm"
            : "max-w-full px-1 text-sm"
        }
      >
        {message.replyTo === null ? null : (
          <p className="mb-1 truncate border-l-2 border-border pl-2 text-2xs text-muted-foreground">
            {message.replyTo}
          </p>
        )}
        {fromUser ? (
          <p className="whitespace-pre-wrap break-words">{message.text}</p>
        ) : (
          <ChatMarkdown text={message.text} cwd={undefined} />
        )}
      </div>
      <span className="px-1 pt-0.5 text-2xs text-muted-foreground tabular-nums">
        {formatHermesChatTime(message.timestamp)}
      </span>
    </div>
  );
}
