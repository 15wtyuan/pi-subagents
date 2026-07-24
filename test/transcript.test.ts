import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../src/types.js";
import { SubagentTranscript } from "../src/ui/transcript.js";

beforeAll(() => {
  initTheme();
});

type SessionListener = (event: any) => void;

function mockSession(messages: any[] = []) {
  const listeners = new Set<SessionListener>();
  return {
    messages,
    subscribe: vi.fn((l: SessionListener) => {
      listeners.add(l);
      return () => listeners.delete(l);
    }),
    emit: (event: any) => {
      for (const l of listeners) l(event);
    },
    getToolDefinition: () => undefined,
    dispose: vi.fn(),
  };
}

function mockRecord(session: any, over: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: "t1",
    name: "brave-otter",
    type: "general-purpose",
    description: "test",
    status: "running",
    toolUses: 0,
    startedAt: Date.now(),
    session: session as AgentSession,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    ...over,
  } as AgentRecord;
}

const tui = { requestRender: vi.fn(), terminal: { columns: 100, rows: 40 } } as any;

describe("SubagentTranscript", () => {
  it("rebuilds history from session messages on bind", () => {
    const session = mockSession([
      { role: "user", content: "hello" },
      { role: "assistant", content: [{ type: "text", text: "world" }] },
    ]);
    const tr = new SubagentTranscript(tui, "/tmp");
    tr.bind(mockRecord(session));
    const lines = tr.render(100, 40);
    expect(lines.join("\n")).toContain("hello");
    expect(lines.join("\n")).toContain("world");
  });

  it("streams assistant text live via message events", () => {
    const session = mockSession([]);
    const tr = new SubagentTranscript(tui, "/tmp");
    tr.bind(mockRecord(session));

    session.emit({ type: "message_start", message: { role: "assistant", content: [] } });
    session.emit({
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text: "thinking out loud" }] },
      assistantMessageEvent: { type: "text_delta", delta: "thinking out loud" },
    });
    expect(tr.render(100, 40).join("\n")).toContain("thinking out loud");
  });

  it("tracks queued steering/followUp counts from queue_update events", () => {
    const session = mockSession([]);
    const tr = new SubagentTranscript(tui, "/tmp");
    tr.bind(mockRecord(session));
    session.emit({ type: "queue_update", steering: ["s1"], followUp: ["f1", "f2"] });
    expect(tr.pendingSteering).toBe(1);
    expect(tr.pendingFollowUp).toBe(2);
  });

  it("renders pending steering/follow-up as dim placeholders until consumed", () => {
    const session = mockSession([]);
    const theme = { fg: (_c: string, s: string) => s } as any;
    const tr = new SubagentTranscript(tui, "/tmp", theme);
    tr.bind(mockRecord(session));

    // Queue two messages — they should render as dim placeholders.
    session.emit({ type: "queue_update", steering: ["redirect here"], followUp: ["next task"] });
    const rendered = tr.render(100, 40).join("\n");
    expect(rendered).toContain("Steering: redirect here");
    expect(rendered).toContain("Follow-up: next task");

    // Message consumed (queue drains) — placeholders disappear.
    session.emit({ type: "queue_update", steering: [], followUp: [] });
    const afterRender = tr.render(100, 40).join("\n");
    expect(afterRender).not.toContain("Steering:");
    expect(afterRender).not.toContain("Follow-up:");
  });

  it("auto-follows bottom and supports scrolling up with floor/ceiling clamps", () => {
    const messages: any[] = [];
    for (let i = 0; i < 50; i++) messages.push({ role: "user", content: `line ${i}` });
    const session = mockSession(messages);
    const tr = new SubagentTranscript(tui, "/tmp");
    tr.bind(mockRecord(session));

    const height = 10;
    tr.render(100, height);
    expect(tr.atBottom).toBe(true);
    tr.scrollLines(-20);
    tr.render(100, height);
    expect(tr.atBottom).toBe(false);
    tr.scrollLines(9999);
    tr.render(100, height);
    expect(tr.atBottom).toBe(true);
    tr.scrollPages(-1);
    tr.render(100, height);
    expect(tr.atBottom).toBe(false);
  });

  it("unbind stops reacting to session events", () => {
    const session = mockSession([]);
    const tr = new SubagentTranscript(tui, "/tmp");
    tr.bind(mockRecord(session));
    tr.unbind();
    session.emit({ type: "message_start", message: { role: "assistant", content: [] } });
    session.emit({
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text: "late" }] },
      assistantMessageEvent: { type: "text_delta", delta: "late" },
    });
    expect(tr.render(100, 40).join("\n")).not.toContain("late");
  });

  it("renders an aborted assistant turn's pending tool as an error", () => {
    const session = mockSession([]);
    const tr = new SubagentTranscript(tui, "/tmp");
    tr.bind(mockRecord(session));
    session.emit({ type: "message_start", message: { role: "assistant", content: [] } });
    session.emit({
      type: "message_update",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "/x" } }],
      },
      assistantMessageEvent: { type: "text_delta", delta: "" },
    });
    session.emit({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "aborted",
        content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "/x" } }],
      },
    });
    const rendered = tr.render(100, 40).join("\n");
    expect(rendered).toContain("aborted");
  });
});
