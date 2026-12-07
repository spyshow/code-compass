import * as path from 'path';
import type { MCPToolDefinition, MCPToolResult, PluginModule } from '../../types.js';
import { getActiveWorkspace, normalizeWorkspacePath } from '../workspace.js';
import { AgentBridge, type AgentBridgeDeps } from './agent-bridge.js';
import { DEFAULT_GUEST_PORT, GuestServer } from './guest-server.js';
import { RoomError, RoomService } from './room-service.js';
import { expandSlashCommandPrompt } from './slash-catalog.js';
import { createMultiplayerToolHandler, createMultiplayerTools } from './tools.js';
import { TunnelManager, getLanUrls } from './tunnel-manager.js';
import type {
  AgentStatus,
  CompassContextPayload,
  HostRoomInfo,
  PendingPrompt,
  RoomMessage,
  TunnelInfo,
  WorkspaceDiffSnapshot
} from './types.js';
import { WorkspaceReader } from './workspace-reader.js';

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

const EMPTY_COMPASS_CONTEXT: CompassContextPayload = {
  prompts: [],
  roadmapFeatures: [],
  ideationFindings: []
};

function buildInviteUrl(baseUrl: string | undefined, token: string): string | undefined {
  if (!baseUrl || !token) return undefined;
  return `${baseUrl.replace(/\/+$/, '')}/join?token=${encodeURIComponent(token)}`;
}

export class MultiplayerModule implements PluginModule {
  public readonly id = 'multiplayer';
  public readonly name = 'Multiplayer Coding';
  public readonly description =
    'Freebuff-style real-time collaborative AI coding sessions with isolated Guest HTTP/WebSocket server, RBAC, Host prompt approval, live Git diffs, and optional free tunnel sharing.';

  private readonly tools: MCPToolDefinition[];
  private readonly toolHandler: (name: string, args: Record<string, any>) => Promise<MCPToolResult>;
  private readonly getCompassContextProvider: (workspacePath: string) => Promise<CompassContextPayload>;
  private readonly agentBridgeDeps?: AgentBridgeDeps;
  private readonly defaultGuestPort: number;

  private roomService: RoomService | null = null;
  private guestServer: GuestServer | null = null;
  private workspaceReader: WorkspaceReader | null = null;
  private agentBridge: AgentBridge | null = null;
  private tunnelManager: TunnelManager = new TunnelManager();
  private shutdownHooked = false;

  constructor(options: MultiplayerModuleOptions = {}) {
    this.getCompassContextProvider =
      options.getCompassContext ?? (async () => EMPTY_COMPASS_CONTEXT);
    this.agentBridgeDeps = options.agentBridgeDeps;
    this.defaultGuestPort = options.defaultGuestPort ?? DEFAULT_GUEST_PORT;
    this.tools = createMultiplayerTools();
    this.toolHandler = createMultiplayerToolHandler(this);
  }

  public getTools(): MCPToolDefinition[] {
    return this.tools;
  }

  public async handleToolCall(toolName: string, args: Record<string, any>): Promise<MCPToolResult> {
    return this.toolHandler(toolName, args);
  }

  public async startSession(opts: StartMultiplayerSessionOptions = {}): Promise<HostRoomInfo> {
    if (this.roomService?.isActive()) {
      await this.stopSession('Starting new multiplayer session.');
    }

    const pinnedWorkspace = normalizeWorkspacePath(opts.workspacePath || getActiveWorkspace());
    const workspaceReader = new WorkspaceReader(pinnedWorkspace);
    const agentBridge = new AgentBridge(
      this.agentBridgeDeps,
      opts.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID
    );
    const initialMode = agentBridge.detectMode();

    const roomService = new RoomService({
      workspacePath: pinnedWorkspace,
      agentMode: initialMode,
      onDispatchPrompt: async (req) => {
        let promptToDispatch = req.prompt;
        if (req.prompt.trimStart().startsWith('/')) {
          try {
            const context = await this.getCompassContextProvider(pinnedWorkspace);
            const commands = context?.slashCommands || [];
            if (commands.length > 0) {
              promptToDispatch = expandSlashCommandPrompt(req.prompt, commands).expanded;
            }
          } catch {
            // Never block prompt dispatch if slash catalog lookup fails
          }
        }
        await agentBridge.dispatchPrompt({
          authorName: req.authorName,
          prompt: promptToDispatch,
          attachments: req.attachments,
          recentMessages: roomService.getMessages(15),
          workspaceName: path.basename(pinnedWorkspace) || 'Workspace',
          onStatus: (status, mode) => roomService.updateAgentStatus(status, mode),
          onOutput: (text, isSystem) => {
            roomService.postAgentUpdate(text, 'idle', Boolean(isSystem));
          }
        });
      }
    });

    const guestServer = new GuestServer({
      roomService,
      workspaceReader,
      getCompassContext: () => this.getCompassContextProvider(pinnedWorkspace)
    });

    roomService.startRoom({
      hostName: opts.hostName,
      requireHostApproval: opts.requireHostApproval ?? true,
      allowViewerChat: opts.allowViewerChat ?? false,
      passcode: opts.passcode
    });

    const guestPort = await guestServer.start(opts.port ?? this.defaultGuestPort);

    this.roomService = roomService;
    this.workspaceReader = workspaceReader;
    this.agentBridge = agentBridge;
    this.guestServer = guestServer;

    // Seed initial Git diff & start debounced watcher
    try {
      const initialDiff = await workspaceReader.getGitDiffSnapshot();
      roomService.updateDiffSummary(initialDiff);
    } catch {
      // Ignore initial git error
    }
    workspaceReader.startWatcher((diff) => {
      roomService.updateDiffSummary(diff);
    }, 2000);

    agentBridge.startActivityMonitor((status, mode) => {
      roomService.updateAgentStatus(status, mode);
    });

    roomService.updateTunnelInfo(this.tunnelManager.getInfo(guestPort));
    this.ensureShutdownHooks();

    return this.getHostStatus();
  }

  public async stopSession(reason = 'Host ended the multiplayer session.'): Promise<void> {
    this.tunnelManager.stop();
    this.workspaceReader?.stopWatcher();
    this.agentBridge?.dispose();

    if (this.roomService?.isActive()) {
      this.roomService.stopRoom(reason);
    }
    if (this.guestServer) {
      await this.guestServer.stop();
    }

    this.guestServer = null;
    this.workspaceReader = null;
    this.agentBridge = null;
  }

  public getHostStatus(): HostRoomInfo {
    if (!this.roomService || !this.roomService.isActive()) {
      const wsPath = normalizeWorkspacePath(getActiveWorkspace());
      const wsName = path.basename(wsPath) || 'Workspace';
      return {
        active: false,
        roomId: '',
        workspacePath: wsPath,
        guestPort: null,
        editToken: '',
        viewToken: '',
        hostSessionToken: '',
        snapshot: {
          roomId: '',
          active: false,
          workspacePath: wsPath,
          workspaceName: wsName,
          settings: {
            requireHostApproval: true,
            allowViewerChat: false,
            maxParticipants: 10,
            hasPasscode: false
          },
          participants: [],
          messages: [],
          pendingPrompts: [],
          agentStatus: 'idle',
          agentMode: 'mcp',
          diffSummary: {
            isGitRepo: false,
            hash: 'none',
            files: [],
            updatedAt: new Date().toISOString()
          },
          tunnel: { mode: 'none', status: 'stopped' }
        }
      };
    }

    const port = this.guestServer?.getPort() ?? null;
    const info = this.roomService.getHostInfo(port);
    const tunnelInfo = this.tunnelManager.getInfo(port ?? undefined);
    info.snapshot.tunnel = tunnelInfo;

    if (port !== null) {
      const localBase = `http://127.0.0.1:${port}`;
      const lanBase = getLanUrls(port)[0];
      info.editInviteUrl = buildInviteUrl(localBase, info.editToken);
      info.viewInviteUrl = buildInviteUrl(localBase, info.viewToken);
      info.lanEditUrl = buildInviteUrl(lanBase, info.editToken);
      info.lanViewUrl = buildInviteUrl(lanBase, info.viewToken);
      info.guestWsUrl = `ws://127.0.0.1:${port}/room/ws?session=${encodeURIComponent(info.hostSessionToken)}`;
      if (tunnelInfo.status === 'active' && tunnelInfo.publicUrl) {
        info.publicEditUrl = buildInviteUrl(tunnelInfo.publicUrl, info.editToken);
        info.publicViewUrl = buildInviteUrl(tunnelInfo.publicUrl, info.viewToken);
      }
    }

    return info;
  }

  public getMessagesSnapshot(
    limit = 50,
    includePending = true
  ): {
    active: boolean;
    messages: RoomMessage[];
    pendingPrompts?: PendingPrompt[];
  } {
    if (!this.roomService || !this.roomService.isActive()) {
      return { active: false, messages: [], ...(includePending ? { pendingPrompts: [] } : {}) };
    }
    return {
      active: true,
      messages: this.roomService.getMessages(limit),
      ...(includePending ? { pendingPrompts: this.roomService.getPendingPrompts() } : {})
    };
  }

  public postAgentUpdate(message: string, agentStatus: AgentStatus = 'idle'): RoomMessage {
    if (!this.roomService || !this.roomService.isActive()) {
      throw new RoomError(404, 'ROOM_INACTIVE', 'No active multiplayer room.');
    }
    return this.roomService.postAgentUpdate(message, agentStatus, false);
  }

  public async getCurrentDiff(): Promise<WorkspaceDiffSnapshot> {
    if (this.workspaceReader) {
      const diff = await this.workspaceReader.getGitDiffSnapshot();
      this.roomService?.updateDiffSummary(diff);
      return diff;
    }
    return {
      isGitRepo: false,
      hash: 'none',
      files: [],
      updatedAt: new Date().toISOString()
    };
  }

  public async handleHttpRequest(url: URL, req: any, res: any): Promise<boolean> {
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (!pathname.startsWith('/api/multiplayer')) {
      return false;
    }

    const sendJson = (statusCode: number, data: unknown) => {
      res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      });
      res.end(JSON.stringify(data));
    };

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      });
      res.end();
      return true;
    }

    const parseBody = async (): Promise<Record<string, any>> => {
      return new Promise((resolve) => {
        let raw = '';
        req.on('data', (chunk: any) => {
          raw += chunk;
        });
        req.on('end', () => {
          try {
            resolve(raw ? JSON.parse(raw) : {});
          } catch {
            resolve({});
          }
        });
      });
    };

    try {
      // GET /api/multiplayer/status
      if (pathname === '/api/multiplayer/status' && method === 'GET') {
        sendJson(200, { success: true, ...this.getHostStatus() });
        return true;
      }

      // GET /api/multiplayer/diff
      if (pathname === '/api/multiplayer/diff' && method === 'GET') {
        const diff = await this.getCurrentDiff();
        sendJson(200, { success: true, diff });
        return true;
      }

      // POST /api/multiplayer/start
      if (pathname === '/api/multiplayer/start' && method === 'POST') {
        const body = await parseBody();
        const info = await this.startSession({
          workspacePath: body.workspacePath || body.workspace || url.searchParams.get('workspace') || undefined,
          conversationId: body.conversationId,
          hostName: body.hostName,
          requireHostApproval:
            typeof body.requireHostApproval === 'boolean' ? body.requireHostApproval : undefined,
          allowViewerChat:
            typeof body.allowViewerChat === 'boolean' ? body.allowViewerChat : undefined,
          passcode: typeof body.passcode === 'string' ? body.passcode : undefined,
          port: typeof body.port === 'number' ? body.port : undefined
        });
        sendJson(200, { success: true, ...info });
        return true;
      }

      // POST /api/multiplayer/stop
      if (pathname === '/api/multiplayer/stop' && method === 'POST') {
        await this.stopSession();
        sendJson(200, { success: true, ...this.getHostStatus() });
        return true;
      }

      // All remaining actions require an active room
      if (!this.roomService || !this.roomService.isActive()) {
        sendJson(404, { success: false, error: 'No active multiplayer room.' });
        return true;
      }

      // POST /api/multiplayer/settings
      if (pathname === '/api/multiplayer/settings' && method === 'POST') {
        const body = await parseBody();
        const settings = this.roomService.updateSettings({
          requireHostApproval:
            typeof body.requireHostApproval === 'boolean' ? body.requireHostApproval : undefined,
          allowViewerChat:
            typeof body.allowViewerChat === 'boolean' ? body.allowViewerChat : undefined
        });
        sendJson(200, { success: true, settings, ...this.getHostStatus() });
        return true;
      }

      // POST /api/multiplayer/chat
      if (pathname === '/api/multiplayer/chat' && method === 'POST') {
        const body = await parseBody();
        await this.roomService.sendHostMessage(
          String(body.content || body.message || ''),
          Boolean(body.asPrompt),
          body.attachments
        );
        sendJson(200, { success: true });
        return true;
      }

      // POST /api/multiplayer/tokens/rotate
      if (pathname === '/api/multiplayer/tokens/rotate' && method === 'POST') {
        this.roomService.rotateInviteTokens();
        sendJson(200, { success: true, ...this.getHostStatus() });
        return true;
      }

      // POST /api/multiplayer/prompts/:id/approve | reject
      const promptMatch = pathname.match(/^\/api\/multiplayer\/prompts\/([^/]+)\/(approve|reject)$/);
      if (promptMatch && method === 'POST') {
        const promptId = decodeURIComponent(promptMatch[1]);
        const action = promptMatch[2];
        const body = await parseBody();
        if (action === 'approve') {
          const prompt = await this.roomService.approvePrompt(promptId);
          sendJson(200, { success: true, prompt });
        } else {
          const prompt = this.roomService.rejectPrompt(
            promptId,
            typeof body.reason === 'string' ? body.reason : undefined
          );
          sendJson(200, { success: true, prompt });
        }
        return true;
      }

      // POST /api/multiplayer/participants/:id/role | kick
      const partMatch = pathname.match(/^\/api\/multiplayer\/participants\/([^/]+)\/(role|kick)$/);
      if (partMatch && method === 'POST') {
        const participantId = decodeURIComponent(partMatch[1]);
        const action = partMatch[2];
        const body = await parseBody();
        if (action === 'role') {
          const role = body.role === 'editor' ? 'editor' : 'viewer';
          const participant = this.roomService.setParticipantRole(participantId, role);
          sendJson(200, { success: true, participant });
        } else {
          this.roomService.kickParticipant(
            participantId,
            typeof body.reason === 'string' ? body.reason : undefined
          );
          sendJson(200, { success: true });
        }
        return true;
      }

      // Tunnel management routes
      const port = this.guestServer?.getPort() ?? this.defaultGuestPort;

      if (pathname === '/api/multiplayer/tunnel/start' && method === 'POST') {
        const tunnel: TunnelInfo = await this.tunnelManager.startCloudflared(port);
        this.roomService.updateTunnelInfo(tunnel);
        sendJson(tunnel.status === 'error' ? 500 : 200, {
          success: tunnel.status !== 'error',
          tunnel,
          ...this.getHostStatus()
        });
        return true;
      }

      if (pathname === '/api/multiplayer/tunnel/stop' && method === 'POST') {
        const tunnel = this.tunnelManager.stop();
        this.roomService.updateTunnelInfo(tunnel);
        sendJson(200, { success: true, tunnel, ...this.getHostStatus() });
        return true;
      }

      if (pathname === '/api/multiplayer/tunnel/custom' && method === 'POST') {
        const body = await parseBody();
        const tunnel = this.tunnelManager.setCustomUrl(String(body.publicUrl || body.url || ''));
        this.roomService.updateTunnelInfo(tunnel);
        sendJson(200, { success: true, tunnel, ...this.getHostStatus() });
        return true;
      }

      sendJson(404, { success: false, error: 'Multiplayer API route not found' });
      return true;
    } catch (err: any) {
      const status = err instanceof RoomError ? err.statusCode : 500;
      sendJson(status, { success: false, error: err?.message || String(err) });
      return true;
    }
  }

  private ensureShutdownHooks(): void {
    if (this.shutdownHooked) return;
    this.shutdownHooked = true;
    const cleanup = () => {
      void this.stopSession('Server shutting down');
    };
    process.once('SIGINT', cleanup);
    process.once('SIGTERM', cleanup);
  }
}
