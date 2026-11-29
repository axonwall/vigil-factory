// MuseQueueWorker: CodingWorker implemented as a handoff queue for the
// personal Muse agent — the assistant Josh talks to in session.
//
// THIS IS NOT AN AUTONOMOUS RUNTIME. The personal Muse agent has no
// programmatic invocation path: no CLI, no API, no webhook, no dispatch.
// (Unofficial reverse-engineered clients exist and are explicitly NOT used.)
// So this worker does not run anything. It writes the work into `queue/` under
// the factory deployment root, commits and pushes it, and waits for a Muse
// agent in session to drain it. Every comment, doc, and log line here says so.
//
// The drain-side contract, for the Muse agent in session:
//
//   - List `queue/*.md` with `status: open` and claim one (commit
//     `status: claimed`) before starting, so two drains do not take one item.
//   - Do the work in the target repo, on the item's target branch, following
//     the prompt and the verification spec in full.
//   - Open the PR on the target repo.
//   - Write the completion marker `queue/done/<id>.md` (PR URL + test
//     evidence), commit, and push. Or comment the PR URL on the linked issue.
//   - Check `status:` before starting: a `cancelled` item is not worked.
//   - Latency equals the drain cadence: nothing here hurries it.
//
// `awaitResult` polls for the marker for `worker.queuePollMinutes` (default
// 5). If the window expires with no marker, it throws a PLAIN Error — NOT
// RunBudgetExceeded. The controller retracts a groom only on
// RunBudgetExceeded; a plain error leaves the groom intact and the issue for
// a later tick, which is the correct semantic for "still queued".
//
// `runsEndWithProcess` is deliberately UNSET: the queued item outlives the
// tick, and there is no process to kill.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import { commentOnIssue, ghCommitIdentity } from './github.ts';
import { prUrlIn } from './claudeCodeWorker.ts';
import type { CodingWorker, RunHandle, RunResult, StartOptions } from './types.ts';

const execFileAsync = promisify(execFile);

/** How often `awaitResult` looks for the drain marker. */
const POLL_INTERVAL_MS = 30_000;

/** The phases a queue item can carry, as the run name states them. */
export type QueuePhase = 'groom' | 'implement' | 'goal' | 'review' | 'deps' | 'security';

/** `factory: #123 Fix the thing` → `fix-the-thing`. The phase word, the
 *  issue number, and a bare goal number are stripped: the id already carries
 *  the issue number. */
export function slugify(name: string | undefined): string {
  let slug = (name ?? 'agent')
    .toLowerCase()
    .replace(/^factory[:\s-]*/, '')
    .replace(/^(groom|implement|goal|review|deps|security|handback|env|simplify|select)[:\s-]*/, '')
    .replace(/#\d+/, '')
    .replace(/^\d+[:\s-]*/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug.length > 40) slug = slug.slice(0, 40).replace(/-?[^-]*$/, '');
  return slug || 'agent';
}

/** The issue number a run name carries (`factory-groom: #123 …`, or a goal's
 *  `factory-goal-123`), or null. */
export function issueNumberFromName(name: string | undefined): number | null {
  const m = name?.match(/#(\d+)/) ?? name?.match(/goal-(\d+)/);
  return m ? Number(m[1]) : null;
}

/** The phase a run name states, or `implement` when it states none. */
export function phaseFromName(name: string | undefined): QueuePhase {
  const lower = (name ?? '').toLowerCase();
  if (lower.includes('groom')) return 'groom';
  if (lower.includes('goal')) return 'goal';
  if (lower.includes('review')) return 'review';
  if (lower.includes('deps') || lower.includes('dependenc')) return 'deps';
  if (lower.includes('security')) return 'security';
  return 'implement';
}

/** The queue item's id: `<issue>-<slug>`. One id per issue. */
export function queueItemId(issueNumber: number, slug: string): string {
  return `${issueNumber}-${slug}`;
}

/** The branch the draining agent works on: deterministic per issue, so a
 *  re-queued item and its drain agree on it. */
export function queueBranch(slug: string, issueNumber: number): string {
  return `factory/${slug}-${issueNumber}`;
}

export interface QueueItem {
  id: string;
  issueNumber: number;
  issueUrl: string;
  phase: QueuePhase;
  branch: string;
  prompt: string;
  status: string;
}

/** The queue item file, front-matter + body: the issue link, the phase, the
 *  FULL prompt text, the verification the drain must produce, and the target
 *  branch. The verification spec is the prompt's own verification
 *  instructions plus the evidence this worker requires with the marker: the
 *  worker invents no commands of its own. */
export function renderQueueItem(item: QueueItem): string {
  return `---
status: ${item.status}
issue: ${item.issueNumber}
phase: ${item.phase}
branch: ${item.branch}
---

# Queue: #${item.issueNumber}

Issue: ${item.issueUrl}
Phase: ${item.phase}
Target branch: \`${item.branch}\`

## Task

${item.prompt}

## Verification

Follow the verification instructions in the task above, and report the
evidence with the completion marker: every command run and what it showed,
the PR URL, and CI green on the PR. A PR with no evidence is not drained.

## For the draining Muse agent

- Claim this item first: commit \`status: claimed\` before starting, so two
  drains do not take it.
- Check \`status:\` before starting: a \`cancelled\` item is not worked.
- Work on the target branch above, in the target repo. Commit, push, and open
  the PR there.
- When done, write \`queue/done/${item.id}.md\` in this repo with the PR URL
  and the test evidence, commit, and push. Or comment the PR URL on the
  linked issue. The factory polls for either.
`;
}

/** The front-matter of a queue item file: the `status:` and `issue:` lines. */
export function parseQueueItem(text: string): { status: string | null; issue: number | null } {
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return { status: null, issue: null };
  const front = m[1]!;
  const status = front.match(/^status:\s*(\S+)/m)?.[1] ?? null;
  const issue = front.match(/^issue:\s*(\d+)/m)?.[1];
  return { status, issue: issue ? Number(issue) : null };
}

/** The completion marker: the PR URL it names, and the whole marker as the
 *  run's result text. */
export function parseDoneMarker(text: string, repoUrl: string): { prUrl: string | undefined; body: string } {
  return { prUrl: prUrlIn(text, repoUrl), body: text.trim() };
}

export interface MuseQueueWorkerOptions {
  repoUrl: string;
  /** Commit every agent starts from; carried into the item, not used here. */
  startingRef: string | null;
  /** The factory deployment root: the repo `queue/` lives in, which the tick
   *  can push to. */
  projectRoot: string;
  /** How many minutes `awaitResult` polls for the drain marker. */
  queuePollMinutes: number;
  /** Reads the linked issue's comments for a PR URL. Injectable for tests;
   *  the default reads them with `gh api` and returns [] when it cannot. */
  listIssueComments?: (repo: string, issue: number) => Promise<string[]>;
  /** Comments on the linked issue. Injectable for tests; the default posts
   *  with `gh` and logs rather than fails when it cannot. */
  postIssueComment?: (repo: string, issue: number, body: string) => Promise<void>;
  log?: (msg: string) => void;
}

export class MuseQueueWorker implements CodingWorker {
  // No runsEndWithProcess: the queued item outlives the tick, and there is
  // no process to kill.
  private readonly owner: string;
  private readonly repoName: string;
  private defaultBranch: string | null = null;

  constructor(private readonly opts: MuseQueueWorkerOptions) {
    const m = opts.repoUrl.match(/github\.com[/:]([^/]+)\/([^/.]+)/);
    if (!m) throw new Error(`MuseQueueWorker: cannot read owner/repo from ${opts.repoUrl}`);
    this.owner = m[1]!;
    this.repoName = m[2]!;
  }

  get startingRef(): string | null {
    return this.opts.startingRef;
  }

  private get repo(): string {
    return `${this.owner}/${this.repoName}`;
  }

  private issueUrl(issueNumber: number): string {
    return `https://github.com/${this.repo}/issues/${issueNumber}`;
  }

  private log(msg: string): void {
    this.opts.log?.(msg);
  }

  private async git(args: string[]): Promise<string> {
    const { stdout } = await execFileAsync('git', args, { cwd: this.opts.projectRoot, maxBuffer: 16 * 1024 * 1024 });
    return stdout.trim();
  }

  /** The factory repo's default branch, read once from the remote. */
  private async branch(): Promise<string> {
    if (this.defaultBranch) return this.defaultBranch;
    const ref = await this.git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).catch(() => '');
    const name = ref.replace(/^origin\//, '');
    for (const candidate of [name, 'main', 'master'].filter(Boolean)) {
      const ok = await this.git(['rev-parse', '--verify', `origin/${candidate}`]).then(() => true, () => false);
      if (ok) {
        this.defaultBranch = candidate;
        return candidate;
      }
    }
    this.defaultBranch = 'main';
    return 'main';
  }

  /** Best-effort fetch: a queue on a machine with no remote still works
   *  from its local checkout, and the drain is what fetches. */
  private async fetchQuiet(): Promise<void> {
    await this.git(['fetch', '--quiet', 'origin']).catch(() => {});
  }

  /** `-c user.name/email` for a commit, from the runner's own account; empty
   *  when `gh` cannot say, and the commit then relies on the repo's config. */
  private async identityArgs(): Promise<string[]> {
    try {
      const me = await ghCommitIdentity();
      return ['-c', `user.name=${me.name}`, '-c', `user.email=${me.email}`];
    } catch {
      return [];
    }
  }

  /** Commit what is staged and push, retrying once after a rebase when the
   *  remote moved. Returns the new HEAD. */
  private async commitAndPush(message: string): Promise<string> {
    // `-c` is a top-level git option: it goes before the subcommand.
    const identity = await this.identityArgs();
    await this.git([...identity, 'commit', '--quiet', '-m', message]);
    const branch = await this.branch();
    try {
      await this.git(['push', '--quiet', 'origin', branch]);
    } catch {
      await this.git(['pull', '--rebase', '--quiet', 'origin', branch]).catch(() => {});
      await this.git(['push', '--quiet', 'origin', branch]);
    }
    return this.git(['rev-parse', 'HEAD']);
  }

  /** The last commit that touched a path, on the remote branch or locally. */
  private async lastCommitFor(path: string): Promise<string> {
    const branch = await this.branch();
    const sha = await this.git(['log', '-1', '--format=%H', `origin/${branch}`, '--', path]).catch(() => '');
    if (sha) return sha;
    return this.git(['log', '-1', '--format=%H', '--', path]).catch(() => 'unknown');
  }

  /** Read a queue file, remote first (what the drain sees), local second. */
  private async readItem(path: string): Promise<string | null> {
    const branch = await this.branch();
    const remote = await this.git(['show', `origin/${branch}:${path}`]).catch(() => null);
    if (remote !== null) return remote;
    const local = resolve(this.opts.projectRoot, path);
    try {
      return readFileSync(local, 'utf8');
    } catch {
      return null;
    }
  }

  /** The open queue item for this issue, if one is already queued — remote
   *  or local. Idempotency is by issue number, not by slug: the same issue is
   *  never queued twice. */
  private async openItemFor(issueNumber: number): Promise<{ id: string; path: string } | null> {
    const branch = await this.branch();
    const remote = await this.git(['ls-tree', '-r', '--name-only', `origin/${branch}`, '--', 'queue/']).catch(() => '');
    const localDir = resolve(this.opts.projectRoot, 'queue');
    const local = existsSync(localDir) ? readdirSync(localDir).filter((f) => f.endsWith('.md')).map((f) => `queue/${f}`) : [];
    const paths = [...new Set([...remote.split('\n').filter(Boolean), ...local])];
    for (const path of paths) {
      const m = path.match(/^queue\/(\d+)-[^/]+\.md$/);
      if (!m || Number(m[1]) !== issueNumber) continue;
      const text = await this.readItem(path);
      if (text === null) continue;
      if (parseQueueItem(text).status === 'open') return { id: path.slice('queue/'.length, -'.md'.length), path };
    }
    return null;
  }

  /** Verify the deployment root is a git work tree the tick can push from. */
  async check(): Promise<string> {
    try {
      await this.git(['rev-parse', '--git-dir']);
    } catch (err) {
      throw new Error(
        `MuseQueueWorker: ${this.opts.projectRoot} is not a git work tree, so queue items cannot be committed and pushed there (${(err as Error).message}). Run the tick from the factory deployment's checkout.`,
      );
    }
    return `queue lives in ${this.opts.projectRoot}/queue`;
  }

  async start(prompt: string, opts: StartOptions = {}): Promise<RunHandle> {
    const issueNumber = issueNumberFromName(opts.name);
    if (issueNumber === null) {
      throw new Error(
        'MuseQueueWorker: cannot queue this run — the run name carries no issue number (#N, or factory-goal-N), and a queue item is filed per issue. The controller names runs `factory: #N …` or `factory-groom: #N …`.',
      );
    }
    // A review or a handback works on a PR, not an issue: its run name
    // carries a PR number, and filing it as an issue number would mis-file
    // the item. Fail fast instead; those phases need a runtime that can work
    // a PR branch, not the queue.
    const lower = (opts.name ?? '').toLowerCase();
    if (lower.includes('review') || lower.includes('handback')) {
      throw new Error(
        'MuseQueueWorker: cannot queue this run — a review or handback works on a pull request, not an issue, and a queue item is filed per issue.',
      );
    }
    await this.fetchQuiet();
    const open = await this.openItemFor(issueNumber);
    if (open) {
      // IDEMPOTENT: an open queue item already exists for the issue — return
      // its handle, never create a duplicate.
      this.log(`muse-queue: #${issueNumber} is already queued as ${open.id}; returning its handle, not queueing again`);
      return { agentId: `queue:${open.id}`, runId: await this.lastCommitFor(open.path) };
    }
    const slug = slugify(opts.name);
    const id = queueItemId(issueNumber, slug);
    const item: QueueItem = {
      id,
      issueNumber,
      issueUrl: this.issueUrl(issueNumber),
      phase: phaseFromName(opts.name),
      branch: queueBranch(slug, issueNumber),
      prompt,
      status: 'open',
    };
    const path = `queue/${id}.md`;
    mkdirSync(resolve(this.opts.projectRoot, 'queue'), { recursive: true });
    writeFileSync(resolve(this.opts.projectRoot, path), renderQueueItem(item));
    await this.git(['add', path]);
    const sha = await this.commitAndPush(`queue: #${issueNumber} ${item.phase}`);
    this.log(`muse-queue: queued #${issueNumber} as ${path} (commit ${sha.slice(0, 8)}); a Muse agent in session drains it — nothing here runs it`);
    return { agentId: `queue:${id}`, runId: sha };
  }

  async continueRun(handle: RunHandle, instruction: string): Promise<RunHandle> {
    const id = handle.agentId.replace(/^queue:/, '');
    const path = `queue/${id}.md`;
    const text = await this.readItem(path);
    if (text === null) throw new Error(`MuseQueueWorker: no queue item ${path} to follow up on`);
    const next = `${text.trimEnd()}\n\n## Follow-up\n\n${instruction}\n`;
    writeFileSync(resolve(this.opts.projectRoot, path), next);
    await this.git(['add', path]);
    const sha = await this.commitAndPush(`queue: follow-up on ${id}`);
    this.log(`muse-queue: follow-up appended to ${path} (commit ${sha.slice(0, 8)})`);
    return { agentId: handle.agentId, runId: sha };
  }

  private async listComments(issueNumber: number): Promise<string[]> {
    if (this.opts.listIssueComments) return this.opts.listIssueComments(this.repo, issueNumber);
    try {
      const { stdout } = await execFileAsync('gh', ['api', `repos/${this.repo}/issues/${issueNumber}/comments`, '--jq', '.[].body']);
      return stdout.split('\n').filter(Boolean);
    } catch {
      return [];
    }
  }

  private async prBranch(prUrl: string): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync('gh', ['pr', 'view', prUrl, '--json', 'headRefName']);
      const pr = JSON.parse(stdout) as { headRefName: string };
      return pr.headRefName;
    } catch {
      return undefined;
    }
  }

  async awaitResult(handle: RunHandle): Promise<RunResult> {
    const id = handle.agentId.replace(/^queue:/, '');
    const issueNumber = Number(id.split('-')[0]);
    const markerPath = `queue/done/${id}.md`;
    const deadline = Date.now() + this.opts.queuePollMinutes * 60_000;
    for (;;) {
      await this.fetchQuiet();
      // The marker, local first (a drain in this checkout) then remote.
      const localMarker = resolve(this.opts.projectRoot, markerPath);
      let marker: string | null = null;
      try {
        marker = readFileSync(localMarker, 'utf8');
      } catch { /* not drained locally */ }
      if (marker === null) marker = await this.readItem(markerPath);
      if (marker !== null) {
        const { prUrl, body } = parseDoneMarker(marker, this.opts.repoUrl);
        this.log(`muse-queue: ${id} drained${prUrl ? ` — ${prUrl}` : ' with no PR URL in the marker'}`);
        return {
          status: 'FINISHED',
          resultText: body,
          branch: prUrl ? await this.prBranch(prUrl) : undefined,
          prUrl,
          // The drain happened outside this process, on a human cadence, so
          // there is no run duration to report.
          durationMs: undefined,
        };
      }
      // Or a comment on the linked issue containing the PR URL.
      for (const body of await this.listComments(issueNumber)) {
        const prUrl = prUrlIn(body, this.opts.repoUrl);
        if (prUrl) {
          this.log(`muse-queue: ${id} drained via a comment on #${issueNumber} — ${prUrl}`);
          return {
            status: 'FINISHED',
            resultText: body,
            branch: await this.prBranch(prUrl),
            prUrl,
            durationMs: undefined,
          };
        }
      }
      if (Date.now() >= deadline) {
        // A PLAIN Error, deliberately not RunBudgetExceeded: the controller
        // retracts a groom only on a blown budget, and a queue item that has
        // not been drained yet says nothing about the issue. The groom stays
        // intact and the issue is queued again on a later tick.
        throw new Error(
          `muse-queue: #${issueNumber} is queued for the human-paced Muse agent; not drained within this tick (${this.opts.queuePollMinutes} minutes). The queue item ${id} stays open for a later tick.`,
        );
      }
      this.log(`muse-queue: ${id} not drained yet; polling again`);
      await new Promise((r) => setTimeout(r, Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now()))));
    }
  }

  async cancel(handle: RunHandle): Promise<void> {
    const id = handle.agentId.replace(/^queue:/, '');
    const issueNumber = Number(id.split('-')[0]);
    const path = `queue/${id}.md`;
    const text = await this.readItem(path);
    if (text === null) {
      this.log(`muse-queue: no queue item ${path} to cancel`);
      return;
    }
    const next = text.replace(/^status:\s*\S+/m, 'status: cancelled');
    writeFileSync(resolve(this.opts.projectRoot, path), next);
    await this.git(['add', path]);
    const sha = await this.commitAndPush(`queue: cancel ${id}`).catch((err: Error) => {
      this.log(`muse-queue: could not push the cancellation of ${id}: ${err.message}`);
      return null;
    });
    if (sha) this.log(`muse-queue: cancelled ${id} (commit ${sha.slice(0, 8)})`);
    // The status is the authoritative signal — the draining agent checks it
    // before starting — so a comment that cannot be posted is logged, not fatal.
    const comment = `🏭 **Factory queue — cancelled.** The queued work for #${issueNumber} (${id}) was cancelled; a Muse agent that has not started it should leave it.`;
    try {
      if (this.opts.postIssueComment) await this.opts.postIssueComment(this.repo, issueNumber, comment);
      else await commentOnIssue(this.repo, issueNumber, comment);
    } catch (err) {
      this.log(`muse-queue: could not comment the cancellation on #${issueNumber}: ${(err as Error).message}`);
    }
  }

  /** A queue cannot report tokens: there is no run to meter. */
  async usage(_agentId: string): Promise<undefined> {
    return undefined;
  }

  opaqueRunNote(handle: RunHandle): string {
    const id = handle.agentId.replace(/^queue:/, '');
    const issueNumber = Number(id.split('-')[0]);
    return `queued for the human-paced Muse agent, not run here: queue/${id}.md in ${this.opts.projectRoot} (status: open), for ${this.issueUrl(issueNumber)}. A Muse agent in session drains it; latency equals the drain cadence.`;
  }
}
