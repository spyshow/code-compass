import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { RoomError, RoomService } from './room-service.js';
import { WorkspaceReader } from './workspace-reader.js';
import { WsServer } from './ws-server.js';
import type { CompassContextPayload, WsClientEvent } from './types.js';

export const DEFAULT_GUEST_PORT = 4322;

export interface GuestServerOptions {
  roomService: RoomService;
  workspaceReader: WorkspaceReader;
  getCompassContext?: () => Promise<CompassContextPayload>;
  publicDir?: string;
}

interface GuestSocketMeta {
  sessionToken: string;
  participantId: string;
}

const EMPTY_COMPASS_CONTEXT: CompassContextPayload = {
  prompts: [],
  roadmapFeatures: [],
  ideationFindings: []
};

function resolvePublicDir(customDir?: string): string {
  if (customDir && fs.existsSync(customDir)) {
    return customDir;
  }
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, '..', '..', 'web', 'public'),
    path.resolve(process.cwd(), 'dist', 'web', 'public'),
    path.resolve(process.cwd(), 'src', 'web', 'public')
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return candidates[0];
}

function sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Room-Session'
  });
  res.end(JSON.stringify(data));
}

function parseJsonBody(req: http.IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, any>> {
  return new Promise((resolve) => {
    let raw = '';
    let bytes = 0;
    let aborted = false;

    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        aborted = true;
        resolve({});
        return;
      }
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (aborted || !raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function extractSessionToken(url: URL, req: http.IncomingMessage): string {
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const headerTok = req.headers['x-room-session'];
  if (typeof headerTok === 'string' && headerTok.trim()) {
    return headerTok.trim();
  }
  return (url.searchParams.get('session') || '').trim();
}

/**
 * Isolated HTTP + RFC 6455 WebSocket server for multiplayer guests.
 * Serves ONLY `/join`, guest assets, `/room/*`, and `/room/ws`, keeping Host-only
 * Code Compass endpoints physically unreachable from guest/tunnel traffic.
 */
export class GuestServer {
  private readonly roomService: RoomService;
  private readonly workspaceReader: WorkspaceReader;
  private readonly getCompassContext: () => Promise<CompassContextPayload>;
  private readonly publicDir: string;
  private readonly wsServer: WsServer<GuestSocketMeta>;

  private server: http.Server | null = null;
  private port: number | null = null;
  private unsubEvent: (() => void) | null = null;
  private unsubKick: (() => void) | null = null;

  constructor(options: GuestServerOptions) {
    this.roomService = options.roomService;
    this.workspaceReader = options.workspaceReader;
    this.getCompassContext = options.getCompassContext ?? (async () => EMPTY_COMPASS_CONTEXT);
    this.publicDir = resolvePublicDir(options.publicDir);
    this.wsServer = new WsServer<GuestSocketMeta>({ heartbeatIntervalMs: 25_000 });
  }

  public getPort(): number | null {
    return this.port;
  }

  public async start(preferredPort: number = DEFAULT_GUEST_PORT): Promise<number> {
    if (this.server && this.port !== null) {
      return this.port;
    }

    this.unsubEvent?.();
    this.unsubKick?.();

    this.unsubEvent = this.roomService.onEvent((event) => {
      this.wsServer.broadcastJson(event);
    });

    this.unsubKick = this.roomService.onKick((info) => {
      for (const client of this.wsServer.getClients()) {
        if (client.meta.participantId === info.participantId || client.meta.sessionToken === info.sessionToken) {
          client.close(info.code, info.reason);
        }
      }
    });

    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    this.server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket as net.Socket, head);
    });

    const listenOn = (portToTry: number): Promise<number> => {
      return new Promise((resolve, reject) => {
        const srv = this.server!;
        const onError = (err: NodeJS.ErrnoException) => {
          srv.removeListener('listening', onListening);
          if (err.code === 'EADDRINUSE' && portToTry !== 0) {
            listenOn(0).then(resolve, reject);
          } else {
            reject(err);
          }
        };
        const onListening = () => {
          srv.removeListener('error', onError);
          const addr = srv.address();
          const actual = typeof addr === 'object' && addr ? addr.port : portToTry;
          this.port = actual;
          resolve(actual);
        };
        srv.once('error', onError);
        srv.once('listening', onListening);
        srv.listen(portToTry, '0.0.0.0');
      });
    };

    return listenOn(preferredPort);
  }

  public async stop(): Promise<void> {
    this.unsubEvent?.();
    this.unsubKick?.();
    this.unsubEvent = null;
    this.unsubKick = null;

    this.wsServer.closeAll(1001, 'Room closed');

    const srv = this.server;
    this.server = null;
    this.port = null;

    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.closeAllConnections?.();
      srv.close(() => resolve());
    });
  }

  private handleUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer): void {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      if (url.pathname !== '/room/ws') {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n', () => socket.destroy());
        return;
      }

      const sessionToken = extractSessionToken(url, req);
      const participant = this.roomService.authenticateSession(sessionToken);
      if (!participant) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n', () => socket.destroy());
        return;
      }

      this.wsServer.handleUpgrade(
        req,
        socket,
        head,
        { sessionToken, participantId: participant.id },
        (client) => {
          this.roomService.setParticipantConnected(sessionToken, true);
          client.sendJson({
            type: 'room:snapshot',
            payload: this.roomService.getSnapshot()
          });

          client.onMessage((text) => {
            void (async () => {
              let parsed: WsClientEvent;
              try {
                parsed = JSON.parse(text) as WsClientEvent;
              } catch {
                client.sendJson({
                  type: 'error',
                  payload: { code: 'INVALID_JSON', message: 'WebSocket message must be valid JSON.' }
                });
                return;
              }

              try {
                await this.roomService.handleClientEvent(sessionToken, parsed);
              } catch (err: any) {
                const code = err instanceof RoomError ? err.code : 'EVENT_ERROR';
                const message = err?.message || 'Unable to process event.';
                client.sendJson({ type: 'error', payload: { code, message } });
              }
            })();
          });

          client.onClose(() => {
            this.roomService.setParticipantConnected(sessionToken, false);
          });
        }
      );
    } catch {
      if (!socket.destroyed) socket.destroy();
    }
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Room-Session'
        });
        res.end();
        return;
      }

      if (method === 'GET' && (url.pathname === '/' || url.pathname === '/join')) {
        this.serveStaticAsset(res, 'multiplayer-guest.html', 'text/html; charset=utf-8');
        return;
      }

      if (method === 'GET' && url.pathname === '/multiplayer-guest.js') {
        this.serveStaticAsset(res, 'multiplayer-guest.js', 'application/javascript; charset=utf-8');
        return;
      }

      if (method === 'GET' && url.pathname === '/multiplayer-guest.css') {
        this.serveStaticAsset(res, 'multiplayer-guest.css', 'text/css; charset=utf-8');
        return;
      }

      if (method === 'POST' && url.pathname === '/room/join') {
        const body = await parseJsonBody(req);
        const clientKey = req.socket.remoteAddress || 'unknown';
        try {
          const joined = this.roomService.joinRoom(
            {
              inviteToken: String(body.inviteToken || ''),
              displayName: String(body.displayName || ''),
              passcode: typeof body.passcode === 'string' ? body.passcode : undefined
            },
            clientKey
          );
          for (const client of this.wsServer.getClients()) {
            if (client.meta.participantId === joined.participantId && client.meta.sessionToken !== joined.sessionToken) {
              client.close(1000, 'Replaced by new session');
            }
          }
          sendJson(res, 200, joined);
        } catch (err: any) {
          const status = err instanceof RoomError ? err.statusCode : 400;
          sendJson(res, status, { error: err?.message || 'Unable to join room', code: err?.code });
        }
        return;
      }

      // All remaining /room/* endpoints require a valid sessionToken
      if (url.pathname.startsWith('/room/')) {
        const sessionToken = extractSessionToken(url, req);
        const participant = this.roomService.authenticateSession(sessionToken);
        if (!participant) {
          sendJson(res, 401, { error: 'Unauthorized: valid room session required.' });
          return;
        }

        if (method === 'POST' && url.pathname === '/room/leave') {
          this.roomService.leaveRoom(sessionToken);
          for (const client of this.wsServer.getClients()) {
            if (client.meta.sessionToken === sessionToken) {
              client.close(1000, 'Left room');
            }
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === 'GET' && url.pathname === '/room/snapshot') {
          sendJson(res, 200, {
            snapshot: this.roomService.getSnapshot(),
            participant,
            participantId: participant.id,
            role: participant.role
          });
          return;
        }

        if (method === 'GET' && url.pathname === '/room/files') {
          const files = this.workspaceReader.listTree();
          sendJson(res, 200, { files });
          return;
        }

        if (method === 'GET' && url.pathname === '/room/file') {
          const relPath = url.searchParams.get('path') || '';
          try {
            const file = this.workspaceReader.readFileSafe(relPath);
            sendJson(res, 200, file);
          } catch (err: any) {
            const msg = err?.message || String(err);
            const lower = msg.toLowerCase();
            if (lower.includes('not found') || lower.includes('enoent')) {
              sendJson(res, 404, { error: msg });
            } else {
              sendJson(res, 403, { error: msg });
            }
          }
          return;
        }

        if (method === 'GET' && url.pathname === '/room/diff') {
          const diff = await this.workspaceReader.getGitDiffSnapshot();
          sendJson(res, 200, diff);
          return;
        }

        if (method === 'GET' && url.pathname === '/room/compass-context') {
          const context = await this.getCompassContext();
          sendJson(res, 200, context);
          return;
        }

        if (method === 'GET' && url.pathname === '/room/commands') {
          const context = await this.getCompassContext();
          sendJson(res, 200, { commands: context.slashCommands || [] });
          return;
        }
      }

      // Strictly reject any unknown or Host-only endpoints
      sendJson(res, 404, { error: 'Not Found' });
    } catch (err: any) {
      sendJson(res, 500, { error: err?.message || 'Guest server error' });
    }
  }

  private serveStaticAsset(res: http.ServerResponse, filename: string, contentType: string): void {
    const filePath = path.join(this.publicDir, filename);
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store'
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    if (filename === 'multiplayer-guest.html') {
      res.writeHead(200, { 'Content-Type': contentType });
      res.end('<!doctype html><html><body><h1>Code Compass Multiplayer</h1></body></html>');
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Asset Not Found');
  }
}
