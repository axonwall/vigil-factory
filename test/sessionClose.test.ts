import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const commentOnIssue = vi.fn(async (_repo: string, _issue: number, _body: string) => {});
const addIssueLabels = vi.fn(async (_repo: string, _issue: number, _labels: string[]) => {});
const removeIssueLabels = vi.fn(async (_repo: string, _issue: number, _labels: string[]) => {});
const ensureLabel = vi.fn(async (..._args: unknown[]) => {});
const listPrsByLabel = vi.fn(async (..._args: unknown[]) => []);
const closeIssue = vi.fn(async (_repo: string, _issue: number, _reason: string) => {});
vi.mock('../src/github.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/github.ts')>()),
  commentOnIssue: (repo: string, issue: number, body: string) => commentOnIssue(repo, issue, body),
  addIssueLabels: (repo: string, issue: number, labels: string[]) => addIssueLabels(repo, issue, labels),
  removeIssueLabels: (repo: string, issue: number, labels: string[]) => removeIssueLabels(repo, issue, labels),
  ensureLabel: (...args: unknown[]) => ensureLabel(...args),
  listPrsByLabel: (...args: unknown[]) => listPrsByLabel(...args),
  closeIssue: (repo: string, issue: number, reason: string) => closeIssue(repo, issue, reason),
}));

const { groomOne, runSimplifyPhase, goalPass, runPipeline } = await import('../src/controller.ts');
const { FactoryState } = await import('../src/state.ts');
const { Telemetry } = await import('../src/telemetry.ts');
const { GitHubIssueSource } = await import('../src/workSource.ts');
import type { FactoryConfig } from '../src/config.ts';
import type { CodingWorker, RunHandle, RunResult, StartOptions, Task } from '../src/types.ts';

/** A complete run result, with overrides: `branch`, `prUrl`, and
 *  `durationMs` are required on RunResult (nullable, never absent). */
function result(over: Partial<RunResult> & { status: RunResult['status'] }): RunResult {
  return { resultText: '', branch: undefined, prUrl: undefined, durationMs: undefined, ...over };
}

/** A fake runtime: its runs return whatever the test staged, and every
 *  session records whether `done()` closed it. */
class FakeWorker implements CodingWorker {
  readonly startingRef = 'abc123';
  started: RunHandle[] = [];
  closed: string[] = [];
  closeAllCalls = 0;
  /** The result the next started run returns. */
  nextResult: RunResult = result({ status: 'FINISHED' });
  private n = 0;

  async start(_prompt: string, _opts: StartOptions = {}): Promise<RunHandle> {
    this.n += 1;
    const handle = { agentId: `agent-${this.n}`, runId: `run-${this.n}` };
    this.started.push(handle);
    return handle;
  }

  async continueRun(handle: RunHandle, _instruction: string): Promise<RunHandle> {
    return handle;
  }

  async awaitResult(_handle: RunHandle): Promise<RunResult> {
    return this.nextResult;
  }

  async usage(_agentId: string): Promise<undefined> {
    return undefined;
  }

  async cancel(_handle: RunHandle): Promise<void> {}

  opaqueRunNote(_handle: RunHandle): string {
    return 'fake gave no reason';
  }

  async done(handle: RunHandle): Promise<void> {
    this.closed.push(handle.agentId);
  }

  async closeAll(): Promise<void> {
    this.closeAllCalls += 1;
    for (const handle of this.started) {
      if (!this.closed.includes(handle.agentId)) this.closed.push(handle.agentId);
    }
  }
}

function testConfig(): FactoryConfig {
  return {
    repo: { owner: 'o', name: 'r', url: 'https://github.com/o/r' },
    worker: { kind: 'muse-code', fallbacks: ['antigravity'], model: null, models: {}, pollIntervalSeconds: 30, maxRunMinutes: 90, agentEnv: [] },
    labels: { factoryPr: 'factory', issueInProgress: 'factory:wip', groomed: 'factory:groomed', needsWork: 'factory:needs-work', environmentPr: 'factory:env', simplifyPr: 'factory:simplify', reviewPr: 'factory:review', depsPr: 'factory:deps', epic: 'type:epic', blocker: 'factory:blocker', securityPr: 'factory:security', draft: 'factory:draft', grooming: 'factory:grooming', reviewing: 'factory:reviewing', goal: 'factory:goal' },
    groom: { maxPerTick: 5, principlesFile: 'principles.example.md', refileRepos: [] },
    selector: { enabled: false, maxCandidates: 100 },
    environment: { enabled: true, maxPrsPerPass: 3 },
    simplify: { enabled: true },
    review: { enabled: false, maxPerTick: 3, ignoreBranches: [] },
    deps: { enabled: false },
    merge: { bypassApproval: false },
    security: { enabled: false, minSeverity: 'high' },
    goals: { enabled: false, maxPerTick: 1 },
    assignedIssues: { groom: true, implement: false },
    tests: { keep: false },
    verify: {},
    telemetryDir: 'telemetry',
    staleRunHours: 24,
    maxConcurrentJobs: 1,
  };
}

function ctxFor() {
  const dir = mkdtempSync(resolve(tmpdir(), 'factory-close-'));
  const config = testConfig();
  const telemetry = new Telemetry(dir);
  const state = new FactoryState(config, telemetry, dir);
  const source = new GitHubIssueSource(config);
  return { config, telemetry, state, source };
}

function task(n: number, over: Partial<Task> = {}): Task {
  return { id: `o/r#${n}`, issueNumber: n, title: `task ${n}`, body: 'Do the thing.', comments: [], labels: [], assignees: [], url: `https://github.com/o/r/issues/${n}`, ...over };
}

const FAILED: RunResult = result({ status: 'ERROR', resultText: 'the machine is dead' });

describe('a phase closes the session it opened, on success and on failure', () => {
  it('groomOne closes its session whether the groom lands or throws', async () => {
    const ctx = ctxFor();
    const worker = new FakeWorker();
    worker.nextResult = result({ status: 'FINISHED', resultText: 'Well scoped.\n\nVERDICT: groomed' });
    const record = await groomOne(ctx, worker, task(12), 'principles');
    expect(record.verdict).toBe('groomed');
    expect(worker.closed).toEqual(['agent-1']);

    const failing = new FakeWorker();
    failing.nextResult = FAILED;
    await expect(groomOne(ctx, failing, task(13), 'principles')).rejects.toThrow(/groom run ended with status ERROR/);
    expect(failing.closed).toEqual(['agent-1']);
  });

  it('runSimplifyPhase closes its session whether the pass lands or fails', async () => {
    const worker = new FakeWorker();
    worker.nextResult = result({ status: 'FINISHED', resultText: 'nothing to simplify' });
    const record = await runSimplifyPhase(ctxFor(), worker);
    expect(record?.outcome).toBe('no-change');
    expect(worker.closed).toEqual(['agent-1']);

    const failing = new FakeWorker();
    failing.nextResult = FAILED;
    const failed = await runSimplifyPhase(ctxFor(), failing);
    expect(failed?.outcome).toBe('failed');
    expect(failing.closed).toEqual(['agent-1']);
  });

  it('goalPass closes its session whether the pass lands or fails', async () => {
    const ctx = ctxFor();
    const worker = new FakeWorker();
    worker.nextResult = result({ status: 'FINISHED', resultText: '' });
    const record = await goalPass(ctx, worker, task(12, { labels: ['factory:goal'] }), [], 'principles');
    expect(record.outcome).toBe('blocked');
    expect(worker.closed).toEqual(['agent-1']);

    const failing = new FakeWorker();
    failing.nextResult = FAILED;
    const failed = await goalPass(ctx, failing, task(13, { labels: ['factory:goal'] }), [], 'principles');
    expect(failed.outcome).toBe('failed');
    expect(failing.closed).toEqual(['agent-1']);
  });

  it('runPipeline closes its session whether the run opens a PR or throws', async () => {
    const ctx = ctxFor();
    const worker = new FakeWorker();
    worker.nextResult = result({ status: 'FINISHED', resultText: 'cannot build as scoped' });
    const prUrl = await runPipeline(ctx, worker, task(12), undefined, null);
    expect(prUrl).toBeNull();
    expect(ctx.telemetry.runs()).toHaveLength(1);
    expect(ctx.telemetry.runs()[0]!.outcome).toBe('no-pr');
    expect(worker.closed).toEqual(['agent-1']);

    const failing = new FakeWorker();
    failing.nextResult = FAILED;
    await expect(runPipeline(ctx, failing, task(13), undefined, null)).rejects.toThrow(/run ended with status ERROR/);
    expect(failing.closed).toEqual(['agent-1']);
  });
});
