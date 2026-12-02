import { describe, expect, it } from 'vitest';
import { FallbackWorker, isMachineWideFailure, MACHINE_WIDE_FAILURE_KINDS, type WorkerSwitch } from '../src/fallback.ts';
import type { CodingWorker, RunHandle, RunResult, StartOptions, WorkerKind } from '../src/types.ts';

/** A complete run result, with overrides: `branch`, `prUrl`, and
 *  `durationMs` are required on RunResult (nullable, never absent). */
function result(over: Partial<RunResult> & { status: RunResult['status'] }): RunResult {
  return { resultText: '', branch: undefined, prUrl: undefined, durationMs: undefined, ...over };
}

/** A fake runtime: its runs return whatever the test staged, its sessions
 *  record where they started and whether they were closed. */
class FakeWorker implements CodingWorker {
  readonly kind: WorkerKind;
  readonly startingRef = 'abc123';
  readonly runsEndWithProcess = true;
  started: string[] = [];
  closed: string[] = [];
  continued: string[] = [];
  closeAllCalls = 0;
  closeAllThrows: Error | null = null;
  startThrows: Error | null = null;
  /** The result the next start's run returns, captured at start time. */
  nextResult: RunResult = result({ status: 'FINISHED', resultText: 'done' });
  private sessions = new Map<string, { runId: string; result: RunResult; closed: boolean }>();
  private n = 0;

  constructor(kind: WorkerKind) {
    this.kind = kind;
  }

  async start(_prompt: string, _opts: StartOptions = {}): Promise<RunHandle> {
    if (this.startThrows) throw this.startThrows;
    this.n += 1;
    const agentId = `${this.kind}-agent-${this.n}`;
    const runId = `${this.kind}-run-${this.n}`;
    this.sessions.set(agentId, { runId, result: this.nextResult, closed: false });
    this.started.push(agentId);
    return { agentId, runId };
  }

  async continueRun(handle: RunHandle, _instruction: string): Promise<RunHandle> {
    this.continued.push(handle.agentId);
    return { agentId: handle.agentId, runId: `${handle.runId}-followup` };
  }

  async awaitResult(handle: RunHandle): Promise<RunResult> {
    const session = this.sessions.get(handle.agentId);
    if (!session) throw new Error(`unknown session ${handle.agentId}`);
    return session.result;
  }

  async usage(_agentId: string): Promise<undefined> {
    return undefined;
  }

  async cancel(_handle: RunHandle): Promise<void> {}

  opaqueRunNote(_handle: RunHandle): string {
    return `fake ${this.kind} gave no reason`;
  }

  async done(handle: RunHandle): Promise<void> {
    const session = this.sessions.get(handle.agentId);
    if (session) {
      session.closed = true;
      this.closed.push(handle.agentId);
    }
  }

  async closeAll(): Promise<void> {
    this.closeAllCalls += 1;
    if (this.closeAllThrows) throw this.closeAllThrows;
    for (const session of this.sessions.values()) session.closed = true;
  }

  sessionClosed(agentId: string): boolean {
    return this.sessions.get(agentId)?.closed ?? false;
  }
}

const MACHINE_WIDE: RunResult = result({
  status: 'ERROR',
  failureKind: 'authRequired',
  failureMessage: 'API key rejected (401)',
});
const PROMPT_SPECIFIC: RunResult = result({
  status: 'ERROR',
  resultText: 'the task was too big',
  failureKind: 'stepLimit',
});
const UNCLASSIFIED: RunResult = result({ status: 'ERROR', resultText: 'the agent fumbled' });

describe('isMachineWideFailure', () => {
  it('every named machine-wide kind counts, and only those', () => {
    for (const kind of MACHINE_WIDE_FAILURE_KINDS) {
      expect(isMachineWideFailure(result({ status: 'ERROR', failureKind: kind }))).toBe(true);
    }
    for (const kind of ['stepLimit', 'contextOverflow', 'mcpLinkError', 'reasoningReplayRefused']) {
      expect(isMachineWideFailure(result({ status: 'ERROR', failureKind: kind }))).toBe(false);
    }
  });

  it('a failure with no kind, a finished run, and a cancelled run are not machine-wide', () => {
    expect(isMachineWideFailure(UNCLASSIFIED)).toBe(false);
    expect(isMachineWideFailure(result({ status: 'FINISHED', resultText: 'done' }))).toBe(false);
    expect(isMachineWideFailure(result({ status: 'CANCELLED' }))).toBe(false);
  });
});

describe('FallbackWorker', () => {
  function chain(
    kinds: WorkerKind[] = ['muse-code', 'antigravity'],
    buildThrows: Partial<Record<WorkerKind, Error>> = {},
  ): { fb: FallbackWorker; workers: Record<string, FakeWorker>; switches: WorkerSwitch[]; logs: string[] } {
    const workers: Record<string, FakeWorker> = {};
    for (const kind of kinds) workers[kind] = new FakeWorker(kind);
    const switches: WorkerSwitch[] = [];
    const logs: string[] = [];
    const fb = new FallbackWorker({
      chain: kinds,
      primary: workers[kinds[0]!]!,
      startingRef: 'abc123',
      build: async (kind) => {
        const err = buildThrows[kind];
        if (err) throw err;
        return workers[kind]!;
      },
      log: (m) => logs.push(m),
      onSwitch: (s) => switches.push(s),
    });
    return { fb, workers, switches, logs };
  }

  it('throws on an empty chain', () => {
    expect(() => new FallbackWorker({
      chain: [],
      primary: new FakeWorker('muse-code'),
      startingRef: null,
      build: async () => new FakeWorker('antigravity'),
    })).toThrow(/chain is empty/);
  });

  it('runs on the primary while it works, and switches never', async () => {
    const { fb, workers, switches } = chain();
    const a = await fb.start('groom #1');
    const b = await fb.start('groom #2');
    expect(workers['muse-code']!.started).toEqual([a.agentId, b.agentId]);
    expect(workers['antigravity']!.started).toEqual([]);
    expect(switches).toEqual([]);
    expect(fb.currentKind).toBe('muse-code');
  });

  it('switches to the fallback on the first machine-wide failure, and the remaining phases start there', async () => {
    const { fb, workers, switches, logs } = chain();
    const primary = workers['muse-code']!;
    const fallback = workers['antigravity']!;
    primary.nextResult = MACHINE_WIDE;
    const first = await fb.start('groom #1');
    const result = await fb.awaitResult(first);
    expect(result.status).toBe('ERROR');
    expect(switches).toHaveLength(1);
    expect(switches[0]).toMatchObject({ from: 'muse-code', to: 'antigravity', reason: 'authRequired: API key rejected (401)' });
    expect(typeof switches[0]!.at).toBe('string');
    expect(logs.join('\n')).toContain('worker fallback: muse-code failed machine-wide (authRequired: API key rejected (401))');
    expect(fb.currentKind).toBe('antigravity');

    const second = await fb.start('groom #2');
    expect(fallback.started).toEqual([second.agentId]);
    expect(primary.started).toHaveLength(1);
    expect(fb.kindFor(first.agentId)).toBe('muse-code');
    expect(fb.kindFor(second.agentId)).toBe('antigravity');
  });

  it('does not switch on a prompt-specific failure, with or without a kind', async () => {
    const { fb, workers, switches } = chain();
    const primary = workers['muse-code']!;
    primary.nextResult = PROMPT_SPECIFIC;
    const first = await fb.start('groom #1');
    expect(await fb.awaitResult(first)).toBe(PROMPT_SPECIFIC);
    primary.nextResult = UNCLASSIFIED;
    const second = await fb.start('groom #2');
    expect(await fb.awaitResult(second)).toBe(UNCLASSIFIED);
    expect(primary.started).toHaveLength(2);
    expect(workers['antigravity']!.started).toEqual([]);
    expect(switches).toEqual([]);
    expect(fb.currentKind).toBe('muse-code');
  });

  it('a start that throws retries the same prompt on the fallback', async () => {
    const { fb, workers, switches } = chain();
    const primary = workers['muse-code']!;
    const fallback = workers['antigravity']!;
    primary.startThrows = new Error('spawn ENOENT');
    const handle = await fb.start('groom #1');
    expect(fallback.started).toEqual([handle.agentId]);
    expect(primary.started).toEqual([]);
    expect(switches).toHaveLength(1);
    expect(switches[0]).toMatchObject({ from: 'muse-code', to: 'antigravity' });
    expect(switches[0]!.reason).toContain('start failed on muse-code: spawn ENOENT');
  });

  it('when the fallback also fails machine-wide, new starts fail fast and no more sessions burn', async () => {
    const { fb, workers } = chain();
    const primary = workers['muse-code']!;
    const fallback = workers['antigravity']!;
    primary.nextResult = MACHINE_WIDE;
    fallback.nextResult = MACHINE_WIDE;
    const first = await fb.start('groom #1');
    expect((await fb.awaitResult(first)).status).toBe('ERROR');
    expect(fb.currentKind).toBe('antigravity');
    const second = await fb.start('groom #2');
    expect((await fb.awaitResult(second)).status).toBe('ERROR');
    expect(fb.currentKind).toBeNull();
    await expect(fb.start('groom #3')).rejects.toThrow(/no worker left in the chain/);
    // One session on each worker: the failure was observed once per worker,
    // and the third groom never started anywhere.
    expect(primary.started).toHaveLength(1);
    expect(fallback.started).toHaveLength(1);
    await fb.closeAll();
    expect(primary.sessionClosed(first.agentId)).toBe(true);
    expect(fallback.sessionClosed(second.agentId)).toBe(true);
  });

  it('a follow-up and a done stay on the session\'s own worker after a switch', async () => {
    const { fb, workers } = chain();
    const primary = workers['muse-code']!;
    const fallback = workers['antigravity']!;
    const first = await fb.start('groom #1');
    primary.nextResult = MACHINE_WIDE;
    const second = await fb.start('groom #2');
    await fb.awaitResult(second);
    expect(fb.currentKind).toBe('antigravity');
    await fb.continueRun(first, 'fix the checks');
    expect(primary.continued).toEqual([first.agentId]);
    expect(fallback.continued).toEqual([]);
    await fb.done(first);
    expect(primary.closed).toEqual([first.agentId]);
    expect(fallback.closed).toEqual([]);
    await fb.done(second);
    expect(primary.closed).toEqual([first.agentId, second.agentId]);
  });

  it('a fallback that cannot be built is skipped for the next one', async () => {
    const { fb, workers, switches, logs } = chain(
      ['muse-code', 'claude-code', 'antigravity'],
      { 'claude-code': new Error('claude binary not found') },
    );
    const primary = workers['muse-code']!;
    primary.nextResult = MACHINE_WIDE;
    const first = await fb.start('groom #1');
    await fb.awaitResult(first);
    expect(switches).toHaveLength(1);
    expect(switches[0]).toMatchObject({ from: 'muse-code', to: 'antigravity' });
    expect(logs.join('\n')).toContain('worker claude-code unavailable as a fallback: claude binary not found');
    expect(fb.currentKind).toBe('antigravity');
  });

  it('closeAll closes every built worker and never throws', async () => {
    const { fb, workers } = chain();
    const primary = workers['muse-code']!;
    const fallback = workers['antigravity']!;
    primary.nextResult = MACHINE_WIDE;
    const first = await fb.start('groom #1');
    await fb.awaitResult(first);
    const second = await fb.start('groom #2');
    fallback.closeAllThrows = new Error('close failed');
    await expect(fb.closeAll()).resolves.toBeUndefined();
    expect(primary.closeAllCalls).toBe(1);
    expect(fallback.closeAllCalls).toBe(1);
    expect(primary.sessionClosed(first.agentId)).toBe(true);
    expect(fallback.sessionClosed(second.agentId)).toBe(false);
  });
});
