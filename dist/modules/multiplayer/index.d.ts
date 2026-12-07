import type { MCPToolDefinition, MCPToolResult, PluginModule } from '../../types.js';
import { type AgentBridgeDeps } from './agent-bridge.js';
import type { AgentStatus, CompassContextPayload, HostRoomInfo, PendingPrompt, RoomMessage, WorkspaceDiffSnapshot } from './types.js';
export interface MultiplayerModuleOptions {
    getCompassContext?: (workspacePath: string) => Promise<CompassContextPayload>;
    agentBridgeDeps?: AgentBridgeDeps;
    defaultGuestPort?: number;
}
export interface StartMultiplayerSessionOptions {
    workspacePath?: string;
    conversationId?: string;
    hostName?: string;
    requireHostApproval?: boolean;
    allowViewerChat?: boolean;
    passcode?: string;
    port?: number;
}
export declare class MultiplayerModule implements PluginModule {
    readonly id = "multiplayer";
    readonly name = "Multiplayer Coding";
    readonly description = "Freebuff-style real-time collaborative AI coding sessions with isolated Guest HTTP/WebSocket server, RBAC, Host prompt approval, live Git diffs, and optional free tunnel sharing.";
    private readonly tools;
    private readonly toolHandler;
    private readonly getCompassContextProvider;
    private readonly agentBridgeDeps?;
    private readonly defaultGuestPort;
    private roomService;
    private guestServer;
    private workspaceReader;
    private agentBridge;
    private tunnelManager;
    private shutdownHooked;
    constructor(options?: MultiplayerModuleOptions);
    getTools(): MCPToolDefinition[];
    handleToolCall(toolName: string, args: Record<string, any>): Promise<MCPToolResult>;
    startSession(opts?: StartMultiplayerSessionOptions): Promise<HostRoomInfo>;
    stopSession(reason?: string): Promise<void>;
    getHostStatus(): HostRoomInfo;
    getMessagesSnapshot(limit?: number, includePending?: boolean): {
        active: boolean;
        messages: RoomMessage[];
        pendingPrompts?: PendingPrompt[];
    };
    postAgentUpdate(message: string, agentStatus?: AgentStatus): RoomMessage;
    getCurrentDiff(): Promise<WorkspaceDiffSnapshot>;
    handleHttpRequest(url: URL, req: any, res: any): Promise<boolean>;
    private ensureShutdownHooks;
}
