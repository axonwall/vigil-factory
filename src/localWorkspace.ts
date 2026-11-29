// Shared workspace setup for the local process workers (muse-code,
// antigravity): the claude-code worker's prepareWorkspace, minus its
// subscription machinery and its containers. A session clones the target repo
// at the tick's pinned commit into a work dir of its own, puts the agent on a
// `factory/…` branch when the run is expected to open a PR, and leaves the
// agent to push and open the PR with `gh` — the prompt says to, and the
// worker reads the PR URL back out of the agent's final message.

import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import { ghCommitIdentity } from './github.ts';
import { branchNameFor, retrying } from './claudeCodeWorker.ts';
import type { StartOptions } from './types.ts';

const execFileAsync = promisify(execFile);

/** Workspaces older than this are swept when a worker is built: a follow-up
 *  run needs its clone for as long as a pipeline can live, and no longer. */
export const WORKSPACE_TTL_HOURS = 24;
/** Waits before each clone retry; see claudeCodeWorker.ts for why. */
const CLONE_RETRY_DELAYS_MS = [5_000, 15_000, 45_000];

export interface LocalWorkspaceOptions {
  repoUrl: string;
  /** Commit every agent starts from. See CursorWorkerOptions.startingRef. */
  startingRef: string | null;
  /** Where clones live; one subdirectory per session. */
  workRoot: string;
  /** Token the agent's `git push` and `gh` use. Null = the machine's own
   *  credentials (gh login, git credential helper), which is the local case. */
  ghToken: string | null;
  log?: (msg: string) => void;
}

export interface LocalWorkspace {
  workspace: string;
  /** The branch the agent works on, or null for a read-only session. */
  branch: string | null;
  /** The existing PR whose branch this session works on, when started on one. */
  prUrl: string | null;
  /** Whether a turn that ends with no PR is asked to finish one. */
  expectsPr: boolean;
}

export function sweepWorkspaces(workRoot: string): void {
  const cutoff = Date.now() - WORKSPACE_TTL_HOURS * 3_600_000;
  for (const entry of readdirSync(workRoot)) {
    const dir = resolve(workRoot, entry);
    try {
      if (statSync(dir).mtimeMs < cutoff) rmSync(dir, { recursive: true, force: true });
    } catch { /* a concurrent tick may have removed it */ }
  }
}

/** The env every git process gets. GH_TOKEN reaches `gh` and, through the
 *  credential helper set below, `git push`. */
export function workspaceChildEnv(ghToken: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (ghToken) {
    env['GH_TOKEN'] = ghToken;
    env['GITHUB_TOKEN'] = ghToken;
  }
  return env;
}

export async function gitIn(workspace: string, args: string[], ghToken: string | null): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd: workspace, env: workspaceChildEnv(ghToken), maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

/**
 * The branch of a PR a worker may work on: one in the target repo itself. A
 * fork's branch cannot be pushed to.
 */
export async function prBranch(repoUrl: string, prUrl: string, ghToken: string | null): Promise<string> {
  const m = repoUrl.match(/github\.com[/:]([^/]+)\/([^/.]+)/);
  if (!m) throw new Error(`cannot read owner/repo from ${repoUrl}`);
  const repo = `${m[1]!}/${m[2]!}`;
  const { stdout } = await execFileAsync('gh', ['pr', 'view', prUrl, '--json', 'headRefName,isCrossRepository'], { env: workspaceChildEnv(ghToken) });
  const pr = JSON.parse(stdout) as { headRefName: string; isCrossRepository: boolean };
  if (pr.isCrossRepository) throw new Error(`local workers work only on PRs whose branch is in ${repo}; ${prUrl} comes from a fork`);
  return pr.headRefName;
}

/** Clone at the pinned commit and, for a run expected to open a PR, put the
 *  agent on a branch of its own. */
export async function prepareLocalWorkspace(
  sessionId: string,
  opts: LocalWorkspaceOptions,
  start: StartOptions,
): Promise<LocalWorkspace> {
  const log = opts.log ?? (() => {});
  const workspace = resolve(opts.workRoot, sessionId);
  mkdirSync(opts.workRoot, { recursive: true });
  // The helper reads GH_TOKEN from the environment at push time, so the token
  // is never written to disk.
  const helper = '!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f';
  const credential = opts.ghToken ? ['-c', `credential.helper=${helper}`] : [];
  try {
    await retrying(
      // The clone runs from the work root: its target directory does not exist
      // yet, so it cannot be the working directory.
      async () => {
        const { stdout } = await execFileAsync('git', ['clone', '--quiet', ...credential, opts.repoUrl, workspace], { cwd: opts.workRoot, env: workspaceChildEnv(opts.ghToken), maxBuffer: 16 * 1024 * 1024 });
        return stdout.trim();
      },
      CLONE_RETRY_DELAYS_MS,
      (err, delayMs) => {
        log(`clone for session ${sessionId} failed (${(err as Error).message.trim().split('\n').pop()}); retrying in ${Math.round(delayMs / 1000)}s`);
        rmSync(workspace, { recursive: true, force: true });
      },
    );
  } catch (err) {
    // The first attempt's failure above already removed the partial clone on
    // retry; a failure with no retries left still leaves one behind.
    rmSync(workspace, { recursive: true, force: true });
    throw err;
  }
  if (credential.length > 0) await gitIn(workspace, ['config', 'credential.helper', helper], opts.ghToken);
  // An existing PR's branch, for a handback; otherwise the pinned commit.
  const prBranchName = start.prUrl ? await prBranch(opts.repoUrl, start.prUrl, opts.ghToken) : null;
  if (prBranchName) {
    await gitIn(workspace, ['checkout', '--quiet', '-B', prBranchName, `origin/${prBranchName}`], opts.ghToken);
  } else if (opts.startingRef) {
    await gitIn(workspace, ['checkout', '--quiet', '--detach', opts.startingRef], opts.ghToken);
  }
  // Commits need an author; a CI runner or a fresh VM has none configured.
  const hasIdentity = await gitIn(workspace, ['config', 'user.email'], opts.ghToken).catch(() => '');
  if (!hasIdentity) {
    const me = await ghCommitIdentity();
    await gitIn(workspace, ['config', 'user.name', me.name], opts.ghToken);
    await gitIn(workspace, ['config', 'user.email', me.email], opts.ghToken);
  }
  let branch: string | null = prBranchName;
  if (!branch && start.autoCreatePR) {
    branch = branchNameFor(start.name, sessionId);
    await gitIn(workspace, ['checkout', '--quiet', '-b', branch], opts.ghToken);
  }
  return {
    workspace,
    branch,
    prUrl: prBranchName ? start.prUrl! : null,
    expectsPr: branch !== null && !prBranchName && !start.pushOnly,
  };
}

/** The branch HEAD is on, or 'HEAD' when detached. */
export async function headBranch(workspace: string, ghToken: string | null): Promise<string> {
  return gitIn(workspace, ['rev-parse', '--abbrev-ref', 'HEAD'], ghToken).catch(() => 'HEAD');
}

/** Whether the branch has been pushed to origin. */
export async function branchPushed(workspace: string, branch: string, ghToken: string | null): Promise<boolean> {
  const pushed = await gitIn(workspace, ['ls-remote', '--heads', 'origin', branch], ghToken).catch(() => '');
  return pushed.length > 0;
}
