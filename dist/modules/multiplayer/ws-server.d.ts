import * as http from 'node:http';
import * as net from 'node:net';
export declare const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export declare const MAX_WS_PAYLOAD_BYTES: number;
export interface DecodedWsFrame {
    fin: boolean;
    opcode: number;
    masked: boolean;
    payload: Buffer;
}
export interface DecodeWsFramesResult {
    frames: DecodedWsFrame[];
    remaining: Buffer;
    errorCode?: number;
}
/**
 * Encodes a single RFC 6455 server-to-client (unmasked) WebSocket frame.
 */
export declare function encodeWsFrame(opcode: number, payload?: Buffer): Buffer;
/**
 * Decodes zero or more RFC 6455 frames from a buffered byte stream.
 */
export declare function decodeWsFrames(buffer: Buffer, maxPayloadBytes?: number, requireMasked?: boolean): DecodeWsFramesResult;
export declare class WsClient<TMeta = Record<string, any>> {
    readonly id: string;
    meta: TMeta;
    missedPongs: number;
    private readonly socket;
    private readonly maxPayloadBytes;
    private closed;
    private closeSent;
    private started;
    private recvBuffer;
    private fragmentedChunks;
    private fragmentedBytes;
    private messageListeners;
    private closeListeners;
    private destroyTimer;
    constructor(socket: net.Socket, meta: TMeta, maxPayloadBytes?: number, id?: string);
    get isClosed(): boolean;
    onMessage(cb: (text: string) => void): void;
    onClose(cb: (code: number, reason: string) => void): void;
    sendText(text: string): void;
    sendJson(data: unknown): void;
    ping(data?: Buffer): void;
    close(code?: number, reason?: string): void;
    /**
     * Attaches socket listeners and processes any bytes already received during HTTP upgrade.
     * Called by WsServer after onConnect has registered client listeners.
     */
    start(head?: Buffer): void;
    destroySocket(): void;
    private writeRaw;
    private handleData;
    private emitMessage;
    private markClosed;
}
export declare class WsServer<TMeta = Record<string, any>> {
    private readonly heartbeatIntervalMs;
    private readonly maxPayloadBytes;
    private readonly clients;
    private heartbeatTimer;
    constructor(options?: {
        heartbeatIntervalMs?: number;
        maxPayloadBytes?: number;
    });
    handleUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer, meta: TMeta, onConnect: (client: WsClient<TMeta>) => void): boolean;
    getClients(): WsClient<TMeta>[];
    broadcastJson(data: unknown, predicate?: (client: WsClient<TMeta>) => boolean): void;
    closeAll(code?: number, reason?: string): void;
    private ensureHeartbeatTimer;
    private tickHeartbeat;
}
