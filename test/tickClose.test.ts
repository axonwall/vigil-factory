import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// A tick with a fake worker, end to end: the tick builds its own worker, so
// the fake has to stand in for the muse-code runtime itself, and the factory
// has to run from a temp root — its own config and telemetry — so the tick
// writes nothing into the repo.
//
// FACTORY_ROOT is read when config.ts first loads, so this file imports
// nothing from src/ statically: the root is set here, the src modules are
// imported dynamically inside the test, and the worker and GitHub modules
// are mocked above that import.
const root = mkdtempSync(resolve(tmpdir(), 'factory-tick-'));
process.env['FACTORY_ROOT'] = root;

const { calls } = vi.hoisted(() => ({
  calls: { started: [] as string[], closed: [] as string[], closeAll: 0 },
}));

vi.mock('../src/github.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/github.ts')>()),
  listOpenIssues: async () => [],
  listPrsByLabel: async () => [],
  listIssuesByLabel: async () => [],
  listOpenPrs: async () => [],
  defaultBranchHead: async () => ({ branch: 'main', sha: 'abc1234567890' }),
}));

/** The muse-code runtime, faked: one session per start, finished at once. */
vi.mock('../src/museCodeWorker.ts', () => ({
  MuseCodeWorker: class {
    readonly startingRef = 'abc1234567890';
    readonly runsEndWithProcess = true;
    async check(): Promise<string> {
      return 'muse serve (fake)';
    }

    async start(_prompt: string, _opts: Record<string, unknown> = {}): Promise<{ agentId: string; runId: string }> {
      const n = calls.started.length + 1;
      const handle = { agentId: `agent-${n}`, runId: `run-${n}` };
      calls.started.push(handle.agentId);
      return handle;
    }

    async continueRun(handle: { agentId: string; runId: string }): Promise<{ agentId: string; runId: string }> {
      return handle;
    }

    async awaitResult(_handle: { agentId: string; runId: string }): Promise<{ status: 'FINISHED'; resultText: string }> {
      return { status: 'FINISHED', resultText: 'nothing to simplify' };
    }

    async usage(): Promise<undefined> {
      return undefined;
    }

    async cancel(): Promise<void> {}

    opaqueRunNote(): string {
      return 'fake gave no reason';
    }

    async done(handle: { agentId: string; runId: string }): Promise<void> {
      calls.closed.push(handle.agentId);
    }

    async closeAll(): Promise<void> {
      calls.closeAll += 1;
      for (const id of calls.started) {
        if (!calls.closed.includes(id)) calls.closed.push(id);
      }
    }
  },
}));

const LABELS = {
  factoryPr: 'factory', issueInProgress: 'factory:wip', groomed: 'factory:groomed', needsWork: 'factory:needs-work',
  environmentPr: 'factory:env', simplifyPr: 'factory:simplify', reviewPr: 'factory:review', depsPr: 'factory:deps',
  epic: 'type:epic', blocker: 'factory:blocker', securityPr: 'factory:security', draft: 'factory:draft',
  grooming: 'factory:grooming', reviewing: 'factory:reviewing', goal: 'factory:goal',
};

describe('a tick with a fake worker', () => {
  it('returns promptly and leaves no sessions open', async () => {
    // No open issues, so nothing to groom or implement; the simplification
    // phase is the one phase that runs a session, and it finds nothing.
    writeFileSync(resolve(root, 'factory.config.json'), JSON.stringify({
      repo: { owner: 'o', name: 'r', url: 'https://github.com/o/r' },
      worker: { kind: 'muse-code', model: null, pollIntervalSeconds: 30, maxRunMinutes: 90, agentEnv: [] },
      labels: LABELS,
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
      telemetryDir: 'telemetry',
      staleRunHours: 24,
      maxConcurrentJobs: 1,
    }));
    const { tick } = await import('../src/controller.ts');
    const { Telemetry } = await import('../src/telemetry.ts');

    await tick({ dryRun: false });

    // The simplify phase ran one session, and the tick returned instead of
    // hanging on it: the session was closed by the phase's done(), and the
    // tick's finally closed the worker besides.
    expect(calls.started).toHaveLength(1);
    expect(calls.closed).toEqual(calls.started);
    expect(calls.closeAll).toBe(1);
    const telemetry = new Telemetry(resolve(root, 'telemetry'));
    expect(telemetry.simplifyPasses()).toHaveLength(1);
    expect(telemetry.simplifyPasses()[0]!.outcome).toBe('no-change');
    expect(telemetry.workerSwitches()).toEqual([]);
  });
});
