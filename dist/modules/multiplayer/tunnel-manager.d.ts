import { type ChildProcess, type SpawnOptions } from 'child_process';
import * as os from 'os';
import type { TunnelInfo } from './types.js';
export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
export type NetworkInterfacesFn = () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
export interface TunnelManagerOptions {
    spawnFn?: SpawnFn;
    networkInterfacesFn?: NetworkInterfacesFn;
    startupTimeoutMs?: number;
}
/**
 * Discovers non-internal IPv4 LAN URLs for the given local HTTP port,
 * falling back to http://127.0.0.1:<port> when no LAN interface is present.
 */
export declare function getLanUrls(port: number, networkInterfacesFn?: NetworkInterfacesFn): string[];
/**
 * Manages optional public access tunnels for Code Compass multiplayer rooms
 * (managed `cloudflared` quick-tunnel or user-provided custom URL).
 */
export declare class TunnelManager {
    private readonly spawnFn;
    private readonly networkInterfacesFn;
    private readonly startupTimeoutMs;
    private child;
    private startupTimer;
    private pendingCancel;
    private localPort?;
    private info;
    constructor(options?: TunnelManagerOptions);
    getInfo(localPort?: number): TunnelInfo;
    startCloudflared(localPort: number): Promise<TunnelInfo>;
    setCustomUrl(rawUrl: string): TunnelInfo;
    stop(): TunnelInfo;
    private killChild;
}
