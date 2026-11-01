"use client";

import { PreviewMessage } from "@/components/message";
import { getDesktopURL } from "@/lib/sandbox/utils";
import { useScrollToBottom } from "@/lib/use-scroll-to-bottom";
import { useMediaQuery } from "@/lib/use-media-query";
import { useChat } from "@ai-sdk/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { MessageSquare, Monitor } from "lucide-react";
import { Input } from "@/components/input";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import ChatHeader from "@/components/ChatHeader";
import { PromptSuggestions } from "@/components/prompt-suggestions";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { ABORTED } from "@/lib/utils";
import VNCViewer from "@/components/VNCViewer";
import SessionSidebar from "@/components/SessionSidebar";
import DebugPanel from "@/components/DebugPanel";
import ToolCallDetails from "@/components/ToolCallDetails";
import { useEventStore } from "@/src/store/eventStore";
import { useChatStore } from "@/src/store/chatStore";
import { ComputerToolCall, ToolCall } from "@/src/types";

// Shows an error toast. Limit-style errors also offer the recorded demo,
// so a visitor who is blocked still has something to look at.
function showError(message: string, withDemoLink: boolean) {
  toast.error(message, {
    ...(withDemoLink
      ? {
          description: "You can still watch a recorded run.",
          action: {
            label: "Watch demo",
            onClick: () => window.open("/#demo", "_blank"),
          },
        }
      : {}),
    richColors: true,
    position: "top-center",
  });
}

const LIMIT_PATTERN = /limit|capacity|too many|unavailable/i;

// Must stay below the session token lifetime (9 min in lib/guard.ts)
// and the sandbox timeout (10 min in lib/sandbox/desktop.ts).
const DESKTOP_LIFETIME_MS = 8.5 * 60 * 1000;

export default function Chat() {
  const [desktopContainerRef, desktopEndRef] = useScrollToBottom();
  const [sandboxToken, setSandboxToken] = useState<string | null>(null);
  const [isInitializing, setIsInitializing] = useState(false);
  const [streamUrl, setStreamUrl] = useState<string | null>(null);
  const [sandboxId, setSandboxId] = useState<string | null>(null);
  const [selectedToolCall, setSelectedToolCall] = useState<ToolCall | null>(null);
  const [mobileTab, setMobileTab] = useState<"chat" | "desktop">("chat");

  // xl = 1280px. null on the first render, then true or false.
  const isDesktop = useMediaQuery("(min-width: 1280px)");

  // Private invite code from ?access=..., kept only for this tab.
  const accessRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const fromUrl = new URLSearchParams(window.location.search).get("access");
    if (fromUrl) {
      sessionStorage.setItem("vessel-access", fromUrl);
      // Remove it from the address bar so it doesn't end up in screenshots or shared links
      window.history.replaceState(null, "", window.location.pathname);
    }
    accessRef.current = sessionStorage.getItem("vessel-access") ?? undefined;
  }, []);

  // Selecting a tool call on a phone jumps to the Desktop tab, where the details are.
  const onToolCallSelect = useCallback((toolCall: ToolCall) => {
    setSelectedToolCall(toolCall);
    setMobileTab("desktop");
  }, []);

  const { addEvent, clearEvents } = useEventStore();
  const { sessions, activeSessionId, updateSession } = useChatStore();
  const activeSession = sessions.find((s) => s.id === activeSessionId);

  const {
    messages,
    input,
    handleInputChange,
    handleSubmit,
    status,
    stop: stopGeneration,
    append,
    setMessages,
  } = useChat({
    api: "/api/chat",
    id: activeSessionId ?? undefined,
    // All tool rounds happen inside `/api/chat` (server-side loop). Setting maxSteps > 1 makes
    // useChat POST again after each completed assistant; that second request corrupts screenshot
    // tool results in history (they get JSON-stringified) and wastes calls.
    maxSteps: 1,
    onToolCall: ({ toolCall }) => {
      addEvent({
        id: toolCall.toolCallId,
        timestamp: Date.now(),
        type: toolCall.toolName as "computer" | "bash",
        payload: toolCall.args as Record<string, unknown>,
        status: "running",
      });
    },
    onFinish: (message) => {
      message.parts?.forEach((part) => {
        if (part.type === "tool-invocation") {
          const { toolCallId, state } = part.toolInvocation;
          const endTime = Date.now();
          const event = useEventStore.getState().events.find((e) => e.id === toolCallId);
          if (event) {
            useEventStore.getState().updateEvent(toolCallId, {
              status: state === "result" ? "success" : "error",
              endTime,
              duration: endTime - event.timestamp,
            });
          }
        }
      });

      if (activeSessionId) {
        // The ref updates one render late, so add the finished message explicitly.
        const currentMessages = [
          ...messagesRef.current.filter((m) => m.id !== message.id),
          message,
        ];
        const session = useChatStore.getState().sessions.find((s) => s.id === activeSessionId);
        const isFirstExchange = currentMessages.length <= 2;
        const firstUserMsg = currentMessages.find((m) => m.role === "user");

        if (session && isFirstExchange && firstUserMsg?.content) {
          const raw =
            typeof firstUserMsg.content === "string"
              ? firstUserMsg.content.slice(0, 40)
              : "New Chat";
          const name = raw.charAt(0).toUpperCase() + raw.slice(1);
          updateSession(activeSessionId, { name, messages: currentMessages, updatedAt: Date.now() });
        } else {
          updateSession(activeSessionId, { messages: currentMessages, updatedAt: Date.now() });
        }
      }
    },
    onError: (error) => {
      console.error(error);
      const text =
        error.message && error.message.length < 200 ? error.message : "There was an error";
      showError(text, LIMIT_PATTERN.test(text));
    },
  });

  // One desktop start at a time, even if the user double-clicks.
  const deskPromise = useRef<Promise<{ id: string; token: string } | null> | null>(null);
  const expiresAtRef = useRef(0);

  const ensureDesktop = (force = false) => {
    // A desktop older than its session is gone, so start a fresh one automatically.
    const forceNew = force || Date.now() >= expiresAtRef.current;

    if (!forceNew && sandboxId && sandboxToken) {
      return Promise.resolve({ id: sandboxId, token: sandboxToken });
    }
    if (deskPromise.current) return deskPromise.current;

    deskPromise.current = (async () => {
      setIsInitializing(true);
      try {
        const res = await getDesktopURL(
          forceNew ? undefined : sandboxId ?? undefined,
          accessRef.current,
        );
        if (!res.ok) {
          showError(res.error, LIMIT_PATTERN.test(res.error));
          return null;
        }
        expiresAtRef.current = Date.now() + DESKTOP_LIFETIME_MS;
        setStreamUrl(res.streamUrl);
        setSandboxId(res.id);
        setSandboxToken(res.token);
        return { id: res.id, token: res.token };
      } finally {
        setIsInitializing(false);
        deskPromise.current = null;
      }
    })();

    return deskPromise.current;
  };

  const refreshDesktop = () => ensureDesktop(true);

  const messagesRef = useRef(messages);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  const handleSubmitWithClear = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    // The first message starts a desktop, which takes a while. Ignore repeated submits meanwhile.
    if (isInitializing) return;
    useEventStore.getState().clearEvents();
    const desk = await ensureDesktop();
    if (!desk) return;
    handleSubmit(e, { body: { sandboxId: desk.id, sandboxToken: desk.token } });
  };

  const submitPrompt = async (prompt: string) => {
    if (isInitializing) return;
    useEventStore.getState().clearEvents();
    const desk = await ensureDesktop();
    if (!desk) return;
    append(
      { role: "user", content: prompt },
      { body: { sandboxId: desk.id, sandboxToken: desk.token } },
    );
  };

  // Sync messages when active session changes
  useEffect(() => {
    if (activeSession) {
      setMessages(activeSession.messages);
    } else {
      setMessages([]);
    }
    clearEvents();
  }, [activeSessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  const stop = () => {
    stopGeneration();
    const lastMessage = messages.at(-1);
    const lastMessageLastPart = lastMessage?.parts.at(-1);
    if (
      lastMessage?.role === "assistant" &&
      lastMessageLastPart?.type === "tool-invocation"
    ) {
      setMessages((prev) => [
        ...prev.slice(0, -1),
        {
          ...lastMessage,
          parts: [
            ...lastMessage.parts.slice(0, -1),
            {
              ...lastMessageLastPart,
              toolInvocation: {
                ...lastMessageLastPart.toolInvocation,
                state: "result",
                result: ABORTED,
              },
            },
          ],
        },
      ]);
    }
  };

  const isLoading = status !== "ready";

  // Stop the sandbox when the tab closes, or when it is replaced by a new one.
  useEffect(() => {
    if (!sandboxId) return;
    const killDesktop = () => {
      navigator.sendBeacon(
        "/api/kill-desktop",
        new Blob([JSON.stringify({ sandboxId, token: sandboxToken })], {
          type: "application/json",
        }),
      );
    };
    const isIOS =
      /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);

    if (isIOS || isSafari) {
      window.addEventListener("pagehide", killDesktop);
      return () => {
        window.removeEventListener("pagehide", killDesktop);
        killDesktop();
      };
    } else {
      window.addEventListener("beforeunload", killDesktop);
      return () => {
        window.removeEventListener("beforeunload", killDesktop);
        killDesktop();
      };
    }
  }, [sandboxId, sandboxToken]);

  // First visit: create a session. No desktop is started until the first message.
  useEffect(() => {
    const { sessions, activeSessionId, createSession, setActiveSession } =
      useChatStore.getState();
    if (sessions.length === 0) {
      const time = new Date().toLocaleTimeString("en-US", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
      });
      createSession(`Chat ${time}`);
    } else if (!activeSessionId) {
      setActiveSession(sessions[0].id);
    }
  }, []);

  const handleDebugSelect = (event: { type: string; payload: Record<string, unknown> }) => {
    if (event.type === "computer") {
      onToolCallSelect({
        type: "computer",
        action: (event.payload.action as ComputerToolCall["action"]) ?? "screenshot",
        coordinate: event.payload.coordinate as [number, number] | undefined,
        text: event.payload.text as string | undefined,
      });
    } else if (event.type === "bash") {
      onToolCallSelect({
        type: "bash",
        command: (event.payload.command as string) ?? "",
      });
    }
  };

  // ---- Shared pieces: each is rendered in exactly one layout at a time ----

  const chatColumn = (
    <>
      <ChatHeader
        sessionName={activeSession?.name}
        status={status}
        isInitializing={isInitializing}
      />

      <div
        className="flex-1 overflow-y-auto px-4 py-4 space-y-4 min-h-0"
        ref={desktopContainerRef}
      >
        {messages.map((message, i) => (
          <PreviewMessage
            message={message}
            key={message.id}
            isLoading={isLoading}
            status={status}
            isLatestMessage={i === messages.length - 1}
            onToolCallSelect={onToolCallSelect}
          />
        ))}
        <div ref={desktopEndRef} className="pb-2" />
      </div>

      {messages.length === 0 && (
        <PromptSuggestions disabled={isInitializing} submitPrompt={submitPrompt} />
      )}

      <div className="border-t border-[#1a1a1a] bg-[#0a0a0a] p-4 shrink-0">
        <form onSubmit={handleSubmitWithClear}>
          <Input
            handleInputChange={handleInputChange}
            input={input}
            isInitializing={isInitializing}
            isLoading={isLoading}
            status={status}
            stop={stop}
          />
        </form>
      </div>

      <DebugPanel onSelectEvent={handleDebugSelect} />
    </>
  );

  const desktopPane = (detailsHeight: string) => (
    <>
      <div className="flex-1 relative min-h-0">
        {streamUrl ? (
          <VNCViewer streamUrl={streamUrl} isInitializing={isInitializing} />
        ) : (
          <div className="flex h-full items-center justify-center px-6 text-center text-sm text-[#71717a]">
            {isInitializing
              ? "Starting your desktop…"
              : "Your desktop starts when you send your first message."}
          </div>
        )}
        <Button
          onClick={refreshDesktop}
          className="absolute top-3 right-3 bg-black/60 hover:bg-[#2563eb] border border-[#1a1a1a] hover:border-[#2563eb] text-white px-3 py-1.5 rounded-md text-xs z-10 transition-all"
          disabled={isInitializing || isLoading}
          title={isLoading ? "Wait for the current run to finish" : undefined}
        >
          {isInitializing ? "Initializing..." : "New desktop"}
        </Button>
      </div>

      <div className={`${detailsHeight} border-t border-[#1a1a1a] shrink-0`}>
        <ToolCallDetails toolCall={selectedToolCall} />
      </div>
    </>
  );

  // Avoid a desktop/mobile flash and a hydration mismatch before the query resolves.
  if (isDesktop === null) {
    return <div className="h-dvh bg-black" />;
  }

  // ---- Desktop layout ----
  if (isDesktop) {
    return (
      <div className="flex h-dvh bg-black">
        <SessionSidebar />
        <div className="relative z-0 flex-1 flex">
          <ResizablePanelGroup direction="horizontal" className="h-full">
            <ResizablePanel defaultSize={35} minSize={25} className="flex flex-col bg-[#0a0a0a]">
              {chatColumn}
            </ResizablePanel>

            <ResizableHandle className="bg-[#1a1a1a] hover:bg-[#2563eb] transition-colors w-0.5" />

            <ResizablePanel defaultSize={65} minSize={40} className="flex flex-col bg-black">
              {desktopPane("h-48")}
            </ResizablePanel>
          </ResizablePanelGroup>
        </div>
      </div>
    );
  }

  // ---- Phone and tablet layout: Chat | Desktop tabs ----
  const tabClass = (active: boolean) =>
    `flex flex-1 items-center justify-center gap-2 py-2.5 text-sm font-medium transition-colors border-b-2 focus-visible:outline-2 focus-visible:outline-[#2563eb] ${
      active
        ? "border-[#2563eb] text-white"
        : "border-transparent text-[#71717a] hover:text-white"
    }`;

  return (
    <div className="flex h-dvh bg-black">
      <SessionSidebar />

      <div className="flex min-w-0 flex-1 flex-col bg-[#0a0a0a]">
        <div
          role="tablist"
          aria-label="Chat or desktop"
          className="flex shrink-0 border-b border-[#1a1a1a]"
        >
          <button
            type="button"
            role="tab"
            id="tab-chat"
            aria-selected={mobileTab === "chat"}
            aria-controls="panel-chat"
            onClick={() => setMobileTab("chat")}
            className={tabClass(mobileTab === "chat")}
          >
            <MessageSquare className="size-4" aria-hidden />
            Chat
          </button>
          <button
            type="button"
            role="tab"
            id="tab-desktop"
            aria-selected={mobileTab === "desktop"}
            aria-controls="panel-desktop"
            onClick={() => setMobileTab("desktop")}
            className={tabClass(mobileTab === "desktop")}
          >
            <Monitor className="size-4" aria-hidden />
            Desktop
            {isLoading && mobileTab !== "desktop" && (
              <span
                className="size-2 rounded-full bg-[#2563eb] animate-pulse"
                aria-label="The agent is working"
              />
            )}
          </button>
        </div>

        <div
          role="tabpanel"
          id="panel-chat"
          aria-labelledby="tab-chat"
          className={mobileTab === "chat" ? "flex min-h-0 flex-1 flex-col" : "hidden"}
        >
          {chatColumn}
        </div>

        {/* Hidden, not unmounted, so the VNC connection survives tab switches. */}
        <div
          role="tabpanel"
          id="panel-desktop"
          aria-labelledby="tab-desktop"
          className={mobileTab === "desktop" ? "flex min-h-0 flex-1 flex-col bg-black" : "hidden"}
        >
          {desktopPane("h-40")}
        </div>
      </div>
    </div>
  );
}