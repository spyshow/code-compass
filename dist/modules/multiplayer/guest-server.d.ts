import { RoomService } from './room-service.js';
import { WorkspaceReader } from './workspace-reader.js';
import type { CompassContextPayload } from './types.js';
export declare const DEFAULT_GUEST_PORT = 4322;
export interface GuestServerOptions {
    roomService: RoomService;
    workspaceReader: WorkspaceReader;
    getCompassContext?: () => Promise<CompassContextPayload>;
    publicDir?: string;
}
/**
 * Isolated HTTP + RFC 6455 WebSocket server for multiplayer guests.
 * Serves ONLY `/join`, guest assets, `/room/*`, and `/room/ws`, keeping Host-only
 * Code Compass endpoints physically unreachable from guest/tunnel traffic.
 */
export declare class GuestServer {
    private readonly roomService;
    private readonly workspaceReader;
    private readonly getCompassContext;
    private readonly publicDir;
    private readonly wsServer;
    private server;
    private port;
    private unsubEvent;
    private unsubKick;
    constructor(options: GuestServerOptions);
    getPort(): number | null;
    start(preferredPort?: number): Promise<number>;
    stop(): Promise<void>;
    private handleUpgrade;
    private handleHttp;
    private serveStaticAsset;
}
