import type { SafeFileContent, WorkspaceDiffSnapshot, WorkspaceTreeEntry } from './types.js';
export declare class WorkspaceReader {
    private readonly workspaceRoot;
    private watchTimer;
    private watchGeneration;
    private lastSnapshotHash;
    constructor(workspacePath: string);
    getWorkspaceRoot(): string;
    private getPinnedRoot;
    private normalizeForCompare;
    private isWithinRoot;
    isBlockedPath(relPath: string): boolean;
    resolveSafePath(relPath: string): string;
    listTree(maxDepth?: number, maxEntries?: number): WorkspaceTreeEntry[];
    readFileSafe(relPath: string): SafeFileContent;
    private execGit;
    private unquoteGitPath;
    private truncateDiff;
    private buildUntrackedPreview;
    getGitDiffSnapshot(): Promise<WorkspaceDiffSnapshot>;
    startWatcher(onDiffChange: (snapshot: WorkspaceDiffSnapshot) => void, intervalMs?: number): void;
    stopWatcher(): void;
}
