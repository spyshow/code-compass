import * as crypto from 'crypto';
import * as path from 'path';
import { MultiplayerStorage } from './storage.js';
import type {
  AgentBridgeMode,
  AgentStatus,
  AttachedContextRef,
  HostRoomInfo,
  Participant,
  ParticipantRole,
  PendingPrompt,
  RoomMessage,
  RoomSettings,
  RoomSnapshot,
  TunnelInfo,
  WorkspaceDiffSnapshot,
  WsClientEvent,
  WsServerEvent
} from './types.js';

const DEFAULT_MAX_PARTICIPANTS = 10;
const MAX_JOIN_FAILURES = 5;
const JOIN_LOCKOUT_MS = 60_000;
const RATE_LIMIT_MAX_EVENTS = 10;
const RATE_LIMIT_WINDOW_MS = 5_000;
const MAX_MESSAGE_HISTORY = 500;
const MAX_TEXT_LENGTH = 8_000;

export class RoomError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'RoomError';
    this.statusCode = statusCode;
    this.code = code;
  }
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

function constantTimeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

function hashPasscode(passcode: string): string {
  return crypto.createHash('sha256').update(passcode).digest('hex');
}

/**
 * Core multiplayer room state machine managing dual invite tokens, RBAC,
 * Host Approval queuing, rate limiting, WS event fan-out, and local persistence.
 */
export class RoomService {
  private readonly workspacePath: string;
  private readonly workspaceName: string;
  private readonly storage: MultiplayerStorage;
  private readonly onDispatchPrompt?: (req: DispatchPromptRequest) => Promise<void> | void;

  private active = false;
  private roomId = '';
  private createdAt = '';
  private editToken = '';
  private viewToken = '';
  private passcodeHash: string | null = null;
  private hostId = '';
  private hostSessionToken = '';

  private settings: RoomSettings = {
    requireHostApproval: true,
    allowViewerChat: false,
    maxParticipants: DEFAULT_MAX_PARTICIPANTS,
    hasPasscode: false
  };

  private participants = new Map<string, Participant>();
  private sessionToParticipant = new Map<string, string>();
  private participantToSession = new Map<string, string>();
  private participantClientKey = new Map<string, string>();
  private messages: RoomMessage[] = [];
  private pendingPrompts = new Map<string, PendingPrompt>();
  private agentStatus: AgentStatus = 'idle';
  private agentMode: AgentBridgeMode;
  private diffSummary: WorkspaceDiffSnapshot;
  private tunnel: TunnelInfo = { mode: 'none', status: 'stopped' };

  private eventListeners = new Set<(event: WsServerEvent) => void>();
  private kickListeners = new Set<(info: KickNotification) => void>();
  private failedJoins = new Map<string, { count: number; lockedUntil: number }>();
  private socketEventTimestamps = new Map<string, number[]>();

  constructor(options: RoomServiceOptions) {
    this.workspacePath = path.resolve(options.workspacePath);
    this.workspaceName = path.basename(this.workspacePath) || 'Workspace';
    this.storage = options.storage ?? new MultiplayerStorage(this.workspacePath);
    this.onDispatchPrompt = options.onDispatchPrompt;
    this.agentMode = options.agentMode ?? 'mcp';
    this.diffSummary = {
      isGitRepo: false,
      hash: 'none',
      files: [],
      updatedAt: new Date().toISOString()
    };
  }

  public onEvent(cb: (event: WsServerEvent) => void): () => void {
    this.eventListeners.add(cb);
    return () => this.eventListeners.delete(cb);
  }

  public onKick(cb: (info: KickNotification) => void): () => void {
    this.kickListeners.add(cb);
    return () => this.kickListeners.delete(cb);
  }

  public isActive(): boolean {
    return this.active;
  }

  public getWorkspacePath(): string {
    return this.workspacePath;
  }

  public startRoom(opts: StartRoomOptions = {}): HostRoomInfo {
    const now = new Date().toISOString();
    const persisted = this.storage.loadSession();

    this.active = true;
    this.roomId = crypto.randomBytes(8).toString('hex');
    this.createdAt = now;
    this.editToken = crypto.randomBytes(32).toString('hex');
    this.viewToken = crypto.randomBytes(32).toString('hex');
    const cleanPass = opts.passcode?.trim() || '';
    this.passcodeHash = cleanPass ? hashPasscode(cleanPass) : null;

    this.settings = {
      requireHostApproval: opts.requireHostApproval ?? true,
      allowViewerChat: opts.allowViewerChat ?? false,
      maxParticipants: Math.max(2, Math.min(20, opts.maxParticipants ?? DEFAULT_MAX_PARTICIPANTS)),
      hasPasscode: Boolean(this.passcodeHash)
    };

    this.participants.clear();
    this.sessionToParticipant.clear();
    this.participantToSession.clear();
    this.participantClientKey.clear();
    this.pendingPrompts.clear();
    this.failedJoins.clear();
    this.socketEventTimestamps.clear();
    this.agentStatus = 'idle';

    // Restore prior messages from local workspace storage if present
    this.messages = persisted && Array.isArray(persisted.messages) ? [...persisted.messages] : [];

    this.hostId = 'host-' + crypto.randomBytes(6).toString('hex');
    this.hostSessionToken = crypto.randomBytes(24).toString('hex');
    const hostParticipant: Participant = {
      id: this.hostId,
      displayName: (opts.hostName || 'Host').trim() || 'Host',
      role: 'host',
      connected: true,
      joinedAt: now,
      lastSeenAt: now,
      typing: false
    };

    this.participants.set(this.hostId, hostParticipant);
    this.sessionToParticipant.set(this.hostSessionToken, this.hostId);
    this.participantToSession.set(this.hostId, this.hostSessionToken);

    this.appendSystemMessage(`Multiplayer session started by ${hostParticipant.displayName}.`);
    return this.getHostInfo();
  }

  public stopRoom(reason = 'Host ended the multiplayer session.'): void {
    if (!this.active) return;
    this.active = false;
    this.persist();
    this.emit({ type: 'room:closed', payload: { reason } });
    this.participants.clear();
    this.sessionToParticipant.clear();
    this.participantToSession.clear();
    this.participantClientKey.clear();
    this.pendingPrompts.clear();
    this.socketEventTimestamps.clear();
    this.agentStatus = 'idle';
  }

  public getSnapshot(): RoomSnapshot {
    return {
      roomId: this.roomId,
      active: this.active,
      workspacePath: this.workspacePath,
      workspaceName: this.workspaceName,
      settings: { ...this.settings },
      participants: Array.from(this.participants.values()).map((p) => ({ ...p })),
      messages: this.messages.slice(-MAX_MESSAGE_HISTORY),
      pendingPrompts: Array.from(this.pendingPrompts.values()).filter((p) => p.status === 'pending'),
      agentStatus: this.agentStatus,
      agentMode: this.agentMode,
      diffSummary: this.diffSummary,
      tunnel: { ...this.tunnel }
    };
  }

  public getHostInfo(guestPort: number | null = null): HostRoomInfo {
    return {
      active: this.active,
      roomId: this.roomId,
      workspacePath: this.workspacePath,
      guestPort,
      editToken: this.editToken,
      viewToken: this.viewToken,
      hostSessionToken: this.hostSessionToken,
      snapshot: this.getSnapshot()
    };
  }

  public joinRoom(input: JoinRoomInput, clientKey = 'default'): JoinRoomResult {
    if (!this.active) {
      throw new RoomError(404, 'ROOM_INACTIVE', 'No multiplayer room is currently active.');
    }

    const nowMs = Date.now();
    const failState = this.failedJoins.get(clientKey);
    if (failState && failState.lockedUntil > nowMs) {
      throw new RoomError(429, 'JOIN_THROTTLED', 'Too many invalid join attempts. Please wait a minute and try again.');
    }

    const token = (input.inviteToken || '').trim();
    let assignedRole: ParticipantRole | null = null;
    if (constantTimeEqualHex(token, this.editToken)) {
      assignedRole = 'editor';
    } else if (constantTimeEqualHex(token, this.viewToken)) {
      assignedRole = 'viewer';
    }

    if (!assignedRole) {
      this.recordJoinFailure(clientKey, nowMs);
      throw new RoomError(401, 'INVALID_TOKEN', 'Invalid or rotated invite token.');
    }

    if (this.passcodeHash) {
      const candidateHash = hashPasscode((input.passcode || '').trim());
      if (!constantTimeEqualHex(candidateHash, this.passcodeHash)) {
        this.recordJoinFailure(clientKey, nowMs);
        throw new RoomError(401, 'INVALID_PASSCODE', 'Incorrect room passcode.');
      }
    }

    this.failedJoins.delete(clientKey);

    const displayName = (input.displayName || '').trim().slice(0, 40);
    if (!displayName) {
      throw new RoomError(400, 'INVALID_NAME', 'Display name is required.');
    }

    const normalizedName = displayName.toLowerCase();
    let existing: Participant | undefined;
    for (const candidate of this.participants.values()) {
      if (candidate.role === 'host') continue;
      if (candidate.displayName.trim().toLowerCase() !== normalizedName) continue;
      if (!candidate.connected || (clientKey !== 'default' && this.participantClientKey.get(candidate.id) === clientKey)) {
        existing = candidate;
        break;
      }
    }

    const nowIso = new Date().toISOString();

    if (existing) {
      const oldToken = this.participantToSession.get(existing.id);
      if (oldToken) {
        this.sessionToParticipant.delete(oldToken);
        this.socketEventTimestamps.delete(oldToken);
      }

      const sessionToken = crypto.randomBytes(24).toString('hex');
      this.sessionToParticipant.set(sessionToken, existing.id);
      this.participantToSession.set(existing.id, sessionToken);
      this.participantClientKey.set(existing.id, clientKey);

      existing.displayName = displayName;
      existing.role = assignedRole;
      existing.connected = true;
      existing.lastSeenAt = nowIso;
      existing.typing = false;

      this.broadcastPresence();
      this.appendSystemMessage(`${displayName} rejoined (${assignedRole === 'editor' ? 'Can edit' : 'Can view'}).`);

      return {
        sessionToken,
        roomId: this.roomId,
        participantId: existing.id,
        role: assignedRole,
        participant: { ...existing },
        snapshot: this.getSnapshot()
      };
    }

    if (this.participants.size >= this.settings.maxParticipants) {
      throw new RoomError(403, 'ROOM_FULL', `Room is full (max ${this.settings.maxParticipants} participants).`);
    }

    const id = 'p-' + crypto.randomBytes(6).toString('hex');
    const sessionToken = crypto.randomBytes(24).toString('hex');
    const participant: Participant = {
      id,
      displayName,
      role: assignedRole,
      connected: true,
      joinedAt: nowIso,
      lastSeenAt: nowIso,
      typing: false
    };

    this.participants.set(id, participant);
    this.sessionToParticipant.set(sessionToken, id);
    this.participantToSession.set(id, sessionToken);
    this.participantClientKey.set(id, clientKey);

    this.broadcastPresence();
    this.appendSystemMessage(`${displayName} joined (${assignedRole === 'editor' ? 'Can edit' : 'Can view'}).`);

    return {
      sessionToken,
      roomId: this.roomId,
      participantId: id,
      role: assignedRole,
      participant: { ...participant },
      snapshot: this.getSnapshot()
    };
  }

  public authenticateSession(sessionToken?: string | null): Participant | null {
    if (!this.active || !sessionToken) return null;
    const participantId = this.sessionToParticipant.get(sessionToken);
    if (!participantId) return null;
    return this.participants.get(participantId) ?? null;
  }

  public setParticipantConnected(sessionToken: string, connected: boolean): void {
    const participant = this.authenticateSession(sessionToken);
    if (!participant) return;
    participant.connected = connected;
    participant.lastSeenAt = new Date().toISOString();
    if (!connected) {
      participant.typing = false;
    }
    this.broadcastPresence();
  }

  public async handleClientEvent(sessionToken: string, event: WsClientEvent): Promise<void> {
    if (!this.active) {
      throw new RoomError(404, 'ROOM_INACTIVE', 'Room is closed.');
    }

    const participant = this.authenticateSession(sessionToken);
    if (!participant) {
      throw new RoomError(401, 'UNAUTHORIZED', 'Invalid or expired session token.');
    }

    if (!event || typeof event !== 'object' || !event.type) {
      throw new RoomError(400, 'INVALID_EVENT', 'Malformed event envelope.');
    }

    // Typing indicators are exempt from persistent rate limits only slightly? Apply rate limit to all except typing off.
    if (event.type !== 'typing:state' || event.payload?.typing) {
      this.enforceRateLimit(sessionToken);
    }

    participant.lastSeenAt = new Date().toISOString();

    switch (event.type) {
      case 'typing:state': {
        const typing = Boolean(event.payload?.typing);
        if (participant.typing !== typing) {
          participant.typing = typing;
          this.broadcastPresence();
        }
        return;
      }

      case 'chat:send': {
        if (participant.role === 'viewer' && !this.settings.allowViewerChat) {
          throw new RoomError(403, 'VIEWER_CHAT_DISABLED', 'Viewers are currently read-only in this session.');
        }
        const content = String(event.payload?.content || '').trim().slice(0, MAX_TEXT_LENGTH);
        const attachments = this.sanitizeAttachments(event.payload?.attachments);
        if (!content && (!attachments || attachments.length === 0)) {
          throw new RoomError(400, 'EMPTY_MESSAGE', 'Message content cannot be empty.');
        }
        participant.typing = false;
        this.appendMessage({
          kind: 'chat',
          authorId: participant.id,
          authorName: participant.displayName,
          authorRole: participant.role,
          content,
          attachments
        });
        return;
      }

      case 'context:attach': {
        if (participant.role === 'viewer' && !this.settings.allowViewerChat) {
          throw new RoomError(403, 'FORBIDDEN', 'Viewers cannot share context attachments.');
        }
        const attachments = this.sanitizeAttachments(
          event.payload?.attachment ? [event.payload.attachment] : undefined
        );
        if (!attachments || attachments.length === 0) {
          throw new RoomError(400, 'INVALID_ATTACHMENT', 'Valid context attachment required.');
        }
        const note = String(event.payload?.note || '').trim().slice(0, 1000);
        this.appendMessage({
          kind: 'context',
          authorId: participant.id,
          authorName: participant.displayName,
          authorRole: participant.role,
          content: note || `Shared ${attachments[0].source}: ${attachments[0].title}`,
          attachments
        });
        return;
      }

      case 'prompt:submit': {
        if (participant.role === 'viewer') {
          throw new RoomError(403, 'FORBIDDEN', 'Can-view participants cannot submit prompts to the AI agent.');
        }
        const prompt = String(event.payload?.prompt || '').trim().slice(0, MAX_TEXT_LENGTH);
        if (!prompt) {
          throw new RoomError(400, 'EMPTY_PROMPT', 'Prompt cannot be empty.');
        }
        const attachments = this.sanitizeAttachments(event.payload?.attachments);
        participant.typing = false;

        if (participant.role !== 'host' && this.settings.requireHostApproval) {
          const pending: PendingPrompt = {
            id: 'prm-' + crypto.randomBytes(6).toString('hex'),
            authorId: participant.id,
            authorName: participant.displayName,
            prompt,
            attachments,
            createdAt: new Date().toISOString(),
            status: 'pending'
          };
          this.pendingPrompts.set(pending.id, pending);
          this.emit({ type: 'prompt:queued', payload: { pending } });
          return;
        }

        await this.dispatchApprovedPrompt({
          authorId: participant.id,
          authorName: participant.displayName,
          authorRole: participant.role,
          prompt,
          attachments
        });
        return;
      }

      default:
        throw new RoomError(400, 'UNKNOWN_EVENT', 'Unsupported client event type.');
    }
  }

  public async sendHostMessage(
    content: string,
    asPrompt = false,
    attachments?: AttachedContextRef[]
  ): Promise<void> {
    if (!this.active) {
      throw new RoomError(404, 'ROOM_INACTIVE', 'No active room.');
    }
    const host = this.participants.get(this.hostId);
    if (!host) {
      throw new RoomError(500, 'NO_HOST', 'Host participant missing.');
    }

    const clean = String(content || '').trim().slice(0, MAX_TEXT_LENGTH);
    if (!clean && (!attachments || attachments.length === 0)) {
      throw new RoomError(400, 'EMPTY_MESSAGE', 'Content cannot be empty.');
    }

    if (asPrompt) {
      await this.dispatchApprovedPrompt({
        authorId: host.id,
        authorName: host.displayName,
        authorRole: 'host',
        prompt: clean,
        attachments
      });
    } else {
      this.appendMessage({
        kind: 'chat',
        authorId: host.id,
        authorName: host.displayName,
        authorRole: 'host',
        content: clean,
        attachments
      });
    }
  }

  public async approvePrompt(promptId: string): Promise<PendingPrompt> {
    const pending = this.pendingPrompts.get(promptId);
    if (!pending || pending.status !== 'pending') {
      throw new RoomError(404, 'PROMPT_NOT_FOUND', 'Pending prompt not found.');
    }

    pending.status = 'approved';
    this.pendingPrompts.delete(promptId);
    this.emit({
      type: 'prompt:resolved',
      payload: { promptId, status: 'approved' }
    });

    const author = this.participants.get(pending.authorId);
    await this.dispatchApprovedPrompt({
      authorId: pending.authorId,
      authorName: pending.authorName,
      authorRole: author?.role ?? 'editor',
      prompt: pending.prompt,
      attachments: pending.attachments
    });

    return pending;
  }

  public rejectPrompt(promptId: string, reason?: string): PendingPrompt {
    const pending = this.pendingPrompts.get(promptId);
    if (!pending || pending.status !== 'pending') {
      throw new RoomError(404, 'PROMPT_NOT_FOUND', 'Pending prompt not found.');
    }

    pending.status = 'rejected';
    this.pendingPrompts.delete(promptId);
    this.emit({
      type: 'prompt:resolved',
      payload: { promptId, status: 'rejected', reason }
    });
    this.appendSystemMessage(
      `Host declined AI prompt from ${pending.authorName}${reason ? `: ${reason}` : '.'}`
    );

    return pending;
  }

  public updateSettings(partial: Partial<Pick<RoomSettings, 'requireHostApproval' | 'allowViewerChat'>>): RoomSettings {
    if (typeof partial.requireHostApproval === 'boolean') {
      this.settings.requireHostApproval = partial.requireHostApproval;
    }
    if (typeof partial.allowViewerChat === 'boolean') {
      this.settings.allowViewerChat = partial.allowViewerChat;
    }
    this.emit({ type: 'room:snapshot', payload: this.getSnapshot() });
    this.persist();
    return { ...this.settings };
  }

  public setParticipantRole(participantId: string, role: 'editor' | 'viewer'): Participant {
    const participant = this.participants.get(participantId);
    if (!participant) {
      throw new RoomError(404, 'PARTICIPANT_NOT_FOUND', 'Participant not found.');
    }
    if (participant.role === 'host') {
      throw new RoomError(400, 'CANNOT_DEMOTE_HOST', 'Cannot change the host role.');
    }

    participant.role = role;
    this.emit({
      type: 'role:changed',
      payload: { participantId, role }
    });
    this.broadcastPresence();
    this.appendSystemMessage(
      `${participant.displayName} role changed to ${role === 'editor' ? 'Can edit' : 'Can view'}.`
    );
    return { ...participant };
  }

  public kickParticipant(participantId: string, reason = 'Removed from session by host.'): void {
    const participant = this.participants.get(participantId);
    if (!participant) {
      throw new RoomError(404, 'PARTICIPANT_NOT_FOUND', 'Participant not found.');
    }
    if (participant.role === 'host') {
      throw new RoomError(400, 'CANNOT_KICK_HOST', 'Cannot kick the host.');
    }

    const token = this.participantToSession.get(participantId) || '';
    if (token) {
      this.sessionToParticipant.delete(token);
      this.socketEventTimestamps.delete(token);
    }
    this.participantToSession.delete(participantId);
    this.participantClientKey.delete(participantId);
    this.participants.delete(participantId);

    this.clearPendingPromptsForParticipant(participantId, 'Participant removed');

    for (const listener of this.kickListeners) {
      listener({ participantId, sessionToken: token, code: 4003, reason });
    }

    this.broadcastPresence();
    this.appendSystemMessage(`${participant.displayName} was removed from the session.`);
  }

  public leaveRoom(sessionToken: string): boolean {
    if (!this.active || !sessionToken) {
      return false;
    }
    const participantId = this.sessionToParticipant.get(sessionToken);
    if (!participantId) {
      return false;
    }
    const participant = this.participants.get(participantId);
    if (!participant || participant.role === 'host') {
      return false;
    }

    this.sessionToParticipant.delete(sessionToken);
    this.socketEventTimestamps.delete(sessionToken);
    this.participantToSession.delete(participantId);
    this.participantClientKey.delete(participantId);
    this.participants.delete(participantId);

    this.clearPendingPromptsForParticipant(participantId, 'Participant left');
    this.broadcastPresence();
    this.appendSystemMessage(`${participant.displayName} left the session.`);
    return true;
  }

  private clearPendingPromptsForParticipant(participantId: string, reason: string): void {
    for (const [pid, pending] of this.pendingPrompts.entries()) {
      if (pending.authorId === participantId) {
        this.pendingPrompts.delete(pid);
        this.emit({
          type: 'prompt:resolved',
          payload: { promptId: pid, status: 'rejected', reason }
        });
      }
    }
  }

  public rotateInviteTokens(): { editToken: string; viewToken: string } {
    this.editToken = crypto.randomBytes(32).toString('hex');
    this.viewToken = crypto.randomBytes(32).toString('hex');
    this.appendSystemMessage('Host rotated invite links. Previous invite links are no longer valid.');
    return { editToken: this.editToken, viewToken: this.viewToken };
  }

  public updateAgentStatus(status: AgentStatus, mode: AgentBridgeMode = this.agentMode): void {
    this.agentStatus = status;
    this.agentMode = mode;
    this.emit({ type: 'agent:status', payload: { status, mode } });
  }

  public postAgentUpdate(content: string, status: AgentStatus = 'idle', isSystem = false): RoomMessage {
    this.agentStatus = status;
    const message: RoomMessage = {
      id: 'msg-' + crypto.randomBytes(6).toString('hex'),
      kind: isSystem ? 'system' : 'agent',
      authorId: 'agent',
      authorName: isSystem ? 'System' : 'AI Agent',
      authorRole: 'host',
      content: String(content || '').trim(),
      createdAt: new Date().toISOString()
    };

    this.pushMessage(message);
    this.emit({
      type: isSystem ? 'message:new' : 'agent:output',
      payload: { message }
    });
    this.emit({
      type: 'agent:status',
      payload: { status: this.agentStatus, mode: this.agentMode }
    });
    return message;
  }

  public updateDiffSummary(diff: WorkspaceDiffSnapshot): void {
    this.diffSummary = diff;
    if (this.active) {
      this.emit({ type: 'workspace:diff_updated', payload: diff });
    }
  }

  public updateTunnelInfo(tunnel: TunnelInfo): void {
    this.tunnel = { ...tunnel };
    if (this.active) {
      this.emit({ type: 'room:snapshot', payload: this.getSnapshot() });
    }
  }

  public getMessages(limit = 50): RoomMessage[] {
    return this.messages.slice(-Math.max(1, limit));
  }

  public getPendingPrompts(): PendingPrompt[] {
    return Array.from(this.pendingPrompts.values()).filter((p) => p.status === 'pending');
  }

  private async dispatchApprovedPrompt(req: DispatchPromptRequest): Promise<void> {
    this.appendMessage({
      kind: 'prompt',
      authorId: req.authorId,
      authorName: req.authorName,
      authorRole: req.authorRole,
      content: req.prompt,
      attachments: req.attachments
    });

    if (this.onDispatchPrompt) {
      await this.onDispatchPrompt(req);
    }
  }

  private appendSystemMessage(content: string): RoomMessage {
    return this.appendMessage({
      kind: 'system',
      authorId: 'system',
      authorName: 'System',
      authorRole: 'host',
      content
    });
  }

  private appendMessage(input: Omit<RoomMessage, 'id' | 'createdAt'>): RoomMessage {
    const message: RoomMessage = {
      ...input,
      id: 'msg-' + crypto.randomBytes(6).toString('hex'),
      createdAt: new Date().toISOString()
    };
    this.pushMessage(message);
    this.emit({ type: 'message:new', payload: { message } });
    return message;
  }

  private pushMessage(message: RoomMessage): void {
    this.messages.push(message);
    if (this.messages.length > MAX_MESSAGE_HISTORY) {
      this.messages = this.messages.slice(-MAX_MESSAGE_HISTORY);
    }
    this.persist();
  }

  private persist(): void {
    if (!this.roomId) return;
    this.storage.saveSession({
      roomId: this.roomId,
      workspacePath: this.workspacePath,
      createdAt: this.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      settings: { ...this.settings },
      messages: this.messages
    });
  }

  private broadcastPresence(): void {
    this.emit({
      type: 'presence:update',
      payload: {
        participants: Array.from(this.participants.values()).map((p) => ({ ...p }))
      }
    });
  }

  private emit(event: WsServerEvent): void {
    for (const listener of this.eventListeners) {
      listener(event);
    }
  }

  private recordJoinFailure(clientKey: string, nowMs: number): void {
    const entry = this.failedJoins.get(clientKey) ?? { count: 0, lockedUntil: 0 };
    entry.count += 1;
    if (entry.count >= MAX_JOIN_FAILURES) {
      entry.lockedUntil = nowMs + JOIN_LOCKOUT_MS;
      entry.count = 0;
    }
    this.failedJoins.set(clientKey, entry);
  }

  private enforceRateLimit(sessionToken: string): void {
    const nowMs = Date.now();
    const recent = (this.socketEventTimestamps.get(sessionToken) ?? []).filter(
      (ts) => nowMs - ts < RATE_LIMIT_WINDOW_MS
    );
    if (recent.length >= RATE_LIMIT_MAX_EVENTS) {
      this.socketEventTimestamps.set(sessionToken, recent);
      throw new RoomError(429, 'RATE_LIMITED', 'Slow down — rate limit exceeded (max 10 events / 5s).');
    }
    recent.push(nowMs);
    this.socketEventTimestamps.set(sessionToken, recent);
  }

  private sanitizeAttachments(raw?: AttachedContextRef[]): AttachedContextRef[] | undefined {
    if (!Array.isArray(raw) || raw.length === 0) return undefined;
    const valid: AttachedContextRef[] = [];
    for (const item of raw.slice(0, 5)) {
      if (!item || typeof item !== 'object') continue;
      if (item.source !== 'prompt' && item.source !== 'roadmap' && item.source !== 'ideation') continue;
      valid.push({
        source: item.source,
        id: String(item.id || '').slice(0, 120),
        title: String(item.title || '').slice(0, 200),
        summary: String(item.summary || '').slice(0, 1000)
      });
    }
    return valid.length > 0 ? valid : undefined;
  }
}
