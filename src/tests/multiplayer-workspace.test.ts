import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { WorkspaceReader } from '../modules/multiplayer/workspace-reader.js';
import type { WorkspaceDiffSnapshot } from '../modules/multiplayer/types.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function removeDirSafe(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Fallback for Windows read-only .git objects or transient handles
    try {
      if (fs.existsSync(dirPath)) {
        for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
          const full = path.join(dirPath, entry.name);
          if (entry.isDirectory()) {
            removeDirSafe(full);
          } else {
            try {
              fs.chmodSync(full, 0o666);
            } catch {
              // ignore
            }
          }
        }
        fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    } catch {
      // ignore temp cleanup failure on Windows
    }
  }
}

describe('WorkspaceReader', () => {
  let repoDir: string;
  let outsideDir: string;

  beforeEach(() => {
    repoDir = createTempDir('cc-ws-repo-');
    outsideDir = createTempDir('cc-ws-outside-');
  });

  afterEach(() => {
    removeDirSafe(repoDir);
    removeDirSafe(outsideDir);
  });

  it('reads a valid source file and lists tree skipping .git, node_modules, and sensitive files', () => {
    fs.mkdirSync(path.join(repoDir, 'src', 'utils'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'node_modules', 'pkg'), { recursive: true });

    fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export const x = 1;\nexport const y = 2;\n');
    fs.writeFileSync(path.join(repoDir, 'src', 'utils', 'helper.ts'), 'export function ok() { return true; }\n');
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Project\n');
    fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET=123\n');
    fs.writeFileSync(path.join(repoDir, '.git', 'config'), '[core]\n');
    fs.writeFileSync(path.join(repoDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};\n');

    const reader = new WorkspaceReader(repoDir);
    assert.strictEqual(
      reader.getWorkspaceRoot().toLowerCase(),
      fs.realpathSync(path.resolve(repoDir)).toLowerCase()
    );

    const file = reader.readFileSafe('src/index.ts');
    assert.strictEqual(file.path, 'src/index.ts');
    assert.strictEqual(file.content, 'export const x = 1;\nexport const y = 2;\n');
    assert.strictEqual(file.size, Buffer.byteLength(file.content, 'utf8'));
    assert.strictEqual(file.lines, 3);

    const tree = reader.listTree();
    const paths = tree.map((e) => e.path);

    assert.ok(paths.includes('src'));
    assert.ok(paths.includes('src/utils'));
    assert.ok(paths.includes('src/index.ts'));
    assert.ok(paths.includes('src/utils/helper.ts'));
    assert.ok(paths.includes('README.md'));

    assert.ok(!paths.some((p) => p.includes('.git')));
    assert.ok(!paths.some((p) => p.includes('node_modules')));
    assert.ok(!paths.some((p) => p.includes('.env')));

    // Directories sorted before files at root level
    const rootDirIdx = paths.indexOf('src');
    const rootFileIdx = paths.indexOf('README.md');
    assert.ok(rootDirIdx !== -1 && rootFileIdx !== -1 && rootDirIdx < rootFileIdx);

    // maxEntries cap is respected
    assert.strictEqual(reader.listTree(4, 2).length, 2);
  });

  it('supports deferred workspace creation via fallback path in constructor', () => {
    const deferredDir = path.join(outsideDir, 'created-later');
    const reader = new WorkspaceReader(deferredDir);
    assert.deepStrictEqual(reader.listTree(), []);

    fs.mkdirSync(deferredDir, { recursive: true });
    fs.writeFileSync(path.join(deferredDir, 'hello.txt'), 'world');
    const content = reader.readFileSafe('hello.txt');
    assert.strictEqual(content.content, 'world');
    assert.strictEqual(content.lines, 1);
  });

  it('blocks traversal, absolute paths, sensitive filenames/extensions, binary NUL files, >250KB files, and missing files', () => {
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'node_modules', 'a'), { recursive: true });

    fs.writeFileSync(path.join(outsideDir, 'outside.txt'), 'top secret');
    fs.writeFileSync(path.join(repoDir, '.env'), 'A=1');
    fs.writeFileSync(path.join(repoDir, '.env.production'), 'A=2');
    fs.writeFileSync(path.join(repoDir, 'private.key'), 'KEY');
    fs.writeFileSync(path.join(repoDir, 'cert.pem'), 'PEM');
    fs.writeFileSync(path.join(repoDir, 'secrets.json'), '{}');
    fs.writeFileSync(path.join(repoDir, 'credentials.yaml'), 'user: pass');
    fs.writeFileSync(path.join(repoDir, 'password.txt'), 'hunter2');
    fs.writeFileSync(path.join(repoDir, 'token.json'), '{}');
    fs.writeFileSync(path.join(repoDir, 'id_rsa'), 'RSA');
    fs.writeFileSync(path.join(repoDir, 'id_ed25519.pub'), 'ED25519');
    fs.writeFileSync(path.join(repoDir, '.git', 'config'), '[core]');
    fs.writeFileSync(path.join(repoDir, 'node_modules', 'a', 'index.js'), 'export default 1;');
    fs.writeFileSync(path.join(repoDir, 'src', 'image.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    fs.writeFileSync(path.join(repoDir, 'src', 'large.txt'), 'a'.repeat(250 * 1024 + 1));

    const reader = new WorkspaceReader(repoDir);

    const blockedPaths = [
      '',
      '   ',
      'src/index.ts\0.txt',
      '../outside.txt',
      'src/../../outside.txt',
      '%2e%2e/outside.txt',
      'src/%2e%2e/%2e%2e/outside.txt',
      '/etc/passwd',
      'C:\\Windows\\System32\\drivers\\etc\\hosts',
      path.join(repoDir, 'src', 'image.bin'),
      '.env',
      '.env.production',
      'private.key',
      'cert.pem',
      'secrets.json',
      'credentials.yaml',
      'password.txt',
      'token.json',
      'id_rsa',
      'id_ed25519.pub',
      '.git/config',
      'node_modules/a/index.js'
    ];

    for (const target of blockedPaths) {
      assert.throws(() => reader.resolveSafePath(target), `Expected resolveSafePath to reject: ${target}`);
    }

    assert.throws(() => reader.readFileSafe('src/image.bin'), /Binary files cannot be previewed/);
    assert.throws(() => reader.readFileSafe('src/large.txt'), /250 KB/);
    assert.throws(() => reader.readFileSafe('src/does-not-exist.ts'), /not found|ENOENT/i);
  });

  it('rejects and skips symlinks or junctions escaping workspaceRoot', () => {
    const outsideSecret = path.join(outsideDir, 'outside-secret.txt');
    fs.writeFileSync(outsideSecret, 'outside secret data');
    fs.writeFileSync(path.join(repoDir, 'ok.ts'), 'export const ok = true;\n');

    const linkFile = path.join(repoDir, 'escape-file.txt');
    const linkDir = path.join(repoDir, 'escape-dir');
    let createdFileLink = false;
    let createdDirLink = false;

    try {
      fs.symlinkSync(outsideSecret, linkFile, 'file');
      createdFileLink = true;
    } catch (err: any) {
      if (err?.code !== 'EPERM') throw err;
    }

    try {
      fs.symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      createdDirLink = true;
    } catch (err: any) {
      if (err?.code !== 'EPERM') throw err;
    }

    assert.ok(createdFileLink || createdDirLink, 'Expected at least a file symlink or directory junction to be created');

    const reader = new WorkspaceReader(repoDir);
    const tree = reader.listTree();
    const treePaths = tree.map((e) => e.path);

    assert.ok(treePaths.includes('ok.ts'));
    assert.ok(!treePaths.includes('escape-file.txt'));
    assert.ok(!treePaths.includes('escape-dir'));
    assert.ok(!treePaths.some((p) => p.startsWith('escape-dir/')));

    if (createdFileLink) {
      assert.throws(() => reader.readFileSafe('escape-file.txt'));
    }
    if (createdDirLink) {
      assert.throws(() => reader.readFileSafe('escape-dir/outside-secret.txt'));
    }
  });

  it('returns isGitRepo: false for a non-git directory', async () => {
    fs.writeFileSync(path.join(repoDir, 'hello.ts'), 'console.log("hi");\n');
    const reader = new WorkspaceReader(repoDir);

    const snapshot = await reader.getGitDiffSnapshot();
    assert.strictEqual(snapshot.isGitRepo, false);
    assert.strictEqual(snapshot.hash, 'none');
    assert.deepStrictEqual(snapshot.files, []);
    assert.ok(typeof snapshot.updatedAt === 'string' && snapshot.updatedAt.length > 0);
  });

  it('returns live git diff snapshot and fires watcher once on change before stopping cleanly', async () => {
    runGit(repoDir, ['init']);
    runGit(repoDir, ['config', 'user.name', 'Test User']);
    runGit(repoDir, ['config', 'user.email', 'test@example.com']);

    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), 'export const version = 1;\n');
    runGit(repoDir, ['add', 'src/app.ts']);
    runGit(repoDir, ['commit', '-m', 'initial commit']);

    // Modify tracked file, add untracked normal file, and add blocked sensitive files
    fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), 'export const version = 2;\n');
    fs.writeFileSync(path.join(repoDir, 'src', 'added.ts'), 'export const added = true;\n');
    fs.writeFileSync(path.join(repoDir, '.env'), 'API_KEY=secret\n');
    fs.writeFileSync(path.join(repoDir, 'private.key'), 'KEYDATA\n');

    const reader = new WorkspaceReader(repoDir);
    const snapshot = await reader.getGitDiffSnapshot();

    assert.strictEqual(snapshot.isGitRepo, true);
    assert.ok(snapshot.branch && snapshot.branch.length > 0);
    assert.match(snapshot.hash, /^[0-9a-f]{40}$/);

    const appDiff = snapshot.files.find((f) => f.path === 'src/app.ts');
    assert.ok(appDiff, 'Expected src/app.ts in diff files');
    assert.ok(appDiff.diff.includes('version = 2'), 'Diff should include modification');

    const addedDiff = snapshot.files.find((f) => f.path === 'src/added.ts');
    assert.ok(addedDiff, 'Expected untracked src/added.ts in diff files');
    assert.ok(addedDiff.diff.includes('+ export const added = true;') || addedDiff.diff.includes('+export const added = true;'));

    assert.ok(!snapshot.files.some((f) => f.path === '.env'));
    assert.ok(!snapshot.files.some((f) => f.path === 'private.key'));

    // Watcher test: start watcher, trigger one change, ensure it fires once, then stop cleanly
    const events: WorkspaceDiffSnapshot[] = [];
    reader.startWatcher((snap) => {
      events.push(snap);
    }, 100);

    try {
      fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), 'export const version = 3;\n');

      const deadline = Date.now() + 4000;
      while (events.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }

      assert.strictEqual(events.length, 1, 'Watcher should emit once on change');
      assert.notStrictEqual(events[0].hash, snapshot.hash);
      const updatedAppDiff = events[0].files.find((f) => f.path === 'src/app.ts');
      assert.ok(updatedAppDiff?.diff.includes('version = 3'));

      // Wait another interval without changes -> must remain 1 event
      await new Promise((r) => setTimeout(r, 250));
      assert.strictEqual(events.length, 1, 'Watcher must not emit when hash is unchanged');

      // Stop watcher and modify again -> must not emit
      reader.stopWatcher();
      fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), 'export const version = 4;\n');
      await new Promise((r) => setTimeout(r, 250));
      assert.strictEqual(events.length, 1, 'Watcher must not emit after stopWatcher()');
    } finally {
      reader.stopWatcher();
    }
  });

  it('handles git repo without HEAD commit and truncates large diffs at 200 KB', async () => {
    runGit(repoDir, ['init']);
    runGit(repoDir, ['config', 'user.name', 'Test User']);
    runGit(repoDir, ['config', 'user.email', 'test@example.com']);

    const bigLine = 'x'.repeat(300) + '\n';
    const bigContent = bigLine.repeat(900); // ~270 KB
    fs.writeFileSync(path.join(repoDir, 'big.ts'), bigContent);
    runGit(repoDir, ['add', 'big.ts']);

    const reader = new WorkspaceReader(repoDir);
    const snap = await reader.getGitDiffSnapshot();
    assert.strictEqual(snap.isGitRepo, true);
    const bigEntry = snap.files.find((f) => f.path === 'big.ts');
    assert.ok(bigEntry, 'Expected staged big.ts before first commit');
    assert.ok(
      Buffer.byteLength(bigEntry.diff, 'utf8') <= 200 * 1024 + 64,
      'Diff should be truncated near 200 KB limit'
    );
    assert.ok(bigEntry.diff.includes('truncated at 200 KB'));
  });
});
