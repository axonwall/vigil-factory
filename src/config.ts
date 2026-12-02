import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

import type { ModelSpec, WorkerKind } from './types.ts';
import type { Verification } from './prompts.ts';
import { parseSeverity, type Severity } from './security.ts';

/**
 * A credential the factory holds and hands to every coding agent: the name of
 * an environment variable on the machine running the tick, and what an agent
 * should know about it. Cursor agents get it as a session-scoped env var on
 * their VM; the claude-code worker's agents inherit the tick's environment
 * anyway. The description is the whole handoff — the value is never in a
 * prompt, and an agent that knows what the variable is for can run the live
 * test that needs the real service instead of writing "no API key here".
 */
export interface AgentCredential { name: string; description: string }

export interface FactoryConfig {
  repo: { owner: string; name: string; url: string };
  worker: {
    /** Which runtime does the coding: Cursor cloud agents (`cursor`, the
     *  default) or Claude Code sessions on this machine (`claude-code`). The
     *  FACTORY_WORKER environment variable overrides it for one run, which is
     *  how a tick falls back when the Cursor account is out of usage. */
    kind: WorkerKind;
    /** Fallback workers, in order, tried when the primary fails machine-wide
     *  (see fallback.ts): the tick switches to the next one for the rest of
     *  the tick. Default: muse-code falls back to antigravity — the two
     *  local runtimes on a runner — and anything else has no fallback until
     *  one is configured. A runtime that cannot run a phase on its own
     *  (muse-queue hands work to a human; eluvix is a stub) cannot be a
     *  fallback, and neither can the primary kind itself. */
    fallbacks: WorkerKind[];
    /** Model for either worker. Written in Cursor's shape — `id` plus
     *  `params` — and translated for Claude Code (see modelArgs). */
    model: ModelSpec | null;
    /** Alternative models by name. The FACTORY_MODEL environment variable
     *  names one to run instead of `model` for one run, which is how a
     *  dispatched tick picks between them. */
    models: Record<string, ModelSpec>;
    pollIntervalSeconds: number;
    maxRunMinutes: number;
    /** claude-code only: usage, in percent of the subscription's five-hour or
     *  weekly window, at which no agent starts until that window resets.
     *  Default 90; null never waits. */
    pauseAtUsagePercent?: number | null;
    /** claude-code only: the wall-clock budget of one run. Default
     *  `maxRunMinutes` + 60. Local sessions share one machine with up to
     *  `maxConcurrentJobs` others, so the same work takes longer than on a
     *  cloud VM: on Oct 12–15 runs that landed took up to 93 minutes and
     *  twelve were cut off at 90. The groomer still sizes against
     *  `maxRunMinutes`, so an issue is no bigger for running here. */
    localMaxRunMinutes?: number;
    /** claude-code only: how many sessions run on this machine at once, every
     *  phase's together; the rest queue, and time in the queue is not charged
     *  to a run's budget. Default 4. On Oct 29 2026 a tick ran six
     *  implementers beside five review containers, `ls` took four minutes,
     *  and three of the six were cut off at the budget. */
    localMaxSessions?: number;
    /** claude-code only: a run on code nobody here wrote (a review, a
     *  dependency batch, a security fix) gets a Docker container of its own,
     *  built from the target repo's `.cursor/environment.json`, instead of
     *  sharing this machine. Off, those phases do not run on this worker. */
    containers?: boolean;
    /** muse-code only: the `muse` executable. Default `'muse'`; the
     *  FACTORY_MUSE_BIN environment variable overrides it for one run, the
     *  way FACTORY_CLAUDE_BIN does for `claude`. */
    museBin?: string;
    /** antigravity only: the `agy` executable. Default `'agy'`; the
     *  FACTORY_AGY_BIN environment variable overrides it for one run. */
    agyBin?: string;
    /** muse-queue only: how many minutes `awaitResult` polls for the drain
     *  marker before giving up for this tick. Default 5. A queue item is
     *  drained by a Muse agent in session, on a human cadence, so this is a
     *  per-tick window, not a run budget: expiry throws a plain error, never
     *  RunBudgetExceeded, and the groom stays intact for a later tick. */
    queuePollMinutes?: number;
    /** eluvix only: the gateway's base URL. Default `http://127.0.0.1:3588`.
     *  The worker is a stub until the gateway grows a task-dispatch endpoint,
     *  so this is read today only to name it in the error. */
    eluvixBaseUrl?: string;
    /** Local-process workers only (muse-code, antigravity): the runner this
     *  tick runs on is freshly provisioned for the tick — a GitHub-hosted
     *  Actions runner, thrown away with it — so untrusted code may run on it
     *  without a container of its own, the same isolation a Cursor VM or a
     *  `worker.containers` container gives. Default false. PRECONDITION: a
     *  self-hosted persistent runner must NOT set this; on one, untrusted
     *  code would run on a machine that outlives the tick. */
    ephemeral?: boolean;
    /** Credentials every agent is handed, by environment variable name. Only
     *  the ones actually set where the tick runs are forwarded (see
     *  agentCredentials); the rest are logged and left out. */
    agentEnv: AgentCredential[];
  };
  labels: {
    factoryPr: string;
    issueInProgress: string;
    groomed: string;
    needsWork: string;
    /** Carried by the environment agent's PRs, and by nothing else — this is
     *  what keeps them out of the `maxConcurrentJobs` count. */
    environmentPr: string;
    /** Likewise for the simplification agent's PRs. */
    simplifyPr: string;
    /** A replacement PR the review phase opened for a fork PR that needed
     *  fixes: the author's commits plus the review's. Merged in the same pass
     *  when it can be; the label keeps it out of every other queue. */
    reviewPr: string;
    /** The dependency phase's batch PR: every open Dependabot PR carried onto
     *  one branch with the lockfile regenerated. Keeps it out of every other
     *  queue, as the others do. */
    depsPr: string;
    /** The repo's own epic label. An issue carrying it is groomed as a
     *  direction — the groomer settles its open decisions and writes its
     *  children — and is never handed to the selector. Not a factory label:
     *  the repo already has one, and a human applies it. */
    epic: string;
    /** An issue that blocks the agents' own verification: a repo defect the
     *  environment pass filed from the factory's PRs, or one a human labelled
     *  so. Groomed and implemented ahead of the rest of the backlog, because
     *  every PR opened meanwhile hits it. An ordering claim only: the groomer
     *  still judges it. */
    blocker: string;
    /** The security phase's fix PRs. Keeps them out of every other queue and
     *  out of the `maxConcurrentJobs` count, as the other phases' labels do;
     *  it is also how the phase finds the alerts its PRs already claim. */
    securityPr: string;
    /** An issue still being written. The factory neither grooms nor
     *  implements it while the label is on, and holds the children of a
     *  draft epic with it. A human applies and removes it. */
    draft: string;
    /** An issue a runner is grooming right now. Put on just before the groom
     *  starts and taken off when it ends, so a second runner — the local
     *  Claude Code tick beside the Actions one — leaves it alone instead of
     *  grooming it again. The factory's own; nobody applies it by hand. */
    grooming: string;
    /** A PR a runner is reviewing right now, for the same reason as
     *  `grooming`: a review leaves its stamp only when it ends, and until then
     *  a tick that starts beside it would review the PR again. */
    reviewing: string;
    /** On an issue, a goal: a direction the goal phase works toward one pass
     *  at a time (goals.ts). A human applies it, and the groomer and the
     *  implementers never see an issue that carries it. On a PR, the pass that
     *  opened it: the review phase takes those up, where it runs, as it does a
     *  PR from outside. */
    goal: string;
  };
  groom: {
    maxPerTick: number;
    principlesFile: string;
    /** A name from `worker.models` to settle an epic's direction with, when
     *  that deserves a stronger model than the one that builds toward it: the
     *  first groom, and any after a human replies (see settlesDirection). The
     *  re-reviews that only track the work run `worker.model`, as does every
     *  groom when this is unset. */
    epicModel?: string;
    /** A release line that takes copies of fixes after they merge. With this
     *  set and a branch matching `branch` (a glob, such as `release/*`) in the
     *  target repo, grooming a bug also asks whether the bug is in that
     *  branch's code and meets the principles' backport rule; if so the
     *  factory puts `label` on the issue and on the PR that fixes it. The
     *  copy itself is the target repo's own automation. Absent by default. */
    backport?: { label: string; branch: string };
    /** Repos (`owner/repo`) the principles send some issues to. A close
     *  verdict naming one files a copy of the issue there before the original
     *  closes; any other repo is ignored. Empty by default: a close only
     *  closes. */
    refileRepos: string[];
  };
  /** How a free slot gets its issue. Off (the default), the oldest groomed
   *  issue by number is handed straight to the implementer: grooming already
   *  judged each one buildable, and a ranking agent that reads the whole
   *  groomed backlog per slot costs more as the backlog grows without changing
   *  what lands. On, a selector agent ranks the groomed issues and picks.
   *  `maxCandidates` bounds how many groomed issues one selector prompt is
   *  offered, oldest first; every open issue is fetched and groomed regardless. */
  selector: { enabled: boolean; maxCandidates: number };
  /** The environment phase: an agent that reads the factory's own PRs looking
   *  for checks the implementer could not run, and fixes the cloud-agent
   *  environment so the next one can. `maxPrsPerPass` bounds how many PRs one
   *  pass reads; only one environment PR is ever open at a time. */
  environment: { enabled: boolean; maxPrsPerPass: number };
  /** The simplification phase: an agent whose only job is to open a PR that
   *  removes more code than it adds. One such PR is open at a time. */
  simplify: { enabled: boolean };
  /** The review phase: PRs the factory did not open, reviewed against the
   *  principles, verified, fixed, and merged or closed by the factory itself.
   *  `maxPerTick` bounds how many one tick reviews. Off by default: it is the
   *  one phase that merges. A PR that conflicts with the default branch is
   *  caught up by the review agent, not handed back to its author. `model`
   *  names an entry in `worker.models` to review with, when the one judgment
   *  that merges a stranger's code deserves a stronger model than the one
   *  that builds issues; unset, reviews run `worker.model`.
   *  `ignoreBranches` (globs, such as `release/*`) leaves every PR into a
   *  matching branch alone — not reviewed, merged, or answered — for a repo
   *  whose release branches take copies of changes the default branch already
   *  has. Empty by default. */
  review: { enabled: boolean; maxPerTick: number; model?: string; ignoreBranches: string[] };
  /** The dependency phase: Dependabot's open PRs carried onto one branch by one
   *  agent, the lockfile regenerated, and the batch merged on green CI under
   *  the review phase's rules. Off by default: it merges. */
  deps: { enabled: boolean };
  /** How the factory merges. `bypassApproval` (default false): when the base
   *  branch requires an approving review and that review is the only thing
   *  missing — no conflict, every check green, every required check reported —
   *  merge with `--admin`. For a deployment whose runner is a person's account
   *  standing in for a service account: it cannot approve the PRs it opened,
   *  so without this they wait for someone else. Never past a check. */
  merge: { bypassApproval: boolean };
  /** The security phase: each tick one agent takes the most severe group of
   *  the repo's open Dependabot and code scanning alerts, at or above
   *  `minSeverity`, that one PR can fix, and opens that PR — no issue, no
   *  groom. On by default: with no alerts it never starts, and it merges
   *  nothing itself. */
  security: { enabled: boolean; minSeverity: Severity };
  /** The goal phase: each tick, one agent per goal — an open issue carrying
   *  `labels.goal` — reads what earlier passes landed and opens one PR that
   *  carries as much of what is still missing as one run can build and verify.
   *  No groom, no children: the pass plans itself. Off by default.
   *  `maxPerTick` bounds how many goals one tick takes a pass at; a goal has
   *  one PR open at a time whatever it says. `model` names an entry in
   *  `worker.models` to run a pass with, when choosing what to build and
   *  building a large change deserve a stronger model than the one that
   *  builds groomed issues; unset, passes run `worker.model`. */
  goals: { enabled: boolean; maxPerTick: number; model?: string };
  /**
   * Whether a phase may act on an issue a human has assigned to themselves.
   * Grooming defaults to true — vetting costs the assignee nothing and the
   * verdict is useful to them — and implementation to false, because two agents
   * on one issue is the collision the factory exists to avoid.
   */
  assignedIssues: { groom: boolean; implement: boolean };
  /** Whether the target repo keeps unit and integration tests. Off (the
   *  default), agents write none, verify by running the change, and a review
   *  deletes the ones an outside PR carries. On, for a repo whose tests are
   *  part of what it ships, agents follow the repo's own practice and never
   *  weaken or delete a test to make a change pass. */
  tests: { keep: boolean };
  /** How a change is shown to work in the target repo. `file` names a
   *  Markdown file beside this config whose text every agent that vouches for
   *  a change is handed in place of the built-in live test, and the
   *  environment agent is handed as the list of what the machine must carry.
   *  Unset (the default), the built-in stands: start the app, use it through
   *  its real entry point, look at every screen a change touches. Set it for a
   *  repo that is proved another way, or where a live run must never happen. */
  verify: { file?: string };
  telemetryDir: string;
  staleRunHours: number;
  /** The throttle, in one number: how many jobs may exist at once, counting
   *  open factory PRs awaiting a human and pipelines still running. It is also
   *  the most pipelines one tick will start. 1 = strict one-at-a-time. */
  maxConcurrentJobs: number;
}

/**
 * The deployment: the directory whose factory.config.json, principles, .env and
 * telemetry this run uses. It is where the factory is run from, not where its
 * code is, so one installed engine serves any number of deployments and a
 * deployment holds no engine code. `npm run factory` in a checkout of the
 * engine runs there, which makes that checkout a deployment too.
 */
export const projectRoot = resolve(process.env.FACTORY_ROOT || process.cwd());

/** Minimal .env loader: KEY=value lines, no expansion. Never overrides real env. */
export function loadDotEnv(root: string = projectRoot): void {
  const envPath = resolve(root, '.env');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const key = m[1]!;
    const value = m[2]!.replace(/^["']|["']$/g, '');
    if (!(key in process.env)) process.env[key] = value;
  }
}

export function loadConfig(root: string = projectRoot): FactoryConfig {
  const path = resolve(root, 'factory.config.json');
  if (!existsSync(path)) {
    throw new Error(
      `factory.config.json not found at ${path} — run the factory from the directory that holds it (or set FACTORY_ROOT), or copy factory.config.example.json there and point it at your target repo.`,
    );
  }
  const config = JSON.parse(readFileSync(path, 'utf8')) as FactoryConfig;
  // A committed factory.config.json can predate a field the engine has since
  // grown, so a missing one is simply absent. Default to the original
  // one-job-at-a-time throttle rather than failing the next tick.
  config.maxConcurrentJobs ??= 1;
  // A local tick spends the machine's subscription, not the Cursor budget the
  // committed value is sized for, so it may run more at once.
  const maxJobs = process.env['FACTORY_MAX_JOBS']?.trim();
  if (maxJobs) {
    const n = Number(maxJobs);
    if (!Number.isInteger(n) || n < 1) throw new Error(`FACTORY_MAX_JOBS must be a positive integer, got ${JSON.stringify(maxJobs)}`);
    config.maxConcurrentJobs = n;
  }
  // An empty FACTORY_WORKER is "as configured": Actions passes the dispatch
  // input through even when nobody set it.
  config.worker.kind = workerKind(process.env['FACTORY_WORKER']?.trim() || config.worker.kind || 'cursor');
  // The fallback chain: which runtimes take over, in order, when the primary
  // fails machine-wide. The default follows the effective kind — a
  // FACTORY_WORKER override to antigravity does not inherit muse-code's
  // fallback — unless the config names one explicitly.
  if (config.worker.fallbacks === undefined) {
    config.worker.fallbacks = config.worker.kind === 'muse-code' ? ['antigravity'] : [];
  }
  const fallbacks = config.worker.fallbacks;
  if (!Array.isArray(fallbacks)) {
    throw new Error(`worker.fallbacks must be an array of worker kinds, got ${JSON.stringify(fallbacks)}`);
  }
  const validatedFallbacks: WorkerKind[] = [];
  for (const fb of fallbacks) {
    const kind = workerKind(fb);
    if (kind === config.worker.kind) {
      throw new Error(`worker.fallbacks must not include the primary worker ${config.worker.kind}`);
    }
    if (kind === 'muse-queue' || kind === 'eluvix') {
      throw new Error(`worker.fallbacks cannot include ${kind}: it cannot run a phase on its own`);
    }
    if (validatedFallbacks.includes(kind)) {
      throw new Error(`worker.fallbacks lists ${kind} twice`);
    }
    validatedFallbacks.push(kind);
  }
  config.worker.fallbacks = validatedFallbacks;
  config.worker.models ??= {};
  // Likewise an empty FACTORY_MODEL: the configured model stands.
  const modelName = process.env['FACTORY_MODEL']?.trim();
  if (modelName) {
    const model = config.worker.models[modelName];
    if (!model) {
      throw new Error(`FACTORY_MODEL=${modelName} names no model in worker.models (has: ${Object.keys(config.worker.models).join(', ') || 'none'})`);
    }
    config.worker.model = model;
  }
  config.worker.agentEnv ??= [];
  config.worker.localMaxRunMinutes ??= config.worker.maxRunMinutes + 60;
  // One session at a time is what a laptop can carry beside its owner; a host
  // sized for the factory asks
  // for more through FACTORY_MAX_SESSIONS, the way FACTORY_MAX_JOBS does for jobs.
  config.worker.localMaxSessions ??= 1;
  const maxSessions = process.env['FACTORY_MAX_SESSIONS']?.trim();
  if (maxSessions) {
    const n = Number(maxSessions);
    if (!Number.isInteger(n) || n < 1) throw new Error(`FACTORY_MAX_SESSIONS must be a positive integer, got ${JSON.stringify(maxSessions)}`);
    config.worker.localMaxSessions = n;
  }
  if (!Number.isInteger(config.worker.localMaxSessions) || config.worker.localMaxSessions < 1) {
    throw new Error(`worker.localMaxSessions must be a positive integer, got ${JSON.stringify(config.worker.localMaxSessions)}`);
  }
  if (config.worker.pauseAtUsagePercent === undefined) config.worker.pauseAtUsagePercent = 90;
  const pauseAt = config.worker.pauseAtUsagePercent;
  if (pauseAt !== null && !(typeof pauseAt === 'number' && pauseAt > 0 && pauseAt <= 100)) {
    throw new Error(`worker.pauseAtUsagePercent must be a percentage in (0, 100] or null, got ${JSON.stringify(pauseAt)}`);
  }
  // The new runtimes' binaries, each overridable for one run like `claude` is:
  // the environment variable wins over the config file, as FACTORY_CLAUDE_BIN does.
  const museBinEnv = process.env['FACTORY_MUSE_BIN']?.trim();
  if (museBinEnv) config.worker.museBin = museBinEnv;
  config.worker.museBin ??= 'muse';
  const agyBinEnv = process.env['FACTORY_AGY_BIN']?.trim();
  if (agyBinEnv) config.worker.agyBin = agyBinEnv;
  config.worker.agyBin ??= 'agy';
  if (typeof config.worker.museBin !== 'string' || !config.worker.museBin.trim()) {
    throw new Error(`worker.museBin must be a non-empty string, got ${JSON.stringify(config.worker.museBin)}`);
  }
  if (typeof config.worker.agyBin !== 'string' || !config.worker.agyBin.trim()) {
    throw new Error(`worker.agyBin must be a non-empty string, got ${JSON.stringify(config.worker.agyBin)}`);
  }
  // The queue's per-tick poll window: a human cadence, not a run budget.
  config.worker.queuePollMinutes ??= 5;
  if (typeof config.worker.queuePollMinutes !== 'number' || !(config.worker.queuePollMinutes > 0)) {
    throw new Error(`worker.queuePollMinutes must be a positive number of minutes, got ${JSON.stringify(config.worker.queuePollMinutes)}`);
  }
  config.worker.eluvixBaseUrl ??= 'http://127.0.0.1:3588';
  if (typeof config.worker.eluvixBaseUrl !== 'string' || !config.worker.eluvixBaseUrl.trim()) {
    throw new Error(`worker.eluvixBaseUrl must be a non-empty string, got ${JSON.stringify(config.worker.eluvixBaseUrl)}`);
  }
  config.worker.ephemeral ??= false;
  if (typeof config.worker.ephemeral !== 'boolean') {
    throw new Error(`worker.ephemeral must be a boolean, got ${JSON.stringify(config.worker.ephemeral)}`);
  }
  for (const cred of config.worker.agentEnv) {
    // Cursor rejects env var names in its own namespace; the rest is shell.
    if (typeof cred?.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(cred.name) || cred.name.startsWith('CURSOR_')) {
      throw new Error(`worker.agentEnv: not a usable environment variable name: ${JSON.stringify(cred?.name)}`);
    }
    if (typeof cred.description !== 'string' || !cred.description.trim()) {
      throw new Error(`worker.agentEnv: ${cred.name} needs a description — it is all the agent is told about the credential`);
    }
  }
  if (!Number.isInteger(config.maxConcurrentJobs) || config.maxConcurrentJobs < 1) {
    throw new Error(
      `maxConcurrentJobs must be a positive integer, got ${JSON.stringify(config.maxConcurrentJobs)}`,
    );
  }
  config.labels.environmentPr ??= 'factory:env';
  config.labels.simplifyPr ??= 'factory:simplify';
  config.labels.reviewPr ??= 'factory:review';
  config.labels.depsPr ??= 'factory:deps';
  config.labels.epic ??= 'type:epic';
  config.labels.blocker ??= 'factory:blocker';
  config.labels.securityPr ??= 'factory:security';
  config.labels.draft ??= 'factory:draft';
  config.labels.grooming ??= 'factory:grooming';
  config.labels.reviewing ??= 'factory:reviewing';
  config.labels.goal ??= 'factory:goal';
  if (config.groom.epicModel !== undefined && !config.worker.models[config.groom.epicModel]) {
    throw new Error(`groom.epicModel=${config.groom.epicModel} names no model in worker.models (has: ${Object.keys(config.worker.models).join(', ') || 'none'})`);
  }
  const backport = config.groom.backport;
  if (backport !== undefined && !(typeof backport?.label === 'string' && backport.label.trim() && typeof backport.branch === 'string' && backport.branch.trim())) {
    throw new Error(`groom.backport needs a label and a branch glob, got ${JSON.stringify(backport)}`);
  }
  config.groom.refileRepos ??= [];
  if (!Array.isArray(config.groom.refileRepos)) {
    throw new Error(`groom.refileRepos needs a list of owner/repo, got ${JSON.stringify(config.groom.refileRepos)}`);
  }
  for (const r of config.groom.refileRepos) {
    if (typeof r !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(r)) {
      throw new Error(`groom.refileRepos: not an owner/repo: ${JSON.stringify(r)}`);
    }
  }
  config.security ??= { enabled: true, minSeverity: 'high' };
  config.security.enabled ??= true;
  config.security.minSeverity = parseSeverity(config.security.minSeverity ?? 'high');
  config.simplify ??= { enabled: false };
  // The one phase that merges is the one a deployment has to ask for.
  config.review ??= { enabled: false, maxPerTick: 3, ignoreBranches: [] };
  config.review.enabled ??= false;
  config.review.ignoreBranches ??= [];
  if (!Array.isArray(config.review.ignoreBranches) || !config.review.ignoreBranches.every((b) => typeof b === 'string' && b.trim())) {
    throw new Error(`review.ignoreBranches needs a list of branch globs, got ${JSON.stringify(config.review.ignoreBranches)}`);
  }
  config.deps ??= { enabled: false };
  config.deps.enabled ??= false;
  config.merge ??= { bypassApproval: false };
  config.merge.bypassApproval ??= false;
  config.review.maxPerTick ??= 3;
  if (!Number.isInteger(config.review.maxPerTick) || config.review.maxPerTick < 1) {
    throw new Error(`review.maxPerTick must be a positive integer, got ${JSON.stringify(config.review.maxPerTick)}`);
  }
  if (config.review.model !== undefined && !config.worker.models[config.review.model]) {
    throw new Error(`review.model=${config.review.model} names no model in worker.models (has: ${Object.keys(config.worker.models).join(', ') || 'none'})`);
  }
  config.goals ??= { enabled: false, maxPerTick: 1 };
  config.goals.enabled ??= false;
  config.goals.maxPerTick ??= 1;
  if (!Number.isInteger(config.goals.maxPerTick) || config.goals.maxPerTick < 1) {
    throw new Error(`goals.maxPerTick must be a positive integer, got ${JSON.stringify(config.goals.maxPerTick)}`);
  }
  if (config.goals.model !== undefined && !config.worker.models[config.goals.model]) {
    throw new Error(`goals.model=${config.goals.model} names no model in worker.models (has: ${Object.keys(config.worker.models).join(', ') || 'none'})`);
  }
  config.selector ??= { enabled: false, maxCandidates: 100 };
  config.selector.enabled ??= false;
  config.selector.maxCandidates ??= 100;
  // Narrowing what the factory touches is the safe direction for a deployment
  // that pulls this in without asking for it, so this defaults on rather than
  // preserving the old take-anything behavior.
  config.assignedIssues ??= { groom: true, implement: false };
  config.tests ??= { keep: false };
  config.tests.keep ??= false;
  config.verify ??= {};
  config.environment ??= { enabled: true, maxPrsPerPass: 3 };
  config.environment.maxPrsPerPass ??= 3;
  if (!Number.isInteger(config.environment.maxPrsPerPass) || config.environment.maxPrsPerPass < 1) {
    throw new Error(
      `environment.maxPrsPerPass must be a positive integer, got ${JSON.stringify(config.environment.maxPrsPerPass)}`,
    );
  }
  return config;
}

/** The model an epic's groom runs, when the config names one. */
export function epicGroomModel(config: FactoryConfig): ModelSpec | undefined {
  return config.groom.epicModel === undefined ? undefined : config.worker.models[config.groom.epicModel];
}

/** The model an outside PR's review runs, when the config names one. */
export function reviewModel(config: FactoryConfig): ModelSpec | undefined {
  return config.review.model === undefined ? undefined : config.worker.models[config.review.model];
}

/** The model a goal's pass runs, when the config names one. */
export function goalModel(config: FactoryConfig): ModelSpec | undefined {
  return config.goals.model === undefined ? undefined : config.worker.models[config.goals.model];
}

/** The product-direction principles grooming judges against. Factory-local by
 *  design: they are about what to build, and never reach the implementer. */
export function loadPrinciples(config: FactoryConfig, root: string = projectRoot): string {
  const path = resolve(root, config.groom.principlesFile);
  if (!existsSync(path)) {
    throw new Error(`groom.principlesFile not found: ${path}`);
  }
  return readFileSync(path, 'utf8').trim();
}

/** What agents are told about proving a change in the target repo: whether it
 *  keeps tests, and the deployment's own verification text where it has one. */
export function loadVerification(config: FactoryConfig, root: string = projectRoot): Verification {
  if (!config.verify.file) return { keepTests: config.tests.keep };
  const path = resolve(root, config.verify.file);
  if (!existsSync(path)) {
    throw new Error(`verify.file not found: ${path}`);
  }
  return { keepTests: config.tests.keep, live: readFileSync(path, 'utf8').trim() };
}

export function repoSlug(config: FactoryConfig): string {
  return `${config.repo.owner}/${config.repo.name}`;
}

/** The backport label for a PR, when its issue carries it: the target repo's copy runs on a labelled merge. */
export function backportLabelOn(config: FactoryConfig, issueLabels: string[]): string[] {
  const label = config.groom.backport?.label;
  return label !== undefined && issueLabels.includes(label) ? [label] : [];
}

const WORKER_KINDS: readonly WorkerKind[] = ['cursor', 'claude-code', 'muse-code', 'muse-queue', 'antigravity', 'eluvix'];

/** The worker chain for a tick, primary first: the order the fallback worker
 *  tries runtimes in. */
export function workerChain(config: FactoryConfig): WorkerKind[] {
  return [config.worker.kind, ...config.worker.fallbacks];
}

function workerKind(value: unknown): WorkerKind {
  if (typeof value === 'string' && (WORKER_KINDS as readonly string[]).includes(value)) return value as WorkerKind;
  throw new Error(`worker.kind must be one of ${WORKER_KINDS.join(', ')}, got ${JSON.stringify(value)}`);
}

/** The `claude` executable for the claude-code worker. Overridable because
 *  launchd and CI rarely have ~/.local/bin on PATH. */
export function claudeBin(): string {
  return process.env['FACTORY_CLAUDE_BIN'] ?? 'claude';
}

/** The `muse` executable for the muse-code worker, from the config the tick
 *  loaded (which already applied FACTORY_MUSE_BIN). */
export function museBin(config: FactoryConfig): string {
  return config.worker.museBin ?? 'muse';
}

/** The `agy` executable for the antigravity worker, from the config the tick
 *  loaded (which already applied FACTORY_AGY_BIN). */
export function agyBin(config: FactoryConfig): string {
  return config.worker.agyBin ?? 'agy';
}

/** The token the claude-code worker's agents push and open PRs with, when the
 *  machine's own gh/git login is not the one to use (CI). */
export function githubTokenForAgents(): string | null {
  return process.env['GH_TOKEN'] ?? process.env['GITHUB_TOKEN'] ?? null;
}

/**
 * The configured credentials split by whether this machine actually has them.
 * An agent is told only about what is truly in its environment: a credential
 * named in config but unset here (a secret not yet added to Actions, a fresh
 * checkout without a .env) is reported once in the tick log and otherwise
 * behaves as if it were never configured.
 */
export function agentCredentials(
  config: FactoryConfig,
  env: NodeJS.ProcessEnv = process.env,
): { present: AgentCredential[]; values: Record<string, string>; missing: string[] } {
  const present: AgentCredential[] = [];
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const cred of config.worker.agentEnv) {
    const value = env[cred.name];
    if (value) {
      present.push(cred);
      values[cred.name] = value;
    } else {
      missing.push(cred.name);
    }
  }
  return { present, values, missing };
}

export function requireCursorApiKey(): string {
  const key = process.env['CURSOR_API_KEY'];
  if (!key) {
    throw new Error(
      'CURSOR_API_KEY is not set. Create one at https://cursor.com/dashboard → API Keys, then put it in .env or the environment.',
    );
  }
  return key;
}
