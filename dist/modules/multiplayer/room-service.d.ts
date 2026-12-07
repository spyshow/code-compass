import { MultiplayerStorage } from './storage.js';
import type { AgentBridgeMode, AgentStatus, AttachedContextRef, HostRoomInfo, Participant, ParticipantRole, PendingPrompt, RoomMessage, RoomSettings, RoomSnapshot, TunnelInfo, WorkspaceDiffSnapshot, WsClientEvent, WsServerEvent } from './types.js';
export declare class RoomError extends Error {
    readonly statusCode: number;
    readonly code: string;
    constructor(statusCode: number, code: string, message: string);
}
export interface DispatchPromptRequest {
    authorId: string;
    authorName: string;
    authorRole: ParticipantRole;
    prompt: string;
    attachments?: AttachedContextRef[];
}
export interface RoomServiceOptions {
    workspacePath: string;
    storage?: MultiplayerStorage;
    agentMode?: AgentBridgeMode;
    onDispatchPrompt?: (req: DispatchPromptRequest) => Promise<void> | void;
}
export interface StartRoomOptions {
    hostName?: string;
    requireHostApproval?: boolean;
    allowViewerChat?: boolean;
    passcode?: string;
    maxParticipants?: number;
}
export interface JoinRoomInput {
    inviteToken: string;
    displayName: string;
    passcode?: string;
}
export interface JoinRoomResult {
    sessionToken: string;
    roomId: string;
    participantId: string;
    role: ParticipantRole;
    participant: Participant;
    snapshot: RoomSnapshot;
}
export interface KickNotification {
    participantId: string;
    sessionToken: string;
    code: number;
    reason: string;
}
/**
 * Core multiplayer room state machine managing dual invite tokens, RBAC,
 * Host Approval queuing, rate limiting, WS event fan-out, and local persistence.
 */
export declare class RoomService {
    private readonly workspacePath;
    private readonly workspaceName;
    private readonly storage;
    private readonly onDispatchPrompt?;
    private active;
    private roomId;
    private createdAt;
    private editToken;
    private viewToken;
    private passcodeHash;
    private hostId;
    private hostSessionToken;
    private settings;
    private participants;
    private sessionToParticipant;
    private participantToSession;
    private participantClientKey;
    private messages;
    private pendingPrompts;
    private agentStatus;
    private agentMode;
    private diffSummary;
    private tunnel;
    private eventListeners;
    private kickListeners;
    private failedJoins;
    private socketEventTimestamps;
    constructor(options: RoomServiceOptions);
    onEvent(cb: (event: WsServerEvent) => void): () => void;
    onKick(cb: (info: KickNotification) => void): () => void;
    isActive(): boolean;
    getWorkspacePath(): string;
    startRoom(opts?: StartRoomOptions): HostRoomInfo;
    stopRoom(reason?: string): void;
    getSnapshot(): RoomSnapshot;
    getHostInfo(guestPort?: number | null): HostRoomInfo;
    joinRoom(input: JoinRoomInput, clientKey?: string): JoinRoomResult;
    authenticateSession(sessionToken?: string | null): Participant | null;
    setParticipantConnected(sessionToken: string, connected: boolean): void;
    handleClientEvent(sessionToken: string, event: WsClientEvent): Promise<void>;
    sendHostMessage(content: string, asPrompt?: boolean, attachments?: AttachedContextRef[]): Promise<void>;
    approvePrompt(promptId: string): Promise<PendingPrompt>;
    rejectPrompt(promptId: string, reason?: string): PendingPrompt;
    updateSettings(partial: Partial<Pick<RoomSettings, 'requireHostApproval' | 'allowViewerChat'>>): RoomSettings;
    setParticipantRole(participantId: string, role: 'editor' | 'viewer'): Participant;
    kickParticipant(participantId: string, reason?: string): void;
    leaveRoom(sessionToken: string): boolean;
    private clearPendingPromptsForParticipant;
    rotateInviteTokens(): {
        editToken: string;
        viewToken: string;
    };
    updateAgentStatus(status: AgentStatus, mode?: AgentBridgeMode): void;
    postAgentUpdate(content: string, status?: AgentStatus, isSystem?: boolean): RoomMessage;
    updateDiffSummary(diff: WorkspaceDiffSnapshot): void;
    updateTunnelInfo(tunnel: TunnelInfo): void;
    getMessages(limit?: number): RoomMessage[];
    getPendingPrompts(): PendingPrompt[];
    private dispatchApprovedPrompt;
    private appendSystemMessage;
    private appendMessage;
    private pushMessage;
    private persist;
    private broadcastPresence;
    private emit;
    private recordJoinFailure;
    private enforceRateLimit;
    private sanitizeAttachments;
}
