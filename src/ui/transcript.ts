/**
 * transcript.ts — Live transcript of a subagent session, rendered with pi's
 * own chat components (AssistantMessageComponent, ToolExecutionComponent, …).
 *
 * Wiring mirrors interactive-mode.ts: history rebuild follows
 * renderSessionItems (toolResult matched to toolCall components by id);
 * live streaming follows subscribeToAgent (message_start/update/end +
 * tool_execution_start/update/end). The render output is a fixed-height
 * window over the concatenated component lines, with auto-follow at bottom.
 */

import {
  type AgentSession,
  type AgentSessionEvent,
  AssistantMessageComponent,
  BashExecutionComponent,
  BranchSummaryMessageComponent,
  CompactionSummaryMessageComponent,
  CustomMessageComponent,
  getMarkdownTheme,
  ToolExecutionComponent,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Container, type TUI, truncateToWidth } from "@earendil-works/pi-tui";
import { extractText } from "../context.js";
import type { AgentRecord } from "../types.js";

type SessionMessage = AgentSession["messages"][number];
type Truncation = Parameters<BashExecutionComponent["setComplete"]>[2];

/** Structural subset of the shared `Theme` — only the dim-color helper is needed. */
export interface TranscriptTheme {
  fg(color: "dim", text: string): string;
}

export class SubagentTranscript {
  private container = new Container();
  private pendingTools = new Map<string, ToolExecutionComponent>();
  private streamingComponent: AssistantMessageComponent | undefined;
  private unsubscribe: (() => void) | undefined;
  private scrollOffset = 0;
  private autoFollow = true;
  private lastViewportHeight = 0;
  private queuedSteering: string[] = [];
  private queuedFollowUp: string[] = [];
  private lastRecord: AgentRecord | undefined;

  constructor(
    private tui: TUI,
    private cwd: string,
    private theme?: TranscriptTheme,
  ) {}

  get atBottom(): boolean {
    return this.autoFollow;
  }

  get pendingSteering(): number {
    return this.queuedSteering.length;
  }

  get pendingFollowUp(): number {
    return this.queuedFollowUp.length;
  }

  /** Rebuild from the record's session history and subscribe for live updates. */
  bind(record: AgentRecord): void {
    this.unbind();
    this.lastRecord = record;
    this.container = new Container();
    this.pendingTools.clear();
    this.streamingComponent = undefined;
    this.scrollOffset = 0;
    this.autoFollow = true;
    this.queuedSteering = [];
    this.queuedFollowUp = [];

    const session = record.session;
    if (!session) return;

    const renderedPending = new Map<string, ToolExecutionComponent>();
    for (const message of session.messages) {
      if (message.role === "assistant") {
        this.addMessage(message);
        for (const content of message.content) {
          if (content.type !== "toolCall") continue;
          const component = this.createToolComponent(content.name, content.id, content.arguments);
          if (message.stopReason === "aborted" || message.stopReason === "error") {
            const errorMessage =
              message.stopReason === "aborted"
                ? "Operation aborted"
                : ((message as { errorMessage?: string }).errorMessage ?? "Error");
            component.updateResult({ content: [{ type: "text", text: errorMessage }], isError: true });
          } else {
            renderedPending.set(content.id, component);
          }
        }
      } else if (message.role === "toolResult") {
        const component = renderedPending.get(message.toolCallId);
        if (component) {
          // pi's toolResult message shape matches updateResult's param; cast
          // avoids importing the internal message-content union type.
          component.updateResult(message as never);
          renderedPending.delete(message.toolCallId);
        }
      } else {
        this.addMessage(message);
      }
    }
    // Tools with no result yet (still running) stay live-wired.
    for (const [id, component] of renderedPending) this.pendingTools.set(id, component);

    this.unsubscribe = session.subscribe((event: AgentSessionEvent) => this.onSessionEvent(event));
  }

  unbind(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  // ---- Live event wiring (mirrors interactive-mode subscribeToAgent) ----

  private onSessionEvent(event: AgentSessionEvent): void {
    switch (event.type) {
      case "message_start": {
        const message = event.message;
        if (message.role === "assistant") {
          this.streamingComponent = new AssistantMessageComponent(
            undefined,
            false,
            getMarkdownTheme(),
            "Thinking...",
            1,
          );
          this.container.addChild(this.streamingComponent);
          this.streamingComponent.updateContent(message);
        } else {
          this.addMessage(message);
        }
        break;
      }
      case "message_update": {
        if (this.streamingComponent && event.message.role === "assistant") {
          this.streamingComponent.updateContent(event.message);
          for (const content of event.message.content) {
            if (content.type !== "toolCall") continue;
            const existing = this.pendingTools.get(content.id);
            if (existing) existing.updateArgs(content.arguments);
            else this.createToolComponent(content.name, content.id, content.arguments);
          }
        }
        break;
      }
      case "message_end": {
        if (this.streamingComponent && event.message.role === "assistant") {
          this.streamingComponent.updateContent(event.message);
          if (event.message.stopReason === "aborted" || event.message.stopReason === "error") {
            const errorMessage =
              event.message.stopReason === "aborted"
                ? "Operation aborted"
                : ((event.message as { errorMessage?: string }).errorMessage ?? "Error");
            for (const [, component] of this.pendingTools) {
              component.updateResult({ content: [{ type: "text", text: errorMessage }], isError: true } as never);
            }
            this.pendingTools.clear();
          } else {
            for (const [, component] of this.pendingTools) component.setArgsComplete();
          }
          this.streamingComponent = undefined;
        }
        break;
      }
      case "tool_execution_start": {
        let component = this.pendingTools.get(event.toolCallId);
        if (!component) component = this.createToolComponent(event.toolName, event.toolCallId, event.args);
        component.markExecutionStarted();
        break;
      }
      case "tool_execution_update": {
        // partialResult lacks isError; cast avoids the internal result type.
        this.pendingTools
          .get(event.toolCallId)
          ?.updateResult({ ...event.partialResult, isError: false } as never, true);
        break;
      }
      case "tool_execution_end": {
        const component = this.pendingTools.get(event.toolCallId);
        if (component) {
          component.updateResult({ ...event.result, isError: event.isError } as never);
          this.pendingTools.delete(event.toolCallId);
        }
        break;
      }
      case "queue_update": {
        this.queuedSteering = [...event.steering];
        this.queuedFollowUp = [...event.followUp];
        break;
      }
      case "compaction_end": {
        // Rebuild from the compacted message list (same strategy as pi's resume render).
        if (!event.aborted && event.result) {
          const record = this.lastRecord;
          if (record) this.bind(record);
        }
        break;
      }
    }
    this.tui.requestRender();
  }

  private createToolComponent(name: string, id: string, args: unknown): ToolExecutionComponent {
    const component = new ToolExecutionComponent(
      name,
      id,
      args,
      { showImages: true },
      this.lastRecord?.session?.getToolDefinition?.(name),
      this.tui,
      this.cwd,
    );
    this.container.addChild(component);
    this.pendingTools.set(id, component);
    return component;
  }

  /** Mirror of interactive-mode's addMessageToChat branches. */
  private addMessage(message: SessionMessage): void {
    switch (message.role) {
      case "user": {
        const text = typeof message.content === "string" ? message.content : extractText(message.content);
        if (text.trim()) this.container.addChild(new UserMessageComponent(text, getMarkdownTheme(), 1));
        break;
      }
      case "assistant": {
        this.container.addChild(new AssistantMessageComponent(message, false, getMarkdownTheme(), "Thinking...", 1));
        break;
      }
      case "bashExecution": {
        const bash = message as never as {
          command: string;
          excludeFromContext?: boolean;
          output?: string;
          exitCode?: number;
          cancelled?: boolean;
          truncated?: boolean;
          fullOutputPath?: string;
        };
        const component = new BashExecutionComponent(bash.command, this.tui, bash.excludeFromContext);
        if (bash.output) component.appendOutput(bash.output);
        component.setComplete(
          bash.exitCode,
          bash.cancelled ?? false,
          bash.truncated ? ({ truncated: true } as Truncation) : undefined,
          bash.fullOutputPath,
        );
        this.container.addChild(component);
        break;
      }
      case "compactionSummary": {
        this.container.addChild(new CompactionSummaryMessageComponent(message as never, getMarkdownTheme()));
        break;
      }
      case "branchSummary": {
        this.container.addChild(new BranchSummaryMessageComponent(message as never, getMarkdownTheme()));
        break;
      }
      case "custom": {
        const custom = message as never as { customType: string; display?: boolean };
        if (custom.display) {
          const renderer = this.lastRecord?.session?.extensionRunner?.getMessageRenderer?.(custom.customType);
          this.container.addChild(new CustomMessageComponent(message as never, renderer, getMarkdownTheme()));
        }
        break;
      }
      default:
        break; // toolResult handled by caller pairing logic
    }
  }

  // ---- Viewport ----

  scrollLines(delta: number): void {
    this.scrollOffset = Math.max(0, this.scrollOffset + delta);
    this.autoFollow = false;
    this.tui.requestRender();
  }

  scrollPages(pages: number): void {
    const step = Math.max(1, this.lastViewportHeight);
    this.scrollLines(pages * step);
  }

  render(width: number, height: number): string[] {
    this.lastViewportHeight = height;
    const all = this.container.render(width);
    // Pending steering/follow-up messages append as dim placeholders, mirroring
    // the main editor's updatePendingMessagesDisplay(): they fill the window
    // between queueing a message and the agent consuming it (which fires
    // message_start(user) → a real UserMessageComponent and, in the same batch,
    // drops the text from the queue so the placeholder disappears). Without
    // these, a queued message is invisible until consumed — readers assume the
    // composer is broken.
    const combined = [...all, ...this.renderPending(width)];
    const maxScroll = Math.max(0, combined.length - height);
    if (this.autoFollow) this.scrollOffset = maxScroll;
    this.scrollOffset = Math.min(this.scrollOffset, maxScroll);
    this.autoFollow = this.scrollOffset >= maxScroll;
    const visible = combined.slice(this.scrollOffset, this.scrollOffset + height);
    while (visible.length < height) visible.push("");
    return visible;
  }

  private renderPending(width: number): string[] {
    if (!this.theme) return [];
    if (this.queuedSteering.length === 0 && this.queuedFollowUp.length === 0) return [];
    const lines: string[] = [];
    for (const message of this.queuedSteering) {
      lines.push(truncateToWidth(`  ${this.theme.fg("dim", `Steering: ${message}`)}`, width));
    }
    for (const message of this.queuedFollowUp) {
      lines.push(truncateToWidth(`  ${this.theme.fg("dim", `Follow-up: ${message}`)}`, width));
    }
    return lines;
  }
}
