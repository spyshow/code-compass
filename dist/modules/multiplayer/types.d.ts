export type ParticipantRole = 'host' | 'editor' | 'viewer';
export type MessageKind = 'chat' | 'prompt' | 'agent' | 'system' | 'context';
export type AgentBridgeMode = 'antigravity' | 'gemini' | 'mcp';
export type AgentStatus = 'idle' | 'thinking';
export interface Participant {
    id: string;
    displayName: string;
    role: ParticipantRole;
    connected: boolean;
    joinedAt: string;
    lastSeenAt: string;
    typing: boolean;
}
export interface AttachedContextRef {
    source: 'prompt' | 'roadmap' | 'ideation';
    id: string;
    title: string;
    summary: string;
}
export interface RoomMessage {
    id: string;
    kind: MessageKind;
    authorId: string;
    authorName: string;
    authorRole: ParticipantRole;
    content: string;
    attachments?: AttachedContextRef[];
    createdAt: string;
}
export interface PendingPrompt {
    id: string;
    authorId: string;
    authorName: string;
    prompt: string;
    attachments?: AttachedContextRef[];
    createdAt: string;
    status: 'pending' | 'approved' | 'rejected';
}
export interface RoomSettings {
    requireHostApproval: boolean;
    allowViewerChat: boolean;
    maxParticipants: number;
    hasPasscode?: boolean;
}
export interface DiffFileEntry {
    path: string;
    status: string;
    diff: string;
}
export interface WorkspaceDiffSnapshot {
    isGitRepo: boolean;
    branch?: string;
    hash: string;
    files: DiffFileEntry[];
    updatedAt: string;
}
export interface WorkspaceTreeEntry {
    name: string;
    path: string;
    type: 'file' | 'directory';
    size?: number;
}
export interface SafeFileContent {
    path: string;
    content: string;
    size: number;
    lines: number;
}
export interface TunnelInfo {
    mode: 'none' | 'cloudflared' | 'custom';
    status: 'stopped' | 'starting' | 'active' | 'error';
    publicUrl?: string;
    lanUrl?: string;
    localUrl?: string;
    error?: string;
}
export type SlashCommandKind = 'skill' | 'agency' | 'workflow' | 'prompt' | 'action';
export interface SlashCommandItem {
    command: string;
    label: string;
    kind: SlashCommandKind;
    description: string;
    template?: string;
    argHint?: string;
}
export interface CompassContextPayload {
    prompts: Array<{
        id: string;
        title: string;
        category: string;
        description: string;
        template: string;
    }>;
    roadmapFeatures: Array<{
        id: string;
        title: string;
        priority: string;
        status: string;
        description: string;
    }>;
    ideationFindings: Array<{
        id: string;
        pillar: string;
        title: string;
        severity?: string;
        description: string;
    }>;
    slashCommands?: SlashCommandItem[];
}
export interface RoomSnapshot {
    roomId: string;
    active: boolean;
    workspacePath: string;
    workspaceName: string;
    settings: RoomSettings;
    participants: Participant[];
    messages: RoomMessage[];
    pendingPrompts: PendingPrompt[];
    agentStatus: AgentStatus;
    agentMode: AgentBridgeMode;
    diffSummary: WorkspaceDiffSnapshot;
    tunnel: TunnelInfo;
}
export interface HostRoomInfo {
    active: boolean;
    roomId: string;
    workspacePath: string;
    guestPort: number | null;
    editToken: string;
    viewToken: string;
    hostSessionToken: string;
    editInviteUrl?: string;
    viewInviteUrl?: string;
    lanEditUrl?: string;
    lanViewUrl?: string;
    publicEditUrl?: string;
    publicViewUrl?: string;
    guestWsUrl?: string;
    snapshot: RoomSnapshot;
}
export interface PersistedRoomSession {
    roomId: string;
    workspacePath: string;
    createdAt: string;
    updatedAt: string;
    settings: RoomSettings;
    messages: RoomMessage[];
}
export type WsServerEvent = {
    type: 'room:snapshot';
    payload: RoomSnapshot;
} | {
    type: 'presence:update';
    payload: {
        participants: Participant[];
    };
} | {
    type: 'message:new';
    payload: {
        message: RoomMessage;
    };
} | {
    type: 'prompt:queued';
    payload: {
        pending: PendingPrompt;
    };
} | {
    type: 'prompt:resolved';
    payload: {
        promptId: string;
        status: 'approved' | 'rejected';
        reason?: string;
    };
} | {
    type: 'agent:status';
    payload: {
        status: AgentStatus;
        mode: AgentBridgeMode;
    };
} | {
    type: 'agent:output';
    payload: {
        message: RoomMessage;
    };
} | {
    type: 'workspace:diff_updated';
    payload: WorkspaceDiffSnapshot;
} | {
    type: 'role:changed';
    payload: {
        participantId: string;
        role: ParticipantRole;
    };
} | {
    type: 'room:closed';
    payload: {
        reason: string;
    };
} | {
    type: 'error';
    payload: {
        code: string;
        message: string;
    };
};
export type WsClientEvent = {
    type: 'chat:send';
    payload: {
        content: string;
        attachments?: AttachedContextRef[];
    };
} | {
    type: 'prompt:submit';
    payload: {
        prompt: string;
        attachments?: AttachedContextRef[];
    };
} | {
    type: 'context:attach';
    payload: {
        attachment: AttachedContextRef;
        note?: string;
    };
} | {
    type: 'typing:state';
    payload: {
        typing: boolean;
    };
};
