import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { RoomError } from './room-service.js';
import { WsServer } from './ws-server.js';
export const DEFAULT_GUEST_PORT = 4322;
const EMPTY_COMPASS_CONTEXT = {
    prompts: [],
    roadmapFeatures: [],
    ideationFindings: []
};
function resolvePublicDir(customDir) {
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
        if (fs.existsSync(dir))
            return dir;
    }
    return candidates[0];
}
function sendJson(res, statusCode, data) {
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Room-Session'
    });
    res.end(JSON.stringify(data));
}
function parseJsonBody(req, maxBytes = 64 * 1024) {
    return new Promise((resolve) => {
        let raw = '';
        let bytes = 0;
        let aborted = false;
        req.on('data', (chunk) => {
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
            }
            catch {
                resolve({});
            }
        });
        req.on('error', () => resolve({}));
    });
}
function extractSessionToken(url, req) {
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
    roomService;
    workspaceReader;
    getCompassContext;
    publicDir;
    wsServer;
    server = null;
    port = null;
    unsubEvent = null;
    unsubKick = null;
    constructor(options) {
        this.roomService = options.roomService;
        this.workspaceReader = options.workspaceReader;
        this.getCompassContext = options.getCompassContext ?? (async () => EMPTY_COMPASS_CONTEXT);
        this.publicDir = resolvePublicDir(options.publicDir);
        this.wsServer = new WsServer({ heartbeatIntervalMs: 25_000 });
    }
    getPort() {
        return this.port;
    }
    async start(preferredPort = DEFAULT_GUEST_PORT) {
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
            this.handleUpgrade(req, socket, head);
        });
        const listenOn = (portToTry) => {
            return new Promise((resolve, reject) => {
                const srv = this.server;
                const onError = (err) => {
                    srv.removeListener('listening', onListening);
                    if (err.code === 'EADDRINUSE' && portToTry !== 0) {
                        listenOn(0).then(resolve, reject);
                    }
                    else {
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
    async stop() {
        this.unsubEvent?.();
        this.unsubKick?.();
        this.unsubEvent = null;
        this.unsubKick = null;
        this.wsServer.closeAll(1001, 'Room closed');
        const srv = this.server;
        this.server = null;
        this.port = null;
        if (!srv)
            return;
        await new Promise((resolve) => {
            srv.closeAllConnections?.();
            srv.close(() => resolve());
        });
    }
    handleUpgrade(req, socket, head) {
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
            this.wsServer.handleUpgrade(req, socket, head, { sessionToken, participantId: participant.id }, (client) => {
                this.roomService.setParticipantConnected(sessionToken, true);
                client.sendJson({
                    type: 'room:snapshot',
                    payload: this.roomService.getSnapshot()
                });
                client.onMessage((text) => {
                    void (async () => {
                        let parsed;
                        try {
                            parsed = JSON.parse(text);
                        }
                        catch {
                            client.sendJson({
                                type: 'error',
                                payload: { code: 'INVALID_JSON', message: 'WebSocket message must be valid JSON.' }
                            });
                            return;
                        }
                        try {
                            await this.roomService.handleClientEvent(sessionToken, parsed);
                        }
                        catch (err) {
                            const code = err instanceof RoomError ? err.code : 'EVENT_ERROR';
                            const message = err?.message || 'Unable to process event.';
                            client.sendJson({ type: 'error', payload: { code, message } });
                        }
                    })();
                });
                client.onClose(() => {
                    this.roomService.setParticipantConnected(sessionToken, false);
                });
            });
        }
        catch {
            if (!socket.destroyed)
                socket.destroy();
        }
    }
    async handleHttp(req, res) {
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
                    const joined = this.roomService.joinRoom({
                        inviteToken: String(body.inviteToken || ''),
                        displayName: String(body.displayName || ''),
                        passcode: typeof body.passcode === 'string' ? body.passcode : undefined
                    }, clientKey);
                    for (const client of this.wsServer.getClients()) {
                        if (client.meta.participantId === joined.participantId && client.meta.sessionToken !== joined.sessionToken) {
                            client.close(1000, 'Replaced by new session');
                        }
                    }
                    sendJson(res, 200, joined);
                }
                catch (err) {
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
                    }
                    catch (err) {
                        const msg = err?.message || String(err);
                        const lower = msg.toLowerCase();
                        if (lower.includes('not found') || lower.includes('enoent')) {
                            sendJson(res, 404, { error: msg });
                        }
                        else {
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
        }
        catch (err) {
            sendJson(res, 500, { error: err?.message || 'Guest server error' });
        }
    }
    serveStaticAsset(res, filename, contentType) {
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
