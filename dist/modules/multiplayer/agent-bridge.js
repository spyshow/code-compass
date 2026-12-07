import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execAgentApi, isAntigravityAgentAvailable } from '../ai/antigravity-agent.js';
import { generateText } from '../ai/gemini-client.js';
import { isAIConfigured } from '../ai/settings.js';
import { getConversationMetadata } from '../workspace.js';
const DEFAULT_TAIL_INTERVAL_MS = 1500;
const DEFAULT_TAIL_TIMEOUT_MS = 120000;
const DEFAULT_ACTIVITY_STALE_MS = 120000;
const IGNORED_ENTRY_TYPES = new Set(['GENERIC', 'SYSTEM_MESSAGE', 'USER_MESSAGE']);
function extractTextFromParts(parts) {
    if (!Array.isArray(parts))
        return '';
    return parts
        .filter((p) => p && !p.thought && typeof p.text === 'string')
        .map((p) => p.text)
        .join('')
        .trim();
}
function extractTranscriptAssistantText(entry) {
    if (!entry || typeof entry !== 'object')
        return null;
    const source = typeof entry.source === 'string' ? entry.source.toUpperCase() : '';
    const type = typeof entry.type === 'string' ? entry.type.toUpperCase() : '';
    const role = typeof entry.role === 'string' ? entry.role.toLowerCase() : '';
    if (source === 'SYSTEM' || source === 'USER' || role === 'system' || role === 'user') {
        return null;
    }
    if (type && IGNORED_ENTRY_TYPES.has(type)) {
        return null;
    }
    const isModelEntry = source === 'MODEL' ||
        role === 'assistant' ||
        role === 'model' ||
        type === 'PLANNER_RESPONSE' ||
        type === 'ASSISTANT_RESPONSE' ||
        type === 'MODEL_RESPONSE' ||
        type === 'RESPONSE' ||
        type === 'ASSISTANT' ||
        type === 'MODEL';
    if (!isModelEntry) {
        return null;
    }
    // Intermediate tool-calling turns emit PLANNER_RESPONSE entries with tool_calls;
    // wait for the final assistant response without pending tool_calls.
    if (Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
        return null;
    }
    let text = '';
    if (typeof entry.content === 'string') {
        text = entry.content.trim();
    }
    else if (typeof entry.text === 'string') {
        text = entry.text.trim();
    }
    else if (typeof entry.message === 'string') {
        text = entry.message.trim();
    }
    else if (Array.isArray(entry.parts)) {
        text = extractTextFromParts(entry.parts);
    }
    else if (Array.isArray(entry.content)) {
        text = extractTextFromParts(entry.content);
    }
    return text.length > 0 ? text : null;
}
function readAppendedBytes(filePath, offset) {
    const stat = fs.statSync(filePath);
    if (stat.size <= offset) {
        return { chunk: '', nextOffset: stat.size < offset ? stat.size : offset };
    }
    const length = stat.size - offset;
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(filePath, 'r');
    try {
        const bytesRead = fs.readSync(fd, buffer, 0, length, offset);
        return {
            chunk: buffer.subarray(0, bytesRead).toString('utf8'),
            nextOffset: offset + bytesRead
        };
    }
    finally {
        fs.closeSync(fd);
    }
}
function classifyTranscriptActivity(entry) {
    if (!entry || typeof entry !== 'object')
        return null;
    // Final assistant response without pending tool_calls marks turn completion
    if (extractTranscriptAssistantText(entry) !== null) {
        return 'idle';
    }
    const status = typeof entry.status === 'string' ? entry.status.toUpperCase() : '';
    if (status === 'RUNNING' || status === 'PENDING' || status === 'IN_PROGRESS') {
        return 'thinking';
    }
    const source = typeof entry.source === 'string' ? entry.source.toUpperCase() : '';
    const type = typeof entry.type === 'string' ? entry.type.toUpperCase() : '';
    const role = typeof entry.role === 'string' ? entry.role.toLowerCase() : '';
    if (type === 'USER_INPUT' ||
        type === 'USER_MESSAGE' ||
        source === 'USER_EXPLICIT' ||
        source === 'USER' ||
        role === 'user') {
        return 'thinking';
    }
    if (type === 'GENERIC') {
        return 'thinking';
    }
    if (Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
        return 'thinking';
    }
    return null;
}
function readTailLines(filePath, maxBytes = 65536) {
    const stat = fs.statSync(filePath);
    if (stat.size <= 0)
        return [];
    const start = Math.max(0, stat.size - maxBytes);
    const length = stat.size - start;
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(filePath, 'r');
    try {
        const bytesRead = fs.readSync(fd, buffer, 0, length, start);
        const text = buffer.subarray(0, bytesRead).toString('utf8');
        const lines = text.split(/\r?\n/);
        // Drop first line if we started mid-file since it may be truncated
        if (start > 0 && lines.length > 0) {
            lines.shift();
        }
        return lines.map((l) => l.trim()).filter(Boolean);
    }
    finally {
        fs.closeSync(fd);
    }
}
function extractConversationId(res) {
    if (!res || typeof res !== 'object')
        return undefined;
    const candidate = res.conversationId ??
        res.conversation_id ??
        res.response?.conversationId ??
        res.response?.conversation_id ??
        res.response?.newConversation?.conversationId ??
        res.response?.new_conversation?.conversation_id;
    return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined;
}
/**
 * 3-Tier AI Agent Bridge for Code Compass Multiplayer Rooms:
 * 1. Antigravity live conversation via `agentapi send-message` + `transcript.jsonl` tailing
 * 2. Gemini REST API fallback via `generateText`
 * 3. MCP-queued fallback for external connected agents
 */
export class AgentBridge {
    deps;
    conversationId;
    activeTailTimer = null;
    activityMonitorTimer = null;
    tailGeneration = 0;
    constructor(deps = {}, initialConversationId) {
        const defaultTranscriptDir = process.env.ANTIGRAVITY_APP_DATA_DIR
            ? path.join(process.env.ANTIGRAVITY_APP_DATA_DIR, 'brain')
            : path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
        const defaultResolveProjectId = async (convId) => {
            if (deps.execAgentApi) {
                return undefined;
            }
            try {
                const data = await getConversationMetadata(convId);
                const metaEvent = data?.response?.conversationMetadata || data?.response?.conversation_metadata;
                const meta = metaEvent?.metadata;
                const resolved = meta?.projectId || meta?.project_id;
                return typeof resolved === 'string' && resolved.trim() ? resolved.trim() : undefined;
            }
            catch {
                return undefined;
            }
        };
        this.deps = {
            execAgentApi: deps.execAgentApi ?? ((args, projectId) => execAgentApi(args, projectId)),
            isAgentAvailable: deps.isAgentAvailable ?? isAntigravityAgentAvailable,
            generateText: deps.generateText ?? ((sys, prompt) => generateText(sys, prompt)),
            isGeminiConfigured: deps.isGeminiConfigured ?? isAIConfigured,
            resolveProjectId: deps.resolveProjectId ?? defaultResolveProjectId,
            transcriptBaseDir: deps.transcriptBaseDir ?? defaultTranscriptDir,
            tailIntervalMs: deps.tailIntervalMs ?? DEFAULT_TAIL_INTERVAL_MS,
            tailTimeoutMs: deps.tailTimeoutMs ?? DEFAULT_TAIL_TIMEOUT_MS,
            activityStaleMs: deps.activityStaleMs ?? DEFAULT_ACTIVITY_STALE_MS
        };
        this.setConversationId(initialConversationId);
    }
    setConversationId(conversationId) {
        const trimmed = conversationId?.trim();
        this.conversationId = trimmed ? trimmed : undefined;
    }
    getConversationId() {
        return this.conversationId;
    }
    detectMode() {
        if (this.deps.isAgentAvailable()) {
            return 'antigravity';
        }
        if (this.deps.isGeminiConfigured()) {
            return 'gemini';
        }
        return 'mcp';
    }
    formatPromptForAgent(authorName, prompt, attachments) {
        const header = `[Multiplayer • @${authorName}] ${prompt}`;
        if (!attachments || attachments.length === 0) {
            return header;
        }
        const attachmentLines = attachments.map((a) => `[Attached ${a.source}: ${a.title}] ${a.summary}`);
        return `${header}\n${attachmentLines.join('\n')}`;
    }
    async dispatchPrompt(input) {
        const mode = this.detectMode();
        const formatted = this.formatPromptForAgent(input.authorName, input.prompt, input.attachments);
        if (mode === 'antigravity') {
            await this.dispatchAntigravity(formatted, input);
            return 'antigravity';
        }
        if (mode === 'gemini') {
            await this.dispatchGemini(formatted, input);
            return 'gemini';
        }
        input.onOutput(`Prompt from @${input.authorName} has been queued for any connected MCP agent (use multiplayer_get_messages to read and multiplayer_post_update to reply).`, true);
        input.onStatus('idle', 'mcp');
        return 'mcp';
    }
    async dispatchAntigravity(formattedPrompt, input) {
        this.stopTailing();
        const generation = ++this.tailGeneration;
        input.onStatus('thinking', 'antigravity');
        const getTranscriptPath = (convId) => path.join(this.deps.transcriptBaseDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
        const invoke = async (args, projectId) => {
            const res = await this.deps.execAgentApi(args, projectId);
            if (res === null) {
                throw new Error('agentapi returned no result');
            }
            if (res && typeof res === 'object' && typeof res.error === 'string' && res.error.trim()) {
                throw new Error(res.error.trim());
            }
            return res;
        };
        const existingConvId = this.conversationId;
        if (existingConvId) {
            const transcriptPath = getTranscriptPath(existingConvId);
            let offset = 0;
            try {
                if (fs.existsSync(transcriptPath)) {
                    offset = fs.statSync(transcriptPath).size;
                }
            }
            catch {
                offset = 0;
            }
            let projectId;
            try {
                projectId = await this.deps.resolveProjectId(existingConvId);
            }
            catch {
                projectId = undefined;
            }
            try {
                try {
                    await invoke(['send-message', '--as-user', existingConvId, formattedPrompt], projectId);
                }
                catch (asUserErr) {
                    const msg = String(asUserErr?.message || asUserErr || '').toLowerCase();
                    if (msg.includes('as-user') || msg.includes('unknown flag') || msg.includes('sidecar')) {
                        await invoke(['send-message', existingConvId, formattedPrompt], projectId);
                    }
                    else {
                        throw asUserErr;
                    }
                }
            }
            catch (err) {
                input.onOutput(`Failed to send prompt to Antigravity agent: ${err?.message || 'agentapi returned no result'}`, true);
                input.onStatus('idle', 'antigravity');
                return;
            }
            // If disposed or superseded while execAgentApi was running, do not start a stale tailer.
            if (generation !== this.tailGeneration) {
                return;
            }
            this.startTailing(transcriptPath, offset, generation, input);
            return;
        }
        let createdConvId;
        try {
            const res = await invoke([
                'new-conversation',
                '--title',
                `Multiplayer: ${input.workspaceName}`,
                formattedPrompt
            ]);
            createdConvId = extractConversationId(res);
        }
        catch (err) {
            input.onOutput(`Failed to start Antigravity conversation: ${err?.message || 'agentapi returned no result'}`, true);
            input.onStatus('idle', 'antigravity');
            return;
        }
        if (!createdConvId) {
            input.onOutput('Failed to start Antigravity conversation: no conversationId returned.', true);
            input.onStatus('idle', 'antigravity');
            return;
        }
        this.conversationId = createdConvId;
        // If disposed or superseded while execAgentApi was running, do not start a stale tailer.
        if (generation !== this.tailGeneration) {
            return;
        }
        this.startTailing(getTranscriptPath(createdConvId), 0, generation, input);
    }
    startTailing(transcriptPath, initialOffset, generation, input) {
        let offset = initialOffset;
        let remainder = '';
        const startedAt = Date.now();
        let lastActivityAt = startedAt;
        const finish = (emitTimeoutNotice) => {
            this.stopTailing();
            if (emitTimeoutNotice) {
                input.onOutput('Timed out waiting for Antigravity agent response in conversation transcript.', true);
            }
            input.onStatus('idle', 'antigravity');
        };
        const poll = () => {
            if (generation !== this.tailGeneration) {
                this.stopTailing();
                return;
            }
            try {
                if (fs.existsSync(transcriptPath)) {
                    const { chunk, nextOffset } = readAppendedBytes(transcriptPath, offset);
                    offset = nextOffset;
                    if (chunk) {
                        lastActivityAt = Date.now();
                        const combined = remainder + chunk;
                        const lines = combined.split(/\r?\n/);
                        remainder = '';
                        let emittedReply = false;
                        for (let i = 0; i < lines.length; i++) {
                            const line = lines[i].trim();
                            if (!line)
                                continue;
                            try {
                                const entry = JSON.parse(line);
                                const text = extractTranscriptAssistantText(entry);
                                if (text) {
                                    input.onOutput(text);
                                    emittedReply = true;
                                }
                            }
                            catch {
                                // Keep trailing incomplete JSON line for the next poll tick
                                if (i === lines.length - 1) {
                                    remainder = lines[i];
                                }
                            }
                        }
                        if (emittedReply) {
                            finish(false);
                            return;
                        }
                    }
                }
            }
            catch {
                // Ignore transient file read errors during concurrent writes
            }
            const now = Date.now();
            if (now - lastActivityAt >= this.deps.tailTimeoutMs ||
                now - startedAt >= this.deps.tailTimeoutMs * 4) {
                finish(true);
            }
        };
        this.activeTailTimer = setInterval(poll, this.deps.tailIntervalMs);
        if (typeof this.activeTailTimer.unref === 'function') {
            this.activeTailTimer.unref();
        }
    }
    async dispatchGemini(formattedPrompt, input) {
        input.onStatus('thinking', 'gemini');
        const recentLines = input.recentMessages
            .slice(-12)
            .map((m) => `[${m.kind}] ${m.authorName}: ${m.content}`)
            .join('\n');
        const systemInstruction = [
            `You are the AI coding collaborator for the "${input.workspaceName}" workspace in a Code Compass multiplayer room.`,
            'Provide clear, concise, technically accurate responses grounded in the room context.'
        ].join(' ');
        const userPrompt = recentLines
            ? `Recent room messages:\n${recentLines}\n\nNew prompt:\n${formattedPrompt}`
            : formattedPrompt;
        try {
            const reply = await this.deps.generateText(systemInstruction, userPrompt);
            input.onOutput(reply.trim() || '(Empty response from Gemini)');
        }
        catch (err) {
            input.onOutput(`Gemini agent error: ${err?.message || String(err)}`, true);
        }
        finally {
            input.onStatus('idle', 'gemini');
        }
    }
    /**
     * Passively monitors the linked Antigravity conversation's `transcript.jsonl`
     * so remote guests see live `thinking` / `idle` status even when the Host chats
     * directly with the AI in Antigravity's main IDE pane.
     */
    startActivityMonitor(onStatus) {
        this.stopActivityMonitor();
        if (!this.deps.isAgentAvailable()) {
            return;
        }
        let monitoredConvId;
        let offset = 0;
        let remainder = '';
        let currentStatus = 'idle';
        let lastActiveAt = 0;
        const getTranscriptPath = (convId) => path.join(this.deps.transcriptBaseDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
        const setStatusIfChanged = (next) => {
            if (next !== currentStatus) {
                currentStatus = next;
                onStatus(next, 'antigravity');
            }
        };
        const syncToConversation = (convId) => {
            monitoredConvId = convId;
            remainder = '';
            offset = 0;
            const transcriptPath = getTranscriptPath(convId);
            try {
                if (!fs.existsSync(transcriptPath))
                    return;
                const stat = fs.statSync(transcriptPath);
                offset = stat.size;
                const tailLines = readTailLines(transcriptPath);
                for (let i = tailLines.length - 1; i >= 0; i -= 1) {
                    try {
                        const entry = JSON.parse(tailLines[i]);
                        const detected = classifyTranscriptActivity(entry);
                        if (detected !== null) {
                            if (detected === 'thinking' && Date.now() - stat.mtimeMs < this.deps.activityStaleMs) {
                                lastActiveAt = stat.mtimeMs;
                                setStatusIfChanged('thinking');
                            }
                            else {
                                setStatusIfChanged('idle');
                            }
                            break;
                        }
                    }
                    catch {
                        // Skip malformed line
                    }
                }
            }
            catch {
                // Ignore transient read errors
            }
        };
        const tick = () => {
            const convId = this.conversationId;
            if (!convId)
                return;
            const transcriptPath = getTranscriptPath(convId);
            // While an active Multiplayer prompt dispatch is tailing, let it own status updates
            // and keep our offset synced so we don't replay its lines afterward.
            if (this.activeTailTimer) {
                monitoredConvId = convId;
                remainder = '';
                try {
                    if (fs.existsSync(transcriptPath)) {
                        offset = fs.statSync(transcriptPath).size;
                    }
                }
                catch {
                    // Ignore
                }
                currentStatus = 'thinking';
                lastActiveAt = Date.now();
                return;
            }
            if (convId !== monitoredConvId) {
                syncToConversation(convId);
                return;
            }
            try {
                if (fs.existsSync(transcriptPath)) {
                    const { chunk, nextOffset } = readAppendedBytes(transcriptPath, offset);
                    offset = nextOffset;
                    if (chunk) {
                        const combined = remainder + chunk;
                        const lines = combined.split(/\r?\n/);
                        remainder = '';
                        let nextState = null;
                        for (let i = 0; i < lines.length; i += 1) {
                            const line = lines[i].trim();
                            if (!line)
                                continue;
                            try {
                                const entry = JSON.parse(line);
                                const detected = classifyTranscriptActivity(entry);
                                if (detected !== null) {
                                    nextState = detected;
                                }
                            }
                            catch {
                                if (i === lines.length - 1) {
                                    remainder = lines[i];
                                }
                            }
                        }
                        if (nextState === 'thinking') {
                            lastActiveAt = Date.now();
                            setStatusIfChanged('thinking');
                        }
                        else if (nextState === 'idle') {
                            setStatusIfChanged('idle');
                        }
                    }
                }
            }
            catch {
                // Ignore transient read errors
            }
            if (currentStatus === 'thinking' && Date.now() - lastActiveAt >= this.deps.activityStaleMs) {
                setStatusIfChanged('idle');
            }
        };
        if (this.conversationId) {
            syncToConversation(this.conversationId);
        }
        this.activityMonitorTimer = setInterval(tick, this.deps.tailIntervalMs);
        if (typeof this.activityMonitorTimer.unref === 'function') {
            this.activityMonitorTimer.unref();
        }
    }
    stopActivityMonitor() {
        if (this.activityMonitorTimer) {
            clearInterval(this.activityMonitorTimer);
            this.activityMonitorTimer = null;
        }
    }
    stopTailing() {
        if (this.activeTailTimer) {
            clearInterval(this.activeTailTimer);
            this.activeTailTimer = null;
        }
    }
    dispose() {
        this.tailGeneration++;
        this.stopTailing();
        this.stopActivityMonitor();
    }
}
