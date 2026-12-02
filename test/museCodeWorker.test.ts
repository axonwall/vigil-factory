import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MuseCodeWorker, museMachineNote, reasoningEffortOf, turnDurationMsOf, turnStatus, turnTerminalOf, usageFromMuse,
  type MuseClientLike, type MuseRunResultLike, type MuseSessionLike,
} from '../src/museCodeWorker.ts';

const REPO_URL = 'https://github.com/o/r';

/** Complete completed-turn params, with overrides: the SDK's TurnCompletedParams
 *  needs a session, a source range, a turn id, and a view cursor. */
type CompletedParams = Extract<MuseRunResultLike['outcome'], { kind: 'completed' }>['params'];
type UnqueuedParams = Extract<MuseRunResultLike['outcome'], { kind: 'unqueued' }>['params'];

/** A dummy source range: the provenance token every completed/unqueued turn carries. */
const SOURCE_RANGE: CompletedParams['sourceRange'] = {
  first: { id: 'rec-1', sequence: 1 },
  last: { id: 'rec-1', sequence: 1 },
  stream: { id: 'run-1', kind: 'run' },
};

function completedParams(over: Partial<CompletedParams> = {}): CompletedParams {
  return { sessionId: 'sess-1', sourceRange: SOURCE_RANGE, turnId: 'turn-1', viewCursor: '0', terminal: 'completed', ...over };
}

function unqueuedParams(over: Partial<UnqueuedParams> = {}): UnqueuedParams {
  return { commandId: 'cmd-1', sessionId: 'sess-1', sourceRange: SOURCE_RANGE, turnId: 'turn-1', viewCursor: '0', ...over };
}

/** A canned turn result: completed, with a PR URL and token usage. */
function finishedResult(text: string): MuseRunResultLike {
  return {
    outcome: { kind: 'completed', params: completedParams({ durationMs: 1234 }), observedStart: true },
    finalText: text,
    usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 5 },
  };
}

describe('usageFromMuse', () => {
  it('maps the turn usage without double-counting the SDK cachedTokens', () => {
    expect(usageFromMuse({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 10, cacheWriteTokens: 5 })).toEqual({
      inputTokens: 100, outputTokens: 50, cacheWriteTokens: 5, cacheReadTokens: 10, totalTokens: 165,
    });
    expect(usageFromMuse({ inputTokens: 7, outputTokens: 3 })).toEqual({
      inputTokens: 7, outputTokens: 3, cacheWriteTokens: 0, cacheReadTokens: 0, totalTokens: 10,
    });
  });
});

describe('turnStatus', () => {
  it('reads the terminal off a completed turn', () => {
    expect(turnStatus(finishedResult('done'))).toEqual({ status: 'FINISHED' });
    expect(turnStatus({ outcome: { kind: 'completed', params: completedParams({ terminal: 'failed' }), observedStart: true }, finalText: '' })).toEqual({ status: 'ERROR', reason: 'turn ended failed' });
    expect(turnStatus({ outcome: { kind: 'completed', params: completedParams({ terminal: 'cancelled' }), observedStart: true }, finalText: '' })).toEqual({ status: 'CANCELLED', reason: 'turn cancelled' });
  });

  it('a failed turn with an error surfaces the kind and message', () => {
    expect(turnStatus({
      outcome: { kind: 'completed', params: completedParams({ terminal: 'failed', error: { kind: 'authRequired', message: 'API key rejected (401)', retryable: false } }), observedStart: true },
      finalText: '',
    })).toEqual({
      status: 'ERROR',
      reason: 'turn ended failed (authRequired: API key rejected (401)); not retryable',
      failureKind: 'authRequired',
      failureMessage: 'API key rejected (401)',
    });
    // No error, but the runtime left a reason: that is the detail.
    expect(turnStatus({
      outcome: { kind: 'completed', params: completedParams({ terminal: 'failed', reason: 'host died' }), observedStart: true },
      finalText: '',
    })).toEqual({ status: 'ERROR', reason: 'turn ended failed (host died)' });
  });

  it('a launch failure reads as a turn that never launched', () => {
    expect(turnStatus({
      outcome: { kind: 'completed', params: completedParams({ terminal: 'failed', error: { kind: 'launchError', message: 'spawn ENOENT', retryable: false } }), observedStart: false },
      finalText: '',
    })).toEqual({
      status: 'ERROR',
      reason: 'turn ended failed (launchError: spawn ENOENT); turn never launched; not retryable',
      failureKind: 'launchError',
      failureMessage: 'spawn ENOENT',
    });
  });

  it('an unqueued turn was cancelled; a terminal-less one is an error', () => {
    expect(turnStatus({ outcome: { kind: 'unqueued', params: unqueuedParams() }, finalText: undefined })).toEqual({ status: 'CANCELLED', reason: 'turn was unqueued before it ran' });
    expect(turnStatus({ outcome: { kind: 'terminalUnknown' }, finalText: undefined })).toEqual({ status: 'ERROR', reason: 'turn ended without a terminal (terminalUnknown)' });
  });

  it('turnTerminalOf and turnDurationMsOf read the params, or nothing', () => {
    expect(turnTerminalOf({ kind: 'completed', params: completedParams({ terminal: 'failed' }), observedStart: true })).toBe('failed');
    expect(turnTerminalOf({ kind: 'unqueued', params: unqueuedParams() })).toBeUndefined();
    expect(turnDurationMsOf({ kind: 'completed', params: completedParams({ durationMs: 1234 }), observedStart: true })).toBe(1234);
    expect(turnDurationMsOf({ kind: 'terminalUnknown' })).toBeUndefined();
  });
});

describe('reasoningEffortOf', () => {
  it('maps effort and reasoning_effort; drops what the SDK has no word for', () => {
    expect(reasoningEffortOf({ id: 'm', params: { effort: 'medium' } })).toBe('medium');
    expect(reasoningEffortOf({ id: 'm', params: { reasoning_effort: 'high' } })).toBe('high');
    expect(reasoningEffortOf({ id: 'm', params: { effort: 'turbo' } })).toBeUndefined();
    expect(reasoningEffortOf({ id: 'm', params: { thinking: 'true' } })).toBeUndefined();
    expect(reasoningEffortOf(null)).toBeUndefined();
  });
});

describe('museMachineNote', () => {
  it('tells a PR run to push and open the PR with gh', () => {
    const note = museMachineNote({ repoUrl: REPO_URL, ref: 'abc123', branch: 'factory/123-fix-the-thing-abcdef01', pushOnly: false });
    expect(note).toContain('factory/123-fix-the-thing-abcdef01');
    expect(note).toContain('gh pr create');
  });

  it('tells a read-only session to change nothing', () => {
    const note = museMachineNote({ repoUrl: REPO_URL, ref: 'abc123', branch: null });
    expect(note).toContain('makes no changes to the repository');
    expect(note).not.toContain('gh pr create');
  });

  it('tells a handback to stay on the PR branch', () => {
    const note = museMachineNote({ repoUrl: REPO_URL, ref: null, branch: 'fix-branch', prUrl: 'https://github.com/o/r/pull/9' });
    expect(note).toContain('the head of https://github.com/o/r/pull/9');
    expect(note).toContain('Do not open another PR');
  });
});

describe('MuseCodeWorker with a fake SDK host', () => {
  // The worker clones the target repo; the clone source is a temp repo on
  // disk, reached through git's insteadOf so no network is involved.
  let source: string;
  let workRoot: string;
  let head: string;
  const envKeys = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1', 'GIT_CONFIG_KEY_2', 'GIT_CONFIG_VALUE_2', 'META_API_KEY'];
  const savedEnv = new Map<string, string | undefined>();

  function git(args: string[], cwd: string): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  }

  beforeEach(() => {
    for (const k of envKeys) savedEnv.set(k, process.env[k]);
    source = mkdtempSync(resolve(tmpdir(), 'factory-muse-source-'));
    workRoot = mkdtempSync(resolve(tmpdir(), 'factory-muse-work-'));
    git(['init', '-b', 'main'], source);
    writeFileSync(resolve(source, 'README.md'), '# r\n');
    git(['-c', 'user.name=Tester', '-c', 'user.email=t@example.com', 'add', '.'], source);
    git(['-c', 'user.name=Tester', '-c', 'user.email=t@example.com', 'commit', '-m', 'init'], source);
    head = git(['rev-parse', 'HEAD'], source);
    // Clone https://github.com/o/r from the temp repo, and answer the
    // worker's identity read without touching `gh`.
    process.env['GIT_CONFIG_COUNT'] = '3';
    process.env['GIT_CONFIG_KEY_0'] = `url.${source}.insteadOf`;
    process.env['GIT_CONFIG_VALUE_0'] = 'https://github.com/o/r';
    process.env['GIT_CONFIG_KEY_1'] = 'user.name';
    process.env['GIT_CONFIG_VALUE_1'] = 'Tester';
    process.env['GIT_CONFIG_KEY_2'] = 'user.email';
    process.env['GIT_CONFIG_VALUE_2'] = 't@example.com';
  });

  afterEach(() => {
    for (const k of envKeys) {
      const v = savedEnv.get(k);
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  /** A fake SDK host whose turns the test drives with deferreds. */
  function fakeHost(behaviors: ((input: string, signal?: AbortSignal) => Promise<MuseRunResultLike>)[]) {
    const runs: { input: string; signal: AbortSignal | undefined }[] = [];
    const queue = [...behaviors];
    const last = behaviors[behaviors.length - 1]!;
    let closes = 0;
    const session: MuseSessionLike = {
      sessionId: 'sess-1',
      run(input: string, options?: { signal?: AbortSignal }) {
        const behavior = queue.shift() ?? last;
        runs.push({ input, signal: options?.signal });
        return behavior(input, options?.signal);
      },
    };
    const client: MuseClientLike = {
      async startSession() { return session; },
      async close() { closes += 1; },
    };
    return { client, runs, closes: () => closes };
  }

  function worker(spawnClient: (bin: string) => Promise<MuseClientLike>, maxRunMinutes = 90, log?: (msg: string) => void) {
    return new MuseCodeWorker({
      bin: 'muse',
      repoUrl: REPO_URL,
      startingRef: head,
      model: null,
      maxRunMinutes,
      workRoot,
      ghToken: null,
      spawnClient,
      ...(log ? { log } : {}),
    });
  }

  it('start kicks the first turn off without awaiting it; awaitResult reads the PR and the usage', async () => {
    let resolveTurn!: (r: MuseRunResultLike) => void;
    const turn = new Promise<MuseRunResultLike>((res) => { resolveTurn = res; });
    const host = fakeHost([() => turn]);
    const w = worker(async () => host.client);
    const handle = await w.start('Do the thing', { autoCreatePR: true, name: 'factory: #123 Fix the thing' });
    expect(host.runs).toHaveLength(1);
    expect(host.runs[0]!.input).toContain('Do the thing');
    expect(host.runs[0]!.input).toContain('local clone of https://github.com/o/r');
    const awaiting = w.awaitResult(handle);
    resolveTurn(finishedResult('Done. See https://github.com/o/r/pull/7'));
    const result = await awaiting;
    expect(result.status).toBe('FINISHED');
    expect(result.prUrl).toBe('https://github.com/o/r/pull/7');
    expect(result.branch).toMatch(/^factory\/123-fix-the-thing-[0-9a-f]{8}$/);
    expect(result.durationMs).toBe(1234);
    expect(await w.usage(handle.agentId)).toEqual({
      inputTokens: 10, outputTokens: 20, cacheWriteTokens: 0, cacheReadTokens: 5, totalTokens: 35,
    });
  });

  it('a failed turn with an auth error surfaces the kind and message, in the result and the log', async () => {
    const lines: string[] = [];
    const host = fakeHost([async () => ({
      outcome: { kind: 'completed', params: completedParams({ terminal: 'failed', error: { kind: 'authRequired', message: 'API key rejected (401)', retryable: false } }), observedStart: false },
      finalText: 'I could not start.',
    })]);
    const w = worker(async () => host.client, 90, (m) => lines.push(m));
    const handle = await w.start('Do the thing', { autoCreatePR: false });
    const result = await w.awaitResult(handle);
    expect(result.status).toBe('ERROR');
    expect(result.failureKind).toBe('authRequired');
    expect(result.failureMessage).toBe('API key rejected (401)');
    const logged = lines.join('\n');
    expect(logged).toContain('authRequired: API key rejected (401)');
    expect(logged).toContain('final text: I could not start.');
  });

  it('a run that never ends gets one wrap-up turn, then reports overBudget', async () => {
    const hanging = (_input: string, signal?: AbortSignal) => new Promise<MuseRunResultLike>((_res, rej) => {
      signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
    });
    const host = fakeHost([
      hanging,
      async () => finishedResult('Wrapped up. See https://github.com/o/r/pull/8'),
    ]);
    const w = worker(async () => host.client, 0.001); // ~60ms budget
    const handle = await w.start('Do the thing', { autoCreatePR: true, name: 'factory: #123 Fix the thing' });
    const result = await w.awaitResult(handle);
    expect(result.status).toBe('FINISHED');
    expect(result.overBudget).toBe(true);
    expect(result.prUrl).toBe('https://github.com/o/r/pull/8');
    expect(host.runs).toHaveLength(2);
    expect(host.runs[1]!.input).toContain('Your time budget has run out');
  });

  it('cancel aborts the turn', async () => {
    const hanging = (_input: string, signal?: AbortSignal) => new Promise<MuseRunResultLike>((_res, rej) => {
      signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
    });
    const host = fakeHost([hanging]);
    const w = worker(async () => host.client);
    const handle = await w.start('Do the thing', { autoCreatePR: false });
    await w.cancel(handle);
    await expect(w.awaitResult(handle)).rejects.toThrow();
  });

  it('check proves the host starts and names the missing auth', async () => {
    const host = fakeHost([async () => finishedResult('')]);
    process.env['META_API_KEY'] = 'test-key';
    const w = worker(async () => host.client);
    await expect(w.check()).resolves.toMatch(/META_API_KEY is set/);
    expect(host.closes()).toBe(1);

    delete process.env['META_API_KEY'];
    await expect(w.check()).rejects.toThrow(/META_API_KEY is not set/);

    const broken = worker(async () => { throw new Error('spawn ENOENT'); });
    process.env['META_API_KEY'] = 'test-key';
    await expect(broken.check()).rejects.toThrow(/not runnable as "muse serve"/);
  });
});
