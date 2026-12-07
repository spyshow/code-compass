import { normalizeWorkspacePath, getActiveWorkspace } from '../workspace.js';
export function createMultiplayerTools() {
    return [
        {
            name: 'multiplayer_status',
            description: 'Inspect the active Code Compass multiplayer coding session, connected participants, pending AI prompt approvals, and invite/tunnel URLs.',
            inputSchema: {
                type: 'object',
                properties: {}
            }
        },
        {
            name: 'multiplayer_start',
            description: 'Start an isolated Freebuff-style multiplayer coding session for the workspace so teammates can join via invite link and collaborate in real time.',
            inputSchema: {
                type: 'object',
                properties: {
                    workspacePath: {
                        type: 'string',
                        description: 'Workspace root path to pin to this room (defaults to active workspace).'
                    },
                    conversationId: {
                        type: 'string',
                        description: 'Optional Antigravity conversation ID for live AI agent bridging.'
                    },
                    requireHostApproval: {
                        type: 'boolean',
                        description: 'Require Host approval before forwarding guest AI prompts to the agent (defaults to true).'
                    },
                    passcode: {
                        type: 'string',
                        description: 'Optional room passcode required from joining guests.'
                    },
                    port: {
                        type: 'number',
                        description: 'Preferred guest HTTP/WebSocket port (defaults to 4322 or ephemeral fallback).'
                    },
                    hostName: {
                        type: 'string',
                        description: 'Display name shown for the Host participant.'
                    }
                }
            }
        },
        {
            name: 'multiplayer_stop',
            description: 'Stop the active multiplayer coding session, close the isolated Guest HTTP/WebSocket server, and terminate any active tunnel.',
            inputSchema: {
                type: 'object',
                properties: {}
            }
        },
        {
            name: 'multiplayer_get_messages',
            description: 'Retrieve recent team chat, guest AI prompts, and optionally pending approval items from the active multiplayer room.',
            inputSchema: {
                type: 'object',
                properties: {
                    limit: {
                        type: 'number',
                        description: 'Maximum number of recent messages to return (default 50).'
                    },
                    includePending: {
                        type: 'boolean',
                        description: 'Include pending guest prompts awaiting Host approval (default true).'
                    }
                }
            }
        },
        {
            name: 'multiplayer_post_update',
            description: 'Post an AI agent progress update or response directly into the active multiplayer room.',
            inputSchema: {
                type: 'object',
                properties: {
                    message: {
                        type: 'string',
                        description: 'The agent update or response text to broadcast to the room.'
                    },
                    agentStatus: {
                        type: 'string',
                        enum: ['idle', 'thinking'],
                        description: 'Updated agent status indicator shown in the room (defaults to idle).'
                    }
                },
                required: ['message']
            }
        }
    ];
}
export function createMultiplayerToolHandler(mod) {
    return async (name, args) => {
        try {
            switch (name) {
                case 'multiplayer_status': {
                    const status = mod.getHostStatus();
                    return {
                        content: [{ type: 'text', text: JSON.stringify(status, null, 2) }]
                    };
                }
                case 'multiplayer_start': {
                    const wsPath = normalizeWorkspacePath(args.workspacePath || getActiveWorkspace());
                    const info = await mod.startSession({
                        workspacePath: wsPath,
                        conversationId: typeof args.conversationId === 'string' ? args.conversationId : undefined,
                        requireHostApproval: typeof args.requireHostApproval === 'boolean' ? args.requireHostApproval : true,
                        passcode: typeof args.passcode === 'string' ? args.passcode : undefined,
                        port: typeof args.port === 'number' ? args.port : undefined,
                        hostName: typeof args.hostName === 'string' ? args.hostName : undefined
                    });
                    return {
                        content: [{ type: 'text', text: JSON.stringify(info, null, 2) }]
                    };
                }
                case 'multiplayer_stop': {
                    await mod.stopSession();
                    return {
                        content: [
                            {
                                type: 'text',
                                text: JSON.stringify({ stopped: true, status: mod.getHostStatus() }, null, 2)
                            }
                        ]
                    };
                }
                case 'multiplayer_get_messages': {
                    const limit = typeof args.limit === 'number' ? args.limit : 50;
                    const includePending = args.includePending !== false;
                    const payload = mod.getMessagesSnapshot(limit, includePending);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }]
                    };
                }
                case 'multiplayer_post_update': {
                    const text = typeof args.message === 'string' ? args.message.trim() : '';
                    if (!text) {
                        return {
                            isError: true,
                            content: [{ type: 'text', text: 'message is required for multiplayer_post_update.' }]
                        };
                    }
                    const agentStatus = args.agentStatus === 'thinking' ? 'thinking' : 'idle';
                    const posted = mod.postAgentUpdate(text, agentStatus);
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ posted }, null, 2) }]
                    };
                }
                default:
                    return {
                        isError: true,
                        content: [{ type: 'text', text: `Unknown multiplayer tool: ${name}` }]
                    };
            }
        }
        catch (err) {
            return {
                isError: true,
                content: [{ type: 'text', text: err?.message || String(err) }]
            };
        }
    };
}
