import type { AgentBridgeMode, AgentStatus, AttachedContextRef, RoomMessage } from './types.js';
export interface AgentBridgeDeps {
    execAgentApi?: (args: string[], projectId?: string) => Promise<any>;
    isAgentAvailable?: () => boolean;
    generateText?: (sys: string, prompt: string) => Promise<string>;
    isGeminiConfigured?: () => boolean;
    resolveProjectId?: (conversationId: string) => Promise<string | undefined>;
    transcriptBaseDir?: string;
    tailIntervalMs?: number;
    tailTimeoutMs?: number;
    activityStaleMs?: number;
}
export interface DispatchPromptInput {
    authorName: string;
    prompt: string;
    attachments?: AttachedContextRef[];
    recentMessages: RoomMessage[];
    workspaceName: string;
    onStatus: (status: AgentStatus, mode: AgentBridgeMode) => void;
    onOutput: (text: string, isSystem?: boolean) => void;
}
/**
 * 3-Tier AI Agent Bridge for Code Compass Multiplayer Rooms:
 * 1. Antigravity live conversation via `agentapi send-message` + `transcript.jsonl` tailing
 * 2. Gemini REST API fallback via `generateText`
 * 3. MCP-queued fallback for external connected agents
 */
export declare class AgentBridge {
    private readonly deps;
    private conversationId?;
    private activeTailTimer;
    private activityMonitorTimer;
    private tailGeneration;
    constructor(deps?: AgentBridgeDeps, initialConversationId?: string);
    setConversationId(conversationId?: string): void;
    getConversationId(): string | undefined;
    detectMode(): AgentBridgeMode;
    formatPromptForAgent(authorName: string, prompt: string, attachments?: AttachedContextRef[]): string;
    dispatchPrompt(input: DispatchPromptInput): Promise<AgentBridgeMode>;
    private dispatchAntigravity;
    private startTailing;
    private dispatchGemini;
    /**
     * Passively monitors the linked Antigravity conversation's `transcript.jsonl`
     * so remote guests see live `thinking` / `idle` status even when the Host chats
     * directly with the AI in Antigravity's main IDE pane.
     */
    startActivityMonitor(onStatus: (status: AgentStatus, mode: AgentBridgeMode) => void): void;
    stopActivityMonitor(): void;
    private stopTailing;
    dispose(): void;
}
