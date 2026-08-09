import { Editor, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { AgentManager } from "../src/agent-manager.js";
import type { AgentRecord } from "../src/types.js";
import { getDisplayName } from "../src/ui/agent-widget.js";
import { FleetList, type FleetUICtx, formatFleetElapsed, formatFleetTokens } from "../src/ui/fleet-list.js";

// ---- Key sequences (see node_modules/@earendil-works/pi-tui/dist/keys.js) ----
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const ESC = "\x1b";
const ENTER = "\r";
// Kitty-protocol key-RELEASE for ↓ (event type 3) — listeners receive these too.
const DOWN_RELEASE = "\x1b[1;1:3B";

const theme = { fg: (c: string, s: string) => `<${c}>${s}</${c}>`, bold: (s: string) => `*${s}*` };

/** A no-op session so a record is "openable" by default (the list hides session-less agents). */
const FAKE_SESSION = { subscribe: () => () => {}, messages: [] };

function makeRecord(over: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: "a1",
    name: "mock-otter",
    type: "general-purpose",
    description: "Sleep then report 1",
    status: "running",
    toolUses: 0,
    startedAt: Date.now(),
    session: FAKE_SESSION as any,
    lifetimeUsage: { input: 13100, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    ...over,
  } as AgentRecord;
}

/** Fake manager exposing only what FleetList touches. */
function fakeManager(agents: AgentRecord[]): AgentManager {
  return {
    listAgents: () => agents,
    getRecord: (id: string) => agents.find((a) => a.id === id),
    abort: () => true,
    steer: vi.fn(() => true),
    setViewingAgent: vi.fn(),
    confirmClose: vi.fn(),
    resume: vi.fn(async () => {}),
  } as unknown as AgentManager;
}

interface Harness {
  fleet: FleetList;
  ui: FleetUICtx;
  manager: AgentManager;
  /** Feed a key to the registered input handler; returns the consume result. */
  press: (data: string) => { consume?: boolean } | undefined;
  /** Render the currently-registered below-editor widget at the given width. */
  render: (width?: number) => string[];
  setEditorText: (t: string) => void;
  /** The session currently pointed at by setRenderedSession (undefined = main). */
  renderedSession: () => unknown;
  /** All setRenderedSession args in call order. */
  renderCalls: () => unknown[];
  /** True once any agent session has been presented. */
  presented: () => boolean;
  /** The fake `tui` handed to the widget factory; tests set `focusedComponent` on it. */
  widgetTui: { requestRender(): void; focusedComponent?: unknown };
}

function harness(agents: AgentRecord[]): Harness {
  let inputHandler: ((data: string) => { consume?: boolean } | undefined) | undefined;
  let widgetFactory: ((tui: any, theme: any) => { render(w: number): string[] }) | undefined;
  let editorText = "";
  let renderedSession: unknown;
  let renderCalls: Array<unknown> = [];
  const fakeTui = {
    requestRender: () => {},
    terminal: { columns: 120, rows: 40 },
  };

  const ui: FleetUICtx = {
    setWidget: (_key, content) => { widgetFactory = content as any; },
    onTerminalInput: (h) => { inputHandler = h; return () => { inputHandler = undefined; }; },
    getEditorText: () => editorText,
    notify: () => {},
    setRenderedSession: (session) => {
      renderedSession = session;
      renderCalls.push(session);
      return Promise.resolve();
    },
  };

  const manager = fakeManager(agents);
  const fleet = new FleetList(manager, new Map());
  fleet.setUICtx(ui);
  fleet.update();

  return {
    fleet,
    ui,
    manager,
    press: (data) => inputHandler?.(data),
    render: (width = 120) => (widgetFactory ? widgetFactory(fakeTui, theme).render(width) : []),
    setEditorText: (t) => { editorText = t; },
    /** The session currently pointed at by setRenderedSession (undefined = main). */
    renderedSession: () => renderedSession,
    /** All setRenderedSession args in call order. */
    renderCalls: () => renderCalls,
    /** True once any agent session has been presented. */
    presented: () => renderCalls.some((s) => s !== undefined),
    widgetTui: fakeTui,
  };
}

describe("formatFleetElapsed", () => {
  it("renders integer seconds (no decimal, no suffix)", () => {
    expect(formatFleetElapsed(0)).toBe("0s");
    expect(formatFleetElapsed(11_000)).toBe("11s");
    expect(formatFleetElapsed(11_400)).toBe("11s");
    expect(formatFleetElapsed(11_600)).toBe("12s");
  });
  it("floors negatives to 0s", () => {
    expect(formatFleetElapsed(-500)).toBe("0s");
  });
});

describe("formatFleetTokens", () => {
  it("prefixes a down-arrow and uses plural 'tokens'", () => {
    expect(formatFleetTokens(13_100)).toBe("↓ 13.1k tokens");
    expect(formatFleetTokens(950)).toBe("↓ 950 tokens");
    expect(formatFleetTokens(1_200_000)).toBe("↓ 1.2M tokens");
  });
});

describe("FleetList navigation", () => {
  it("does not register a widget when there are no agents", () => {
    const h = harness([]);
    expect(h.render()).toEqual([]);
  });

  it("activates on ↓ at an empty prompt, consuming the key", () => {
    const h = harness([makeRecord()]);
    const res = h.press(DOWN);
    expect(res).toEqual({ consume: true });
    // main selected, list active → nav hint shown
    expect(h.render().some(l => l.includes("enter switch"))).toBe(true);
  });

  it("also activates on ← (matches the '←/↓ agents' hint)", () => {
    const h = harness([makeRecord()]);
    expect(h.press(LEFT)).toEqual({ consume: true });
  });

  it("does NOT activate when the prompt is non-empty (typing is preserved)", () => {
    const h = harness([makeRecord()]);
    h.setEditorText("hello");
    expect(h.press(DOWN)).toBeUndefined();
  });

  it("ignores key-release events so one tap moves exactly one row", () => {
    const h = harness([
      makeRecord({ id: "a1", description: "one" }),
      makeRecord({ id: "a2", description: "two" }),
    ]);
    h.press(DOWN);          // activate → selection on main (idx 0)
    h.press(DOWN_RELEASE);  // release half of the SAME tap — must be a no-op
    expect(h.render().find(l => l.includes("main"))).toContain("●");
    h.press(DOWN);          // a real second tap → first agent
    h.press(DOWN_RELEASE);
    expect(h.render().find(l => l.includes("one"))).toContain("●");
    expect(h.render().find(l => l.includes("two"))).toContain("○");
  });

  it("moves selection down/up and clamps at the ends", () => {
    const agents = [
      makeRecord({ id: "a1", description: "one" }),
      makeRecord({ id: "a2", description: "two" }),
    ];
    const h = harness(agents);
    h.press(DOWN); // activate → index 0 (main)
    h.press(DOWN); // → 1 (a1)
    expect(h.render().find(l => l.includes("one"))).toContain("●");
    h.press(DOWN); // → 2 (a2)
    h.press(DOWN); // clamp at 2
    expect(h.render().find(l => l.includes("two"))).toContain("●");
    expect(h.render().find(l => l.includes("one"))).toContain("○");
  });

  it("↑ above 'main' deactivates (returns to the prompt)", () => {
    const h = harness([makeRecord()]);
    h.press(DOWN); // activate, index 0
    expect(h.press(UP)).toEqual({ consume: true });
    // back to inactive hint
    expect(h.render().some(l => l.includes("←/↓ agents"))).toBe(true);
  });

  it("Esc deactivates", () => {
    const h = harness([makeRecord()]);
    h.press(DOWN);
    expect(h.press(ESC)).toEqual({ consume: true });
    expect(h.render().some(l => l.includes("←/↓ agents"))).toBe(true);
  });

  it("passes non-nav keys through and cancels navigation", () => {
    const h = harness([makeRecord()]);
    h.press(DOWN);
    expect(h.press(RIGHT)).toBeUndefined();
    expect(h.render().some(l => l.includes("←/↓ agents"))).toBe(true);
  });

  it("ignores all input while disabled and hides the widget", () => {
    const h = harness([makeRecord()]);
    h.fleet.setEnabled(false);
    expect(h.press(DOWN)).toBeUndefined();
    expect(h.render()).toEqual([]);
  });

  it("re-arms the refresh timer when the list is re-shown (toggle off→on)", () => {
    vi.useFakeTimers();
    try {
      const agents = [makeRecord({ id: "a1" })];
      const listAgents = vi.fn(() => agents);
      const manager = { listAgents, abort: () => true } as unknown as AgentManager;
      const fleet = new FleetList(manager, new Map());
      fleet.setUICtx({
        setWidget: () => {}, onTerminalInput: () => () => {}, getEditorText: () => "",
        notify: () => {}, setRenderedSession: () => Promise.resolve(),
      });
      fleet.update();          // shows list, arms the timer
      fleet.setEnabled(false); // hides, clears the timer
      fleet.setEnabled(true);  // re-shows — must re-arm the timer
      const before = listAgents.mock.calls.length;
      vi.advanceTimersByTime(250); // a tick should fire and re-read the roster
      expect(listAgents.mock.calls.length).toBeGreaterThan(before);
      fleet.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("FleetList vs other focused components (#123)", () => {
  // pi dispatches terminal input to extension listeners BEFORE the focused
  // component (pi-tui TUI.handleInput), and ctx.ui.select/confirm/input swap
  // the prompt editor out of the editor container while getEditorText() still
  // reads the detached (empty) editor. So while another component owns the
  // keyboard — another extension's selector (rpiv-ask-user-question), pi's own
  // menus, our /agents settings — the list must not consume its keys.

  /** A minimal real Editor — what pi focuses at the prompt (CustomEditor extends it). */
  function realEditor(): Editor {
    const fakeTui = { requestRender: () => {} };
    const theme = { borderColor: (s: string) => s, selectList: {} };
    return new Editor(fakeTui as any, theme as any);
  }

  /** Hand the fleet list its `tui` (happens on first widget render in pi) with the given focus. */
  function focusInHarness(h: Harness, focused: unknown): void {
    h.widgetTui.focusedComponent = focused;
    h.render();
  }

  it("does not steal ↓ from a focused selector (activation)", () => {
    const h = harness([makeRecord()]);
    focusInHarness(h, { kind: "selector" }); // e.g. ExtensionSelectorComponent
    expect(h.press(DOWN)).toBeUndefined(); // must flow through to the selector
  });

  it("does not steal navigation keys from a selector opened while the list was active", () => {
    const h = harness([makeRecord()]);
    focusInHarness(h, realEditor());
    expect(h.press(DOWN)).toEqual({ consume: true }); // activate at the prompt
    focusInHarness(h, { kind: "selector" });          // a dialog takes focus
    expect(h.press(DOWN)).toBeUndefined();
    expect(h.press(ENTER)).toBeUndefined();
    expect(h.press(ESC)).toBeUndefined();
    // and the list dropped back to its inactive hint
    expect(h.render().some(l => l.includes("←/↓ agents"))).toBe(true);
  });

  it("still activates when the prompt editor has focus", () => {
    const h = harness([makeRecord()]);
    focusInHarness(h, realEditor());
    expect(h.press(DOWN)).toEqual({ consume: true });
  });

  it("assumes the editor when focus is unknowable (no tui yet / nothing focused)", () => {
    const h = harness([makeRecord()]);
    // No render yet → the list has never seen a tui: activation must still work.
    expect(h.press(DOWN)).toEqual({ consume: true });
  });
});

describe("FleetList rendering", () => {
  it("renders main + agent rows with markers, name, status icon, description and right-aligned stats", () => {
    const h = harness([makeRecord({ description: "Sleep then report 1" })]);
    const lines = h.render(200);
    // hint + blank + main + one agent
    expect(lines[0]).toContain("←/↓ agents");
    expect(lines.find(l => l.includes("main"))).toContain("●"); // main selected by default
    const agentLine = lines.find(l => l.includes("Sleep then report 1"))!;
    expect(agentLine).toContain("○"); // unselected row marker
    // Running status is a braille spinner glyph, not the selection bullet `●`.
    expect(agentLine).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
    expect(agentLine).not.toMatch(/○ ●/); // no selected-style bullet as status
    expect(agentLine).toContain("mock-otter"); // agent name
    expect(agentLine).toContain(getDisplayName("general-purpose"));
    expect(agentLine).toContain("↓ 13.1k tokens");
    expect(agentLine).toMatch(/\d+s · ↓/); // "<seconds>s · ↓ ..." (timing-agnostic)
  });

  it("orders agents newest-launched first (top)", () => {
    const agents = [
      makeRecord({ id: "old", description: "oldest", startedAt: 1000 }),
      makeRecord({ id: "new", description: "newest", startedAt: 2000 }),
    ];
    const lines = harness(agents).render();
    const oldIdx = lines.findIndex(l => l.includes("oldest"));
    const newIdx = lines.findIndex(l => l.includes("newest"));
    expect(newIdx).toBeGreaterThanOrEqual(0);
    expect(newIdx).toBeLessThan(oldIdx); // newest sits above the earlier one
  });

  it("hides agents that have no session yet (pending)", () => {
    const agents = [
      makeRecord({ id: "live", description: "running one" }),
      makeRecord({ id: "pending", description: "queued one", status: "queued", session: undefined }),
    ];
    const lines = harness(agents).render();
    expect(lines.some(l => l.includes("running one"))).toBe(true);
    expect(lines.some(l => l.includes("queued one"))).toBe(false);
  });

  it("collapses overflow into a '↓ N more' indicator", () => {
    const agents = Array.from({ length: 8 }, (_, i) =>
      makeRecord({ id: `a${i}`, description: `report ${i}` }));
    const h = harness(agents);
    const lines = h.render(120);
    // 8 agents, cap 5 visible → "↓ 3 more"
    expect(lines.some(l => l.includes("↓ 3 more"))).toBe(true);
  });

  it("never emits a line wider than the terminal (guards wrap-induced flicker)", () => {
    const agents = Array.from({ length: 8 }, (_, i) =>
      makeRecord({ id: `a${i}`, description: `a very long agent description number ${i} that keeps going` }));
    const h = harness(agents);
    for (const w of [4, 8, 12, 20, 40, 80, 200]) {
      for (const line of h.render(w)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(w);
      }
    }
  });

  it("windows the visible agents so the selection stays on screen", () => {
    const agents = Array.from({ length: 8 }, (_, i) =>
      makeRecord({ id: `a${i}`, description: `report ${i}` }));
    const h = harness(agents);
    h.press(DOWN); // activate (main)
    // step down to the last agent (8 agents → roster index 8)
    for (let i = 0; i < 8; i++) h.press(DOWN);
    const lines = h.render(120);
    expect(lines.find(l => l.includes("report 7"))).toContain("●");
    expect(lines.some(l => l.includes("↑"))).toBe(true); // hidden-above indicator
  });
});

describe("FleetList presentation lifecycle", () => {
  it("Enter on 'main' restores main without leaving nav focus", () => {
    const h = harness([makeRecord()]);
    h.press(DOWN); // active, index 0 (main)
    h.press(ENTER);
    expect(h.presented()).toBe(false); // never presented an agent
    // Still in fleet nav — border hint stays active 
    expect(h.render().some(l => l.includes("enter switch"))).toBe(true);
  });

  it("Enter on an agent presents that agent's session and marks it viewed", () => {
    const session = { id: "sess-live" } as any;
    const agents = [makeRecord({ id: "live", description: "the one", session })];
    const h = harness(agents);
    h.press(DOWN);  // activate (main)
    h.press(DOWN);  // → the agent
    h.press(ENTER); // present it

    expect(h.renderedSession()).toBe(session);
    expect(h.manager.setViewingAgent).toHaveBeenCalledWith("live");
    // Selection stays in the fleet bar so the next ↑/↓ continues from here.
    expect(h.render().some(l => l.includes("enter switch"))).toBe(true);
    expect(h.render().find(l => l.includes("the one"))).toContain("●");
  });

  it("keeps nav focus after Enter so arrows switch without re-activating", () => {
    const sa = { id: "sess-a" } as any;
    const sb = { id: "sess-b" } as any;
    const agents = [
      makeRecord({ id: "a", description: "first", session: sa, startedAt: 2000 }),
      makeRecord({ id: "b", description: "second", session: sb, startedAt: 1000 }),
    ];
    const h = harness(agents);
    h.press(DOWN);  // activate (main)
    h.press(DOWN);  // → a
    h.press(ENTER); // present a — stay in nav
    expect(h.renderedSession()).toBe(sa);
    // Direct ↓ (no re-activate) moves to b; Enter switches the view.
    expect(h.press(DOWN)).toEqual({ consume: true });
    h.press(ENTER);
    expect(h.renderedSession()).toBe(sb);
    expect(h.manager.setViewingAgent).toHaveBeenLastCalledWith("b");
  });

  it("inactive marker tracks the presented agent after nav exits", () => {
    const sa = { id: "sess-a" } as any;
    const sb = { id: "sess-b" } as any;
    const agents = [
      makeRecord({ id: "a", description: "first", session: sa, startedAt: 2000 }),
      makeRecord({ id: "b", description: "second", session: sb, startedAt: 1000 }),
    ];
    const h = harness(agents);
    h.press(DOWN);  // activate (main)
    h.press(DOWN);  // → a
    h.press(ENTER); // present a — nav stays active on a
    // Arrow up to main, then up-past-main to leave nav: the cursor is now on
    // main, but the user is still viewing a. The inactive ● must stay on a.
    h.press(UP);    // → main (index 0)
    h.press(UP);    // up-past-main → deactivate
    expect(h.render().some(l => l.includes("←/↓ agents"))).toBe(true); // inactive
    expect(h.render().find(l => l.includes("first"))).toContain("●");
    expect(h.render().find(l => l.includes("main"))).toContain("○");
  });

  it("re-activating nav resumes at the presented agent, not main", () => {
    const sa = { id: "sess-a" } as any;
    const agents = [makeRecord({ id: "a", description: "first", session: sa, startedAt: 2000 })];
    const h = harness(agents);
    h.press(DOWN); h.press(DOWN); h.press(ENTER); // present a (active, idx 1)
    h.press(ESC);    // deactivate — inactive ● on a
    h.press(DOWN);   // re-activate
    expect(h.render().some(l => l.includes("enter switch"))).toBe(true); // active again
    expect(h.render().find(l => l.includes("first"))).toContain("●");
    expect(h.render().find(l => l.includes("main"))).toContain("○");
  });

  it("presenting via the /agents menu moves the inactive marker to that agent", () => {
    const sa = { id: "sess-a" } as any;
    const agents = [makeRecord({ id: "a", description: "first", session: sa, startedAt: 2000 })];
    const h = harness(agents);
    h.fleet.presentAgent(agents[0]); // menu path — never activates nav
    expect(h.renderedSession()).toBe(sa);
    expect(h.render().find(l => l.includes("first"))).toContain("●");
    expect(h.render().find(l => l.includes("main"))).toContain("○");
  });

  it("returns to the main session when 'main' is selected", () => {
    const session = { id: "sess-live" } as any;
    const agents = [makeRecord({ id: "live", description: "the one", session })];
    const h = harness(agents);
    h.press(DOWN);  // activate (main)
    h.press(DOWN);  // → the agent
    h.press(ENTER); // present it
    expect(h.renderedSession()).toBe(session);

    h.press(UP);    // still active → move selection to main
    h.press(ENTER); // restore
    expect(h.renderedSession()).toBeUndefined();       // back to main session
    expect(h.manager.setViewingAgent).toHaveBeenLastCalledWith(undefined);
    expect(h.render().some(l => l.includes("enter switch"))).toBe(true); // still in nav
  });

  it("finalizes a closing agent's pending-close when returning to main", () => {
    const session = { id: "sess-c" } as any;
    const agents = [makeRecord({ id: "c", description: "winding down", status: "running", session })];
    const h = harness(agents);
    h.press(DOWN); h.press(DOWN); h.press(ENTER); // present c (nav stays active)
    // c is closed while viewed → pending-close.
    agents[0] = makeRecord({ id: "c", description: "winding down", status: "stopped", closing: true, session });
    h.press(UP); h.press(ENTER);   // still active → main → restore
    expect(h.manager.confirmClose).toHaveBeenCalledWith("c");
    expect(h.renderedSession()).toBeUndefined();
  });

  it("switching from a closing agent to another finalizes the first's pending-close", () => {
    const sa = { id: "sess-a" } as any;
    const sb = { id: "sess-b" } as any;
    // a is newest (startedAt 2000) so the roster is main, a, b (newest-first);
    // pinning startedAt keeps `a` at index 1 when it is remade as closing below.
    const agents = [
      makeRecord({ id: "a", description: "first", status: "running", session: sa, startedAt: 2000 }),
      makeRecord({ id: "b", description: "second", status: "running", session: sb, startedAt: 1000 }),
    ];
    const h = harness(agents);
    h.press(DOWN); h.press(DOWN); h.press(ENTER); // present a (roster: main, a, b)
    expect(h.renderedSession()).toBe(sa);
    // a is closed while viewed → pending-close.
    agents[0] = makeRecord({ id: "a", description: "first", status: "stopped", closing: true, session: sa, startedAt: 2000 });
    // Still active on a → one ↓ lands on b, Enter presents it.
    h.press(DOWN); h.press(ENTER);
    expect(h.manager.confirmClose).toHaveBeenCalledWith("a");
    expect(h.renderedSession()).toBe(sb);
    expect(h.manager.setViewingAgent).toHaveBeenLastCalledWith("b");
  });

  it("does NOT auto-return when the viewed agent finishes (final output stays readable)", () => {
    const session = { id: "sess-live" } as any;
    const agents = [makeRecord({ id: "live", description: "the one", session })];
    const h = harness(agents);
    h.press(DOWN); // active (main)
    h.press(DOWN); // → the agent
    h.press(ENTER); // present it
    expect(h.renderedSession()).toBe(session);
    // The agent finishes, well past the linger window...
    agents[0] = makeRecord({ id: "live", description: "the one", status: "completed", completedAt: Date.now() - 60_000, session });
    h.fleet.onAgentFinished("live");
    expect(h.renderedSession()).toBe(session);                     // still presented
    expect(h.render().some(l => l.includes("the one"))).toBe(true); // and stays listed while viewed
  });

  it("keeps ended agents listed until they are closed (no linger cutoff)", () => {
    const recent = makeRecord({ id: "r", description: "recent done", status: "completed", completedAt: Date.now() });
    expect(harness([recent]).render().some(l => l.includes("recent done"))).toBe(true);
    // An agent that ended long ago still persists — only closing removes it.
    const old = makeRecord({ id: "o", description: "old done", status: "completed", completedAt: Date.now() - 60_000 });
    expect(harness([old]).render().some(l => l.includes("old done"))).toBe(true);
  });

  it("marks a closing agent with a '· closing' tag in its row", () => {
    const closing = makeRecord({ id: "c", description: "winding down", status: "stopped", closing: true });
    const line = harness([closing]).render(200).find(l => l.includes("winding down"))!;
    expect(line).toContain("closing");
  });

  it("notifies and no-ops present when setRenderedSession is missing (older pi)", () => {
    const session = { id: "sess-x" } as any;
    const agents = [makeRecord({ id: "x", description: "no api", session })];
    const notify = vi.fn();
    let inputHandler: ((data: string) => { consume?: boolean } | undefined) | undefined;
    const manager = fakeManager(agents);
    const ui: FleetUICtx = {
      setWidget: () => {},
      onTerminalInput: (h) => { inputHandler = h; return () => { inputHandler = undefined; }; },
      getEditorText: () => "",
      notify,
      // deliberately omit setRenderedSession
    };
    const fleet = new FleetList(manager, new Map());
    fleet.setUICtx(ui);
    fleet.update();
    inputHandler?.(DOWN); // activate
    inputHandler?.(DOWN); // select agent
    inputHandler?.(ENTER); // attempt present
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("setRenderedSession"), "warning");
    // must not mark viewing — that would leave cleanup parking on a phantom presentation
    expect(manager.setViewingAgent).not.toHaveBeenCalled();
  });
});
