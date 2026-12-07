import type { MCPToolDefinition, MCPToolResult } from '../../types.js';
import type { MultiplayerModule } from './index.js';
export declare function createMultiplayerTools(): MCPToolDefinition[];
export declare function createMultiplayerToolHandler(mod: MultiplayerModule): (name: string, args: Record<string, any>) => Promise<MCPToolResult>;
