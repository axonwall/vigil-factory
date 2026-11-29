import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunBudgetExceeded } from '../src/types.ts';
import {
  MuseQueueWorker, issueNumberFromName, parseDoneMarker, parseQueueItem, phaseFromName, queueBranch, queueItemId, renderQueueItem, slugify,
} from '../src/museQueueWorker.ts';

const REPO_URL = 'https://github.com/o/r';

function git(args: string[], cwd: string = process.cwd()): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/**
 * A temp factory deployment: a repo with an origin the worker can push to,
 * so start/continue/cancel run their real git commands and nothing here is
 * mocked except the issue comments (gh would need the network).
 */
function deployment() {
  const root = mkdtempSync(resolve(tmpdir(), 'factory-queue-'));
  const remote = mkdtempSync(resolve(tmpdir(), 'factory-queue-remote-'));
  git(['init', '--bare', '-b', 'main'], remote);
  git(['init', '-b', 'main'], root);
  writeFileSync(resolve(root, 'factory.config.json'), '{}\n');
  git(['-c', 'user.name=Tester', '-c', 'user.email=t@example.com', 'add', '.'], root);
  git(['-c', 'user.name=Tester', '-c', 'user.email=t@example.com', 'commit', '-m', 'init'], root);
  git(['remote', 'add', 'origin', remote], root);
  git(['push', '-u', 'origin', 'main'], root);
  git(['remote', 'set-head', 'origin', '--auto'], root);
  return { root, remote };
}

function worker(root: string, queuePollMinutes = 5, comments: string[] = []) {
  const posted: { repo: string; issue: number; body: string }[] = [];
  const w = new MuseQueueWorker({
    repoUrl: REPO_URL,
    startingRef: null,
    projectRoot: root,
    queuePollMinutes,
    listIssueComments: async () => comments,
    postIssueComment: async (repo, issue, body) => { posted.push({ repo, issue, body }); },
  });
  return { worker: w, posted };
}

const PROMPT = 'Fix the thing. Verify by running the tests and report what they showed.';

describe('queue item format', () => {
  it('carries front-matter, the issue link, the phase, the full prompt, and the target branch', () => {
    const text = renderQueueItem({
      id: '123-fix-the-thing',
      issueNumber: 123,
      issueUrl: 'https://github.com/o/r/issues/123',
      phase: 'implement',
      branch: 'factory/fix-the-thing-123',
      prompt: PROMPT,
      status: 'open',
    });
    expect(text).toContain('status: open');
    expect(text).toContain('issue: 123');
    expect(text).toContain('phase: implement');
    expect(text).toContain('https://github.com/o/r/issues/123');
    expect(text).toContain(PROMPT);
    expect(text).toContain('factory/fix-the-thing-123');
    expect(text).toContain('## Verification');
    expect(parseQueueItem(text)).toEqual({ status: 'open', issue: 123 });
  });

  it('the done marker yields the PR URL and the evidence', () => {
    const marker = 'Done.\n\nPR: https://github.com/o/r/pull/7\n\nTests: 12 passed.';
    expect(parseDoneMarker(marker, REPO_URL)).toEqual({ prUrl: 'https://github.com/o/r/pull/7', body: marker });
    expect(parseDoneMarker('no link here', REPO_URL).prUrl).toBeUndefined();
  });

  it('names, phases, and ids derive from the run name', () => {
    expect(slugify('factory-groom: #123 Fix the thing!')).toBe('fix-the-thing');
    expect(slugify('factory-goal-7')).toBe('agent');
    expect(issueNumberFromName('factory-groom: #123 Fix the thing')).toBe(123);
    expect(issueNumberFromName('factory-goal-7')).toBe(7);
    expect(issueNumberFromName('factory-select')).toBeNull();
    expect(phaseFromName('factory-groom: #123 x')).toBe('groom');
    expect(phaseFromName('factory-goal-7')).toBe('goal');
    expect(phaseFromName('factory: #123 x')).toBe('implement');
    expect(queueItemId(123, 'fix-the-thing')).toBe('123-fix-the-thing');
    expect(queueBranch('fix-the-thing', 123)).toBe('factory/fix-the-thing-123');
  });
});

describe('MuseQueueWorker against a temp git repo', () => {
  it('start writes the item, commits, and pushes it; a second start returns the same handle', async () => {
    const { root, remote } = deployment();
    const { worker: w } = worker(root);
    const handle = await w.start(PROMPT, { autoCreatePR: true, name: 'factory: #123 Fix the thing' });
    expect(handle.agentId).toBe('queue:123-fix-the-thing');
    expect(handle.runId).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(resolve(root, 'queue/123-fix-the-thing.md'))).toBe(true);
    // The item is on the remote: the drain reads it from there.
    expect(git(['--git-dir', remote, 'show', 'main:queue/123-fix-the-thing.md']).includes(PROMPT)).toBe(true);
    expect(git(['log', '--oneline', '--', 'queue/123-fix-the-thing.md'], root).split('\n')).toHaveLength(1);

    const again = await w.start(PROMPT, { autoCreatePR: true, name: 'factory: #123 Fix the thing' });
    expect(again.agentId).toBe(handle.agentId);
    expect(git(['log', '--oneline', '--', 'queue/123-fix-the-thing.md'], root).split('\n')).toHaveLength(1);
  });

  it('awaitResult returns FINISHED from a done marker, with the PR URL', async () => {
    const { root } = deployment();
    const { worker: w } = worker(root);
    const handle = await w.start(PROMPT, { autoCreatePR: true, name: 'factory: #123 Fix the thing' });
    const { mkdirSync } = await import('node:fs');
    mkdirSync(resolve(root, 'queue/done'), { recursive: true });
    writeFileSync(
      resolve(root, 'queue/done/123-fix-the-thing.md'),
      'Done.\n\nPR: https://github.com/o/r/pull/7\n\nTests: 12 passed, 0 failed.',
    );
    const result = await w.awaitResult(handle);
    expect(result.status).toBe('FINISHED');
    expect(result.prUrl).toBe('https://github.com/o/r/pull/7');
    expect(result.resultText).toContain('12 passed');
  });

  it('an undrained item throws a plain error, not RunBudgetExceeded, so the groom stands', async () => {
    const { root } = deployment();
    const { worker: w } = worker(root, 0);
    const handle = await w.start(PROMPT, { autoCreatePR: true, name: 'factory: #123 Fix the thing' });
    let err: Error | null = null;
    try {
      await w.awaitResult(handle);
    } catch (e) {
      err = e as Error;
    }
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RunBudgetExceeded);
    expect(err!.message).toMatch(/queued for the human-paced Muse agent; not drained within this tick/);
    expect(existsSync(resolve(root, 'queue/123-fix-the-thing.md'))).toBe(true);
  });

  it('continueRun appends the follow-up and pushes it', async () => {
    const { root, remote } = deployment();
    const { worker: w } = worker(root);
    const handle = await w.start(PROMPT, { autoCreatePR: true, name: 'factory: #123 Fix the thing' });
    const next = await w.continueRun(handle, 'Also fix the typo on line 4.');
    expect(next.agentId).toBe(handle.agentId);
    expect(next.runId).not.toBe(handle.runId);
    const text = git(['--git-dir', remote, 'show', 'main:queue/123-fix-the-thing.md']);
    expect(text).toContain('Also fix the typo on line 4.');
  });

  it('cancel marks the item cancelled and comments on the issue', async () => {
    const { root } = deployment();
    const { worker: w, posted } = worker(root);
    const handle = await w.start(PROMPT, { autoCreatePR: true, name: 'factory: #123 Fix the thing' });
    await w.cancel(handle);
    expect(parseQueueItem(readFileSync(resolve(root, 'queue/123-fix-the-thing.md'), 'utf8')).status).toBe('cancelled');
    expect(posted).toHaveLength(1);
    expect(posted[0]!.issue).toBe(123);
    expect(posted[0]!.body).toContain('cancelled');
  });

  it('usage is undefined: a queue cannot report tokens', async () => {
    const { root } = deployment();
    const { worker: w } = worker(root);
    await expect(w.usage('queue:123-fix-the-thing')).resolves.toBeUndefined();
    // And the queued item outlives the tick: no runsEndWithProcess.
    expect((w as unknown as { runsEndWithProcess?: boolean }).runsEndWithProcess).toBeUndefined();
  });

  it('start without an issue number in the run name fails fast', async () => {
    const { root } = deployment();
    const { worker: w } = worker(root);
    await expect(w.start(PROMPT, { name: 'factory-select' })).rejects.toThrow(/carries no issue number/);
  });

  it('a review or handback run is refused: its number is a PR, not an issue', async () => {
    const { root } = deployment();
    const { worker: w } = worker(root);
    await expect(w.start(PROMPT, { name: 'factory-review: #45 Fix' })).rejects.toThrow(/works on a pull request/);
    await expect(w.start(PROMPT, { name: 'factory-handback: #45' })).rejects.toThrow(/works on a pull request/);
  });

  it('check fails outside a git work tree', async () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'factory-queue-norepo-'));
    const { worker: w } = worker(dir);
    await expect(w.check()).rejects.toThrow(/not a git work tree/);
  });
});
