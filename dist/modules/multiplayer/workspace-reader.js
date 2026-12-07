import * as crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
const MAX_PREVIEW_BYTES = 250 * 1024;
const MAX_DIFF_BYTES = 200 * 1024;
const BINARY_CHECK_BYTES = 8192;
const UNTRACKED_PREVIEW_LINES = 50;
const GIT_TIMEOUT_MS = 4000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const BLOCKED_BASENAME_PATTERNS = [
    /^\.env(\.|$)/i,
    /\.(pem|key|p12|pfx|jks)$/i,
    /^id_(rsa|ed25519|ecdsa)(\.|$)/i,
    /(secret|credential|password|token\.json)/i
];
export class WorkspaceReader {
    workspaceRoot;
    watchTimer = null;
    watchGeneration = 0;
    lastSnapshotHash = null;
    constructor(workspacePath) {
        const resolved = path.resolve(workspacePath);
        try {
            this.workspaceRoot = fs.realpathSync(resolved);
        }
        catch {
            this.workspaceRoot = resolved;
        }
    }
    getWorkspaceRoot() {
        return this.workspaceRoot;
    }
    getPinnedRoot() {
        try {
            return fs.realpathSync(this.workspaceRoot);
        }
        catch {
            return this.workspaceRoot;
        }
    }
    normalizeForCompare(targetPath) {
        return process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
    }
    isWithinRoot(rootPath, candidatePath) {
        const normRoot = this.normalizeForCompare(path.resolve(rootPath));
        const normCandidate = this.normalizeForCompare(path.resolve(candidatePath));
        const rel = path.relative(normRoot, normCandidate);
        return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    }
    isBlockedPath(relPath) {
        const normalized = relPath.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+|\/+$/g, '');
        if (!normalized) {
            return false;
        }
        const segments = normalized.split('/').filter((s) => s.length > 0 && s !== '.');
        for (const seg of segments) {
            const checkSeg = process.platform === 'win32' ? seg.toLowerCase() : seg;
            if (checkSeg === '.git' || checkSeg === 'node_modules') {
                return true;
            }
        }
        const basename = path.posix.basename(normalized);
        return BLOCKED_BASENAME_PATTERNS.some((pattern) => pattern.test(basename));
    }
    resolveSafePath(relPath) {
        if (typeof relPath !== 'string' || relPath.trim().length === 0) {
            throw new Error('Path must be a non-empty relative path');
        }
        if (relPath.includes('\0')) {
            throw new Error('Path contains illegal NUL byte');
        }
        if (/%(2e|2f|5c|00)/i.test(relPath)) {
            throw new Error('URL-encoded path traversal is blocked');
        }
        try {
            const decoded = decodeURIComponent(relPath);
            if (decoded.includes('\0') ||
                decoded.startsWith('/') ||
                decoded.startsWith('\\') ||
                /^[a-zA-Z]:/.test(decoded) ||
                decoded.split(/[/\\]/).includes('..')) {
                throw new Error('URL-encoded path traversal is blocked');
            }
        }
        catch (err) {
            if (err instanceof Error && err.message === 'URL-encoded path traversal is blocked') {
                throw err;
            }
            // Malformed % sequences are checked below as literal path segments.
        }
        if (path.isAbsolute(relPath) ||
            relPath.startsWith('/') ||
            relPath.startsWith('\\') ||
            /^[a-zA-Z]:/.test(relPath)) {
            throw new Error('Absolute paths are not allowed');
        }
        if (this.isBlockedPath(relPath)) {
            throw new Error('Access to sensitive path is blocked');
        }
        const pinnedRoot = this.getPinnedRoot();
        const candidate = path.resolve(pinnedRoot, relPath);
        if (!this.isWithinRoot(pinnedRoot, candidate)) {
            throw new Error('Path traversal outside workspace is blocked');
        }
        const normalizedRel = path.relative(pinnedRoot, candidate).replace(/\\/g, '/');
        if (!normalizedRel || normalizedRel === '.') {
            throw new Error('Path must point to a file or subdirectory inside the workspace');
        }
        if (this.isBlockedPath(normalizedRel)) {
            throw new Error('Access to sensitive path is blocked');
        }
        let lstat = null;
        try {
            lstat = fs.lstatSync(candidate);
        }
        catch (err) {
            if (err?.code !== 'ENOENT') {
                throw err;
            }
        }
        if (lstat) {
            const realCandidate = fs.realpathSync(candidate);
            if (!this.isWithinRoot(pinnedRoot, realCandidate)) {
                throw new Error('Symlink escape outside workspace is blocked');
            }
            const realRel = path.relative(pinnedRoot, realCandidate).replace(/\\/g, '/');
            if (realRel && this.isBlockedPath(realRel)) {
                throw new Error('Access to sensitive path is blocked');
            }
            return realCandidate;
        }
        // Even if the leaf does not exist, verify nearest existing ancestor is not an escaping symlink.
        let ancestor = path.dirname(candidate);
        while (ancestor && this.isWithinRoot(pinnedRoot, ancestor)) {
            if (fs.existsSync(ancestor)) {
                const realAncestor = fs.realpathSync(ancestor);
                if (!this.isWithinRoot(pinnedRoot, realAncestor)) {
                    throw new Error('Symlink escape outside workspace is blocked');
                }
                break;
            }
            const parent = path.dirname(ancestor);
            if (parent === ancestor) {
                break;
            }
            ancestor = parent;
        }
        return candidate;
    }
    listTree(maxDepth = 4, maxEntries = 500) {
        const pinnedRoot = this.getPinnedRoot();
        if (!fs.existsSync(pinnedRoot)) {
            return [];
        }
        const entries = [];
        const visitedDirs = new Set([this.normalizeForCompare(pinnedRoot)]);
        const walk = (dirPath, relDir, depth) => {
            if (entries.length >= maxEntries) {
                return;
            }
            let dirents;
            try {
                dirents = fs.readdirSync(dirPath, { withFileTypes: true });
            }
            catch {
                return;
            }
            const items = [];
            for (const dirent of dirents) {
                const relPath = relDir ? `${relDir}/${dirent.name}` : dirent.name;
                if (this.isBlockedPath(relPath)) {
                    continue;
                }
                const fullPath = path.join(dirPath, dirent.name);
                let lstat;
                try {
                    lstat = fs.lstatSync(fullPath);
                }
                catch {
                    continue;
                }
                let realPath = fullPath;
                let stat = lstat;
                if (lstat.isSymbolicLink()) {
                    try {
                        realPath = fs.realpathSync(fullPath);
                        if (!this.isWithinRoot(pinnedRoot, realPath)) {
                            continue;
                        }
                        const realRel = path.relative(pinnedRoot, realPath).replace(/\\/g, '/');
                        if (realRel && this.isBlockedPath(realRel)) {
                            continue;
                        }
                        stat = fs.statSync(fullPath);
                    }
                    catch {
                        continue;
                    }
                }
                items.push({
                    name: dirent.name,
                    relPath,
                    fullPath,
                    realPath,
                    isDir: stat.isDirectory(),
                    isFile: stat.isFile(),
                    size: stat.size
                });
            }
            items.sort((a, b) => {
                if (a.isDir !== b.isDir) {
                    return a.isDir ? -1 : 1;
                }
                return a.name.localeCompare(b.name);
            });
            for (const item of items) {
                if (entries.length >= maxEntries) {
                    return;
                }
                if (item.isDir) {
                    const normReal = this.normalizeForCompare(item.realPath);
                    if (visitedDirs.has(normReal)) {
                        continue;
                    }
                    entries.push({
                        name: item.name,
                        path: item.relPath,
                        type: 'directory'
                    });
                    if (depth < maxDepth && entries.length < maxEntries) {
                        visitedDirs.add(normReal);
                        walk(item.fullPath, item.relPath, depth + 1);
                    }
                }
                else if (item.isFile) {
                    entries.push({
                        name: item.name,
                        path: item.relPath,
                        type: 'file',
                        size: item.size
                    });
                }
            }
        };
        walk(pinnedRoot, '', 1);
        return entries;
    }
    readFileSafe(relPath) {
        const safePath = this.resolveSafePath(relPath);
        const pinnedRoot = this.getPinnedRoot();
        const normalizedRel = path.relative(pinnedRoot, path.resolve(pinnedRoot, relPath)).replace(/\\/g, '/');
        let stat;
        try {
            stat = fs.statSync(safePath);
        }
        catch (err) {
            if (err?.code === 'ENOENT') {
                throw new Error(`File not found: ${normalizedRel}`);
            }
            throw err;
        }
        if (!stat.isFile()) {
            throw new Error(`Path is not a regular file: ${normalizedRel}`);
        }
        if (stat.size > MAX_PREVIEW_BYTES) {
            throw new Error('File exceeds 250 KB read-only preview limit');
        }
        const buf = fs.readFileSync(safePath);
        if (buf.subarray(0, BINARY_CHECK_BYTES).includes(0)) {
            throw new Error('Binary files cannot be previewed');
        }
        const content = buf.toString('utf8');
        const lines = content.length === 0 ? 0 : content.split(/\r\n|\r|\n/).length;
        return {
            path: normalizedRel,
            content,
            size: stat.size,
            lines
        };
    }
    async execGit(args, cwd) {
        const { stdout } = await execFileAsync('git', args, {
            cwd,
            timeout: GIT_TIMEOUT_MS,
            maxBuffer: GIT_MAX_BUFFER,
            windowsHide: true
        });
        return stdout;
    }
    unquoteGitPath(rawPath) {
        let p = rawPath.trim();
        if (p.startsWith('"') && p.endsWith('"') && p.length >= 2) {
            p = p.slice(1, -1).replace(/\\(["\\])/g, '$1');
        }
        return p.replace(/\\/g, '/');
    }
    truncateDiff(diff) {
        const buf = Buffer.from(diff, 'utf8');
        if (buf.byteLength <= MAX_DIFF_BYTES) {
            return diff;
        }
        return `${buf.subarray(0, MAX_DIFF_BYTES).toString('utf8')}\n... [diff truncated at 200 KB]`;
    }
    buildUntrackedPreview(relPath) {
        try {
            const safePath = this.resolveSafePath(relPath);
            const stat = fs.statSync(safePath);
            if (stat.isDirectory()) {
                return `[untracked directory: ${relPath}]`;
            }
            if (!stat.isFile()) {
                return `[untracked entry: ${relPath}]`;
            }
            if (stat.size > MAX_PREVIEW_BYTES) {
                return `[untracked file exceeds 250 KB preview limit: ${relPath}]`;
            }
            const buf = fs.readFileSync(safePath);
            if (buf.subarray(0, BINARY_CHECK_BYTES).includes(0)) {
                return `[untracked binary file: ${relPath}]`;
            }
            const rawLines = buf.toString('utf8').split(/\r\n|\r|\n/);
            const previewLines = rawLines.slice(0, UNTRACKED_PREVIEW_LINES).map((line) => `+ ${line}`);
            if (rawLines.length > UNTRACKED_PREVIEW_LINES) {
                previewLines.push(`... (+${rawLines.length - UNTRACKED_PREVIEW_LINES} more lines)`);
            }
            return `--- /dev/null\n+++ b/${relPath}\n${previewLines.join('\n')}`;
        }
        catch {
            return `[untracked file: ${relPath}]`;
        }
    }
    async getGitDiffSnapshot() {
        const pinnedRoot = this.getPinnedRoot();
        const updatedAt = new Date().toISOString();
        if (!fs.existsSync(pinnedRoot)) {
            this.lastSnapshotHash = 'none';
            return { isGitRepo: false, hash: 'none', files: [], updatedAt };
        }
        try {
            const inside = await this.execGit(['rev-parse', '--is-inside-work-tree'], pinnedRoot);
            if (inside.trim() !== 'true') {
                this.lastSnapshotHash = 'none';
                return { isGitRepo: false, hash: 'none', files: [], updatedAt };
            }
        }
        catch {
            this.lastSnapshotHash = 'none';
            return { isGitRepo: false, hash: 'none', files: [], updatedAt };
        }
        let branch = 'HEAD';
        try {
            branch = (await this.execGit(['rev-parse', '--abbrev-ref', 'HEAD'], pinnedRoot)).trim() || 'HEAD';
        }
        catch {
            try {
                branch = (await this.execGit(['symbolic-ref', '--short', 'HEAD'], pinnedRoot)).trim() || 'HEAD';
            }
            catch {
                branch = 'HEAD';
            }
        }
        const hasHead = await this.execGit(['rev-parse', '--verify', 'HEAD'], pinnedRoot)
            .then(() => true)
            .catch(() => false);
        let statusOut = '';
        try {
            statusOut = await this.execGit(['status', '--porcelain'], pinnedRoot);
        }
        catch {
            statusOut = '';
        }
        const files = [];
        const statusLinesForHash = [];
        for (const line of statusOut.split(/\r?\n/)) {
            if (line.length < 4) {
                continue;
            }
            const xy = line.slice(0, 2);
            const rawTarget = line.slice(3);
            const targetPart = rawTarget.includes(' -> ') ? rawTarget.split(' -> ').pop() : rawTarget;
            const filePath = this.unquoteGitPath(targetPart);
            if (!filePath || this.isBlockedPath(filePath)) {
                continue;
            }
            statusLinesForHash.push(`${xy} ${filePath}`);
            let diff = '';
            if (xy === '??') {
                diff = this.buildUntrackedPreview(filePath);
            }
            else {
                try {
                    if (hasHead) {
                        diff = await this.execGit(['diff', 'HEAD', '--', filePath], pinnedRoot);
                    }
                    else {
                        diff = await this.execGit(['diff', '--cached', '--', filePath], pinnedRoot);
                        if (!diff) {
                            diff = await this.execGit(['diff', '--', filePath], pinnedRoot);
                        }
                    }
                }
                catch (err) {
                    if (typeof err?.stdout === 'string' && err.stdout.length > 0) {
                        diff = err.stdout;
                    }
                    else {
                        diff = `[diff unavailable for ${filePath}]`;
                    }
                }
            }
            files.push({
                path: filePath,
                status: xy.trim() || xy,
                diff: this.truncateDiff(diff)
            });
        }
        const hasher = crypto.createHash('sha1');
        hasher.update(branch);
        hasher.update('\n');
        hasher.update(statusLinesForHash.join('\n'));
        for (const file of files) {
            hasher.update('\n');
            hasher.update(file.path);
            hasher.update('\0');
            hasher.update(file.status);
            hasher.update('\0');
            hasher.update(file.diff);
        }
        const hash = hasher.digest('hex');
        this.lastSnapshotHash = hash;
        return {
            isGitRepo: true,
            branch,
            hash,
            files,
            updatedAt
        };
    }
    startWatcher(onDiffChange, intervalMs = 2000) {
        this.stopWatcher();
        const generation = ++this.watchGeneration;
        let lastHash = this.lastSnapshotHash;
        let isPolling = false;
        this.watchTimer = setInterval(async () => {
            if (isPolling || generation !== this.watchGeneration) {
                return;
            }
            isPolling = true;
            try {
                const snapshot = await this.getGitDiffSnapshot();
                if (generation !== this.watchGeneration) {
                    return;
                }
                if (lastHash === null) {
                    lastHash = snapshot.hash;
                    return;
                }
                if (snapshot.hash !== lastHash) {
                    lastHash = snapshot.hash;
                    onDiffChange(snapshot);
                }
            }
            catch {
                // Ignore transient git polling errors; next tick will retry.
            }
            finally {
                isPolling = false;
            }
        }, intervalMs);
        this.watchTimer.unref();
    }
    stopWatcher() {
        this.watchGeneration++;
        if (this.watchTimer) {
            clearInterval(this.watchTimer);
            this.watchTimer = null;
        }
    }
}
