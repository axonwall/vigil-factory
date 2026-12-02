// AntigravityWorker: CodingWorker implemented on local `agy` sessions.
//
// The invoke path is the one Paperclip's shipped agy-local adapter uses
// (packages/adapters/agy-local/src/server/{execute,parse,credentials}.ts):
// `agy --output-format stream-json --input-format stream-json --add-dir <cwd>`
// with the prompt on stdin as one JSONL line
// `{"event":"user","message":{"content": prompt}}`; resume with
// `--conversation <id>`; the session id comes back as `conversation_id` in the
// `init` / `step_update` / `result` JSONL events. The `result` event carries
// `status` (success is literally `"SUCCESS"`), `response`, `usage`
// (input/output/cached tokens), `num_turns`, `duration_seconds`, and
// `denied_actions`.
//
// The workspace model mirrors claudeCodeWorker.ts: the worker clones at
// `startingRef`, puts the agent on a branch, and the agent pushes and opens
// the PR with `gh` because the prompt says to. Two things agy does NOT give
// the worker, and the plumbing for them lives here:
//
//   - agy never returns a branch or a PR URL itself. When a run is expected
//     to open a PR, the worker passes `--json-schema` requiring the agent's
//     final response to include `branch` and `prUrl`, and reads them back out
//     of the structured response. If the agent's final response has no PR URL,
//     `awaitResult` returns FINISHED with no PR and the branch it left HEAD
//     on; the controller then finds the PR by branch (`findPrByBranch`) and,
//     if there is none, treats the run as a refuted groom.
//   - agy has no mid-run cancel handle. `cancel` kills the child process
//     (SIGTERM grace, then SIGKILL), as the adapter does on timeout.
//
// DEPLOYMENT GAPS, named here because the worker must not claim them solved:
//
//   1. There is no documented install path for `agy` on a headless runner,
//      and no in-repo proof that API-key auth works without a prior
//      interactive login. Auth for the runner is an API key
//      (`GEMINI_API_KEY || AGY_API_KEY || ANTIGRAVITY_API_KEY`); the OAuth
//      token file under `~/.gemini/` is a browser-login artifact and is NOT
//      relied on for the runner. The verification step is, on a clean machine
//      with no prior login: `GEMINI_API_KEY=<key> agy --print hello
//      --output-format stream-json`. Until that has been run, headless auth
//      is UNVERIFIED — the worker does not claim otherwise.
//   2. See the branch/PR-URL plumbing above.
//
// Auth env vars are read from the tick's environment, never written anywhere.

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { promisify } from 'node:util';

import {
  Gate, prUrlIn, sumUsage,
} from './claudeCodeWorker.ts';
import { branchPushed, headBranch, prepareLocalWorkspace, sweepWorkspaces, workspaceChildEnv } from './localWorkspace.ts';
import {
  RunBudgetExceeded,
  type CodingWorker, type ModelSpec, type RunHandle, type RunResult, type StartOptions, type TokenUsage,
} from './types.ts';

const execFileAsync = promisify(execFile);

/** After SIGTERM, how long a run gets to exit before SIGKILL. */
const KILL_GRACE_MS = 30_000;
/** The last turn a run gets when its budget runs out, and what it is told. */
const WRAP_UP_MINUTES = 15;
const WRAP_UP_NOTE = `Your time budget has run out, and this is your last turn: about ${WRAP_UP_MINUTES} minutes. Stop verifying. Commit what you have and publish it as your task says: push, open the PR if your task opens one, and end as your task asks you to end. Say in the PR what you did not get to verify. If the work is not worth publishing as it stands, say why in a few lines and stop.`;
/** An implementer that ends its turn with no PR is asked once more. */
const MAX_NO_PR_RESUMES = 1;
const NO_PR_RESUME_NOTE = 'Your turn ended without a pull request. This session ends when your turn does, so nothing you were waiting for (a background command, a test run, a server) is still going, and nobody will answer a question. If the work is done or nearly so, finish it now: verify in the foreground, commit, push, open the PR, and end with its URL. If you concluded that no pull request should be opened (the issue should not be built as scoped, or your task says when to open none), give that answer again, complete, with the closing line your task asks for if it asks for one, and stop.';

/** The success status, literally: anything else in a `result` event is a failure. */
export const AGY_SUCCESS_STATUS = 'SUCCESS';

/** What `parseAgyJsonl` reads out of agy's stream-json output. */
export interface ParsedAgy {
  sessionId: string | null;
  status: string | null;
  response: string | null;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number } | null;
  numTurns: number | null;
  durationSeconds: number | null;
  deniedActions: string[];
  isError: boolean;
  errorMessage: string | null;
  /** First tool step error, kept as a message fallback when no result arrives. */
  toolErrorMessage: string | null;
  assistantText: string;
  malformedLines: number;
}

/** The usage of one agy run, in the factory's shape. */
export function usageFromAgy(parsed: ParsedAgy): TokenUsage | null {
  const u = parsed.usage;
  if (!u) return null;
  const cacheReadTokens = u.cacheReadTokens ?? 0;
  return {
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    cacheWriteTokens: 0,
    cacheReadTokens,
    totalTokens: u.inputTokens + u.outputTokens + cacheReadTokens,
  };
}

/**
 * Parse agy's stream-json output. Only the `result` event decides the run:
 * agents routinely hit a tool error and recover, so intermediate step errors
 * never fail it. Mirrors Paperclip's parseAgyJsonl (agy-local/src/server/parse.ts).
 */
export function parseAgyJsonl(stdout: string): ParsedAgy {
  let sessionId: string | null = null;
  let status: string | null = null;
  let response: string | null = null;
  let usage: ParsedAgy['usage'] = null;
  let numTurns: number | null = null;
  let durationSeconds: number | null = null;
  const deniedActions: string[] = [];
  let isError = false;
  let errorMessage: string | null = null;
  let toolErrorMessage: string | null = null;
  let assistantText = '';
  let malformedLines = 0;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (!line.startsWith('{')) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
      if (typeof event !== 'object' || event === null || Array.isArray(event)) { malformedLines += 1; continue; }
    } catch {
      malformedLines += 1;
      continue;
    }
    const eventType = typeof event['event'] === 'string' ? event['event'] : '';
    if (eventType === 'init') {
      const conv = typeof event['conversation_id'] === 'string' ? event['conversation_id'] : '';
      if (conv) sessionId = conv;
      continue;
    }
    if (eventType === 'step_update') {
      const step = event['step_update'];
      const obj = (typeof step === 'object' && step !== null ? step : {}) as Record<string, unknown>;
      const conv = typeof obj['conversation_id'] === 'string' ? obj['conversation_id'] : '';
      if (conv) sessionId = conv;
      if (obj['step_type'] === 'agent_response' && typeof obj['text_delta'] === 'string') {
        assistantText += obj['text_delta'];
      }
      if (obj['step_type'] === 'tool') {
        const info = (typeof obj['tool_info'] === 'object' && obj['tool_info'] !== null ? obj['tool_info'] : {}) as Record<string, unknown>;
        const err = info['error'];
        if (err !== undefined && err !== null && !toolErrorMessage) {
          const msg = (typeof err === 'object' && err !== null ? (err as Record<string, unknown>)['message'] : null);
          if (typeof msg === 'string' && msg) toolErrorMessage = msg;
        }
      }
      continue;
    }
    if (eventType === 'result') {
      const result = (typeof event['result'] === 'object' && event['result'] !== null ? event['result'] : {}) as Record<string, unknown>;
      const conv = typeof result['conversation_id'] === 'string' ? result['conversation_id'] : '';
      if (conv) sessionId = conv;
      status = typeof result['status'] === 'string' ? result['status'] : null;
      if (status && status !== AGY_SUCCESS_STATUS) isError = true;
      const rawUsage = (typeof result['usage'] === 'object' && result['usage'] !== null ? result['usage'] : null) as Record<string, unknown> | null;
      if (rawUsage) {
        usage = {
          inputTokens: typeof rawUsage['input_tokens'] === 'number' ? rawUsage['input_tokens'] : 0,
          outputTokens: typeof rawUsage['output_tokens'] === 'number' ? rawUsage['output_tokens'] : 0,
          ...(typeof rawUsage['cache_read_tokens'] === 'number' ? { cacheReadTokens: rawUsage['cache_read_tokens'] } : {}),
        };
      }
      if (typeof result['response'] === 'string') response = result['response'];
      if (typeof result['num_turns'] === 'number') numTurns = result['num_turns'];
      if (typeof result['duration_seconds'] === 'number') durationSeconds = result['duration_seconds'];
      const denied = result['denied_actions'];
      if (Array.isArray(denied)) {
        for (const entry of denied) {
          const obj = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
          if (typeof obj['action'] === 'string' && obj['action']) deniedActions.push(obj['action']);
        }
      }
      for (const key of ['error', 'error_message', 'errorMessage', 'message']) {
        if (typeof result[key] === 'string' && (result[key] as string).trim()) {
          errorMessage = result[key] as string;
          isError = true;
          break;
        }
      }
    }
  }
  if (!errorMessage && status !== null && status !== AGY_SUCCESS_STATUS) {
    errorMessage = `agy finished with status ${status}`;
    isError = true;
  }
  return { sessionId, status, response, usage, numTurns, durationSeconds, deniedActions, isError, errorMessage, toolErrorMessage, assistantText, malformedLines };
}

/** Whether the run failed, from its terminal result — not from intermediate
 *  tool errors, and not from the exit code alone. Mirrors the adapter's
 *  resolveAgyRunOutcome. */
export function agyFailed(parsed: ParsedAgy, exitCode: number | null): { failed: boolean; errorMessage: string | null; permissionDenied: boolean } {
  const exitedNonZero = (exitCode ?? 0) !== 0;
  if (parsed.status === null) {
    return exitedNonZero || parsed.toolErrorMessage
      ? { failed: true, errorMessage: parsed.toolErrorMessage, permissionDenied: false }
      : { failed: false, errorMessage: null, permissionDenied: false };
  }
  if (parsed.isError) {
    return { failed: true, errorMessage: parsed.errorMessage, permissionDenied: false };
  }
  // agy reports SUCCESS with an empty response when its only work was
  // auto-denied: headless runs cannot prompt for permission.
  if (parsed.deniedActions.length > 0 && !(parsed.response ?? '').trim()) {
    return { failed: true, errorMessage: `Antigravity auto-denied ${parsed.deniedActions.length} tool action(s): ${parsed.deniedActions.join(', ')}. Headless runs cannot prompt for permission.`, permissionDenied: true };
  }
  if (exitedNonZero) {
    return { failed: true, errorMessage: null, permissionDenied: false };
  }
  return { failed: false, errorMessage: null, permissionDenied: false };
}

/** Whether a model id already carries a reasoning-effort suffix: agy rejects
 *  `--model` plus `--effort` together when it does. */
export function modelHasEffortSuffix(model: string): boolean {
  return /-(?:low|medium|high)$/i.test(model.trim());
}

/**
 * The machine-readable failure class for a failed agy run, when the run
 * failed at the machinery level rather than in the work. Narrow on purpose:
 * a run the agent fumbled (a tool error it could not recover from, a
 * non-SUCCESS status on its own work, actions auto-denied for want of a
 * permission prompt) carries none, so the fallback worker does not mistake a
 * hard task for a dead machine. Only two classes are named here, both
 * evidenced by the process itself or by the run-level error: a child that
 * never ran (spawn failed — no binary, no permission to exec), and an
 * auth-shaped run-level error. Anything else is the work, not the machine.
 */
export function agyFailureKind(
  exit: { code: number | null; signal: NodeJS.Signals | null },
  failureText: string | null,
): string | undefined {
  if (exit.code === null && exit.signal === null) return 'launchError';
  if (failureText && /authenticat|unauthori[sz]ed|api[ _-]?key|invalid key|not authenticated|login required/i.test(failureText)) return 'authRequired';
  return undefined;
}

/**
 * The JSON schema a run expected to open a PR is asked to answer in: agy
 * never returns a branch or a PR URL itself, so the worker asks the agent to
 * put them in its final response, in this shape. Only for runs that open a
 * PR — a groom's verdict, a handback's report, and a push-only run's handoff
 * are free text, and a schema demanding a PR URL would break them.
 */
export function agyJsonSchema(): string {
  return JSON.stringify({
    type: 'object',
    properties: {
      branch: { type: 'string', description: 'The git branch the work was committed and pushed to' },
      prUrl: { type: 'string', description: 'The URL of the pull request opened for the work' },
      summary: { type: 'string', description: 'One or two lines saying what the PR does' },
    },
    required: ['branch', 'prUrl'],
    additionalProperties: false,
  });
}

/** The branch and PR URL out of an agent's final response: the structured
 *  fields when it answered in the schema's shape, else the last PR link in
 *  the text. */
export function prFromResponse(response: string, repoUrl: string): { branch?: string; prUrl?: string } {
  try {
    const parsed = JSON.parse(response.trim()) as Record<string, unknown>;
    const branch = typeof parsed['branch'] === 'string' && parsed['branch'] ? parsed['branch'] : undefined;
    const prUrl = typeof parsed['prUrl'] === 'string' && parsed['prUrl'] ? parsed['prUrl'] : undefined;
    if (branch || prUrl) return { ...(branch ? { branch } : {}), ...(prUrl ? { prUrl } : {}) };
  } catch { /* free text, not the schema's shape */ }
  const prUrl = prUrlIn(response, repoUrl);
  return prUrl ? { prUrl } : {};
}

export interface AgyArgsOptions {
  cwd: string;
  model: ModelSpec | null;
  conversationId?: string;
  /** Require the final response in the `agyJsonSchema` shape. */
  jsonSchema?: boolean;
}

/**
 * The agy invocation, as Paperclip's adapter builds it: stream-json in and
 * out, the workspace as an added dir, `--dangerously-skip-permissions` (the
 * counterpart of claude-code's flag and of the latitude a Cursor agent has in
 * its VM), the model and effort when the config names them. No `--mode`: unset
 * means agy's default edit mode, as the adapter leaves it.
 */
export function agyArgs(opts: AgyArgsOptions): string[] {
  const args = [
    '--output-format', 'stream-json',
    '--input-format', 'stream-json',
    '--add-dir', opts.cwd,
    '--dangerously-skip-permissions',
  ];
  if (opts.conversationId) args.push('--conversation', opts.conversationId);
  if (opts.model) {
    args.push('--model', opts.model.id);
    const effort = opts.model.params?.['effort'] ?? opts.model.params?.['reasoning_effort'];
    if (effort && !modelHasEffortSuffix(opts.model.id)) args.push('--effort', effort);
  }
  if (opts.jsonSchema) args.push('--json-schema', agyJsonSchema());
  return args;
}

/** The API key the runner authenticates with, or null. The OAuth token file
 *  is a browser-login artifact and is NOT consulted here: the runner's path
 *  is the key. */
export function agyApiKey(env: NodeJS.ProcessEnv = process.env): string | null {
  return env['GEMINI_API_KEY'] || env['AGY_API_KEY'] || env['ANTIGRAVITY_API_KEY'] || null;
}

export interface AntigravityWorkerOptions {
  /** The `agy` executable. */
  bin: string;
  repoUrl: string;
  /** Commit every agent starts from. See CursorWorkerOptions.startingRef. */
  startingRef: string | null;
  model: ModelSpec | null;
  maxRunMinutes: number;
  /** Where clones live; one subdirectory per session. */
  workRoot: string;
  /** Token the agent's `git push` and `gh` use. Null = the machine's own
   *  credentials (gh login, git credential helper), which is the local case. */
  ghToken: string | null;
  /** Sessions that run at once; the rest queue. Default: no limit. */
  maxSessions?: number;
  log?: (msg: string) => void;
}

/** One `agy` invocation. */
interface Run {
  sessionId: string;
  child: ChildProcess;
  stdout: string[];
  stderr: string[];
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  startedAt: number;
  /** Work time the same task already spent in runs the budget cut off. */
  priorMs: number;
  /** Whether this is the last turn a run gets after its budget ran out. */
  wrappedUp: boolean;
  /** How many times it ended with no PR and was asked to finish. */
  noPrResumes: number;
}

/** One agent: a clone and every run made in it. */
interface Session {
  workspace: string;
  name: string | undefined;
  branch: string | null;
  /** The existing PR whose branch this session works on, when started on one. */
  prUrl: string | null;
  /** The model this session runs, follow-ups included. */
  model: ModelSpec | null;
  /** Whether a turn that ends with no PR is asked to finish one. */
  expectsPr: boolean;
  /** The agy conversation to resume, once a run has reported one. */
  conversationId: string | null;
  usage: TokenUsage[];
}

const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

export class AntigravityWorker implements CodingWorker {
  readonly runsEndWithProcess = true;
  private readonly runs = new Map<string, Run>();
  private readonly sessions = new Map<string, Session>();
  private readonly owner: string;
  private readonly repoName: string;
  /** The sessions this machine runs at once. Between turns a session holds no place. */
  private readonly turns: Gate;

  constructor(private readonly opts: AntigravityWorkerOptions) {
    const m = opts.repoUrl.match(/github\.com[/:]([^/]+)\/([^/.]+)/);
    if (!m) throw new Error(`AntigravityWorker: cannot read owner/repo from ${opts.repoUrl}`);
    this.owner = m[1]!;
    this.repoName = m[2]!;
    this.turns = new Gate(opts.maxSessions ?? Infinity);
    mkdirSync(opts.workRoot, { recursive: true });
    sweepWorkspaces(opts.workRoot);
    // A tick that dies must not leave agy running headless on the machine
    // with nobody to read its result.
    const killAll = () => {
      for (const run of this.runs.values()) run.child.kill('SIGTERM');
    };
    process.once('exit', killAll);
    for (const sig of ['SIGINT', 'SIGTERM'] as const) {
      process.once(sig, () => { killAll(); process.exit(sig === 'SIGINT' ? 130 : 143); });
    }
  }

  get startingRef(): string | null {
    return this.opts.startingRef;
  }

  private get repo(): string {
    return `${this.owner}/${this.repoName}`;
  }

  private log(msg: string): void {
    this.opts.log?.(msg);
  }

  /**
   * Verify the binary runs before any clone is made, and that an API key is
   * set. The binary check spawns it and waits for it to exit or fail: any
   * exit counts as running (the flag is only a probe — no `agy --version`
   * behaviour is verified anywhere this worker's evidence comes from, so the
   * exit code is not read as a version). Auth is the API key alone; the
   * OAuth token file is a browser-login artifact, not a runner credential.
   * Headless API-key auth on a clean machine is UNVERIFIED — see the header.
   */
  async check(): Promise<string> {
    const probe = await new Promise<{ ran: boolean; output: string }>((resolvePromise) => {
      const child = spawn(this.opts.bin, ['--help'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout?.setEncoding('utf8').on('data', (d: string) => { output += d; });
      child.stderr?.setEncoding('utf8').on('data', (d: string) => { output += d; });
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolvePromise({ ran: false, output }); }, 15_000);
      child.once('error', () => { clearTimeout(timer); resolvePromise({ ran: false, output }); });
      child.once('close', () => { clearTimeout(timer); resolvePromise({ ran: true, output }); });
    });
    if (!probe.ran) {
      throw new Error(
        `Antigravity CLI not runnable as "${this.opts.bin}" (${probe.output.trim().slice(0, 300) || 'it did not start or did not answer'}). Install it, or point FACTORY_AGY_BIN at it.`,
      );
    }
    if (!agyApiKey()) {
      throw new Error(
        'AntigravityWorker: no API key for agy: set GEMINI_API_KEY, AGY_API_KEY, or ANTIGRAVITY_API_KEY. The OAuth token file under ~/.gemini/ is a browser-login artifact and is not used for the runner; headless API-key auth on a clean machine is unverified — see src/antigravityWorker.ts.',
      );
    }
    return 'agy runs; an API key is set';
  }

  /** Waits for a place among the sessions this machine runs at once. */
  private async enterTurn(name: string): Promise<void> {
    if (this.turns.tryEnter()) return;
    this.log(`${this.turns.size} agy sessions running, the machine's limit${this.turns.waiting ? `, and ${this.turns.waiting} waiting` : ''}; ${name} waits for one to end`);
    return this.turns.enter();
  }

  /** Whether a PR is open from this branch: the agent may have opened one and not said so. */
  private async branchHasPr(branch: string): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync('gh', ['pr', 'list', '-R', this.repo, '--head', branch, '--state', 'open', '--json', 'url'], { env: workspaceChildEnv(this.opts.ghToken) });
      return (JSON.parse(stdout) as unknown[]).length > 0;
    } catch {
      return false;
    }
  }

  /** Starts the turn; its place is given up when the process ends. */
  private async launch(sessionId: string, session: Session, prompt: string, carried?: Pick<Run, 'priorMs' | 'wrappedUp' | 'noPrResumes'>, entered = false): Promise<RunHandle> {
    if (!entered) await this.enterTurn(session.name ?? sessionId);
    let child: ChildProcess;
    try {
      child = spawn(this.opts.bin, agyArgs({
        cwd: session.workspace,
        model: session.model,
        ...(session.conversationId ? { conversationId: session.conversationId } : {}),
        jsonSchema: session.expectsPr,
      }), {
        cwd: session.workspace,
        env: workspaceChildEnv(this.opts.ghToken),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      this.turns.leave();
      throw err;
    }
    const run: Run = {
      sessionId,
      child,
      stdout: [],
      stderr: [],
      startedAt: Date.now(),
      priorMs: carried?.priorMs ?? 0,
      wrappedUp: carried?.wrappedUp ?? false,
      noPrResumes: carried?.noPrResumes ?? 0,
      exited: new Promise((res) => {
        child.once('error', (err) => { run.stderr.push(String(err.message)); res({ code: null, signal: null }); });
        child.once('close', (code, signal) => res({ code, signal }));
      }),
    };
    void run.exited.then(() => this.turns.leave());
    child.stdout!.setEncoding('utf8').on('data', (d: string) => run.stdout.push(d));
    child.stderr!.setEncoding('utf8').on('data', (d: string) => run.stderr.push(d));
    // The prompt goes on stdin as one JSONL line: no argv length limit, no
    // shell quoting. (The legacy text mode, `--print <prompt>`, is not used.)
    child.stdin!.on('error', () => { /* the child died before reading; exit code says so */ });
    child.stdin!.end(`${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`);

    const runId = randomUUID();
    this.runs.set(runId, run);
    this.log(`${session.conversationId ? 'follow-up on' : 'launched'} agy session ${sessionId} (pid ${child.pid ?? '?'}) in ${session.workspace}`);
    return { agentId: sessionId, runId };
  }

  async start(prompt: string, opts: StartOptions = {}): Promise<RunHandle> {
    if (opts.startingRef) throw new Error('AntigravityWorker starts every agent from the tick\'s pinned commit');
    const sessionId = randomUUID();
    // Setting up takes its place too.
    await this.enterTurn(opts.name ?? sessionId);
    let prepared;
    try {
      prepared = await prepareLocalWorkspace(sessionId, {
        repoUrl: this.opts.repoUrl,
        startingRef: this.opts.startingRef,
        workRoot: this.opts.workRoot,
        ghToken: this.opts.ghToken,
        log: (m) => this.log(m),
      }, opts);
    } catch (err) {
      this.turns.leave();
      throw err;
    }
    const session: Session = {
      workspace: prepared.workspace,
      name: opts.name,
      branch: prepared.branch,
      prUrl: prepared.prUrl,
      model: opts.model ?? this.opts.model,
      expectsPr: prepared.expectsPr,
      conversationId: null,
      usage: [],
    };
    this.sessions.set(sessionId, session);
    return this.launch(sessionId, session, prompt, undefined, true);
  }

  async continueRun(handle: RunHandle, instruction: string): Promise<RunHandle> {
    const session = this.sessions.get(handle.agentId);
    if (!session) throw new Error(`AntigravityWorker: no workspace for session ${handle.agentId} in this process`);
    return this.launch(handle.agentId, session, instruction);
  }

  async awaitResult(handle: RunHandle): Promise<RunResult> {
    const run = this.runs.get(handle.runId);
    if (!run) throw new Error(`AntigravityWorker: unknown run ${handle.runId}`);
    const session = this.sessions.get(handle.agentId)!;

    const deadline = run.startedAt + this.opts.maxRunMinutes * 60_000 - run.priorMs;
    let timer: NodeJS.Timeout | undefined;
    const budget = new Promise<'budget'>((res) => { timer = setTimeout(() => res('budget'), Math.max(0, deadline - Date.now())); });
    const outcome = await Promise.race([run.exited, budget]);
    clearTimeout(timer);

    if (outcome === 'budget') {
      await this.cancel(handle);
      // A run that publishes code gets a last turn to publish what it has; its
      // budget is that turn's length, and a turn with no PR is not asked again.
      if (!session.branch || run.wrappedUp) throw new RunBudgetExceeded(handle.runId, this.opts.maxRunMinutes);
      this.log(`agy session ${handle.agentId} ran out of its ${this.opts.maxRunMinutes}-minute budget; giving it ${WRAP_UP_MINUTES} minutes to publish what it has`);
      const next = await this.launch(handle.agentId, session, WRAP_UP_NOTE, {
        priorMs: (this.opts.maxRunMinutes - WRAP_UP_MINUTES) * 60_000,
        wrappedUp: true,
        noPrResumes: MAX_NO_PR_RESUMES,
      });
      return this.awaitResult(next);
    }

    const stdout = run.stdout.join('');
    const stderr = run.stderr.join('');
    const parsed = parseAgyJsonl(stdout);
    if (parsed.sessionId) session.conversationId = parsed.sessionId;
    const usage = usageFromAgy(parsed);
    if (usage) session.usage.push(usage);

    const { failed, errorMessage } = agyFailed(parsed, outcome.code);
    const response = parsed.response ?? parsed.assistantText;
    const tail = (s: string) => s.trim().split('\n').slice(-20).join('\n');
    const resultText = response || (failed ? errorMessage ?? tail(stderr) ?? tail(stdout) : '');
    if (failed) {
      this.log(`agy session ${handle.agentId} ended: exit ${outcome.code ?? `signal ${outcome.signal}`}${errorMessage ? ` — ${errorMessage.slice(0, 200)}` : ''}`);
    }
    // The machine-readable failure class, when the run failed at the
    // machinery level: what the fallback worker switches on. The run-level
    // error names it; else the stderr tail, where a spawn failure lands.
    const failureKind = failed ? agyFailureKind(outcome, errorMessage ?? (tail(stderr) || null)) : undefined;

    const found = prFromResponse(response, this.opts.repoUrl);
    if (!failed && session.expectsPr && !found.prUrl && run.noPrResumes < MAX_NO_PR_RESUMES && !(await this.branchHasPr(session.branch!))) {
      this.log(`agy session ${handle.agentId} ended its turn with no PR; asking it once to finish`);
      const next = await this.launch(handle.agentId, session, NO_PR_RESUME_NOTE, {
        priorMs: run.priorMs + (Date.now() - run.startedAt),
        wrappedUp: run.wrappedUp,
        noPrResumes: run.noPrResumes + 1,
      });
      return this.awaitResult(next);
    }

    // The branch the agent left HEAD on, if it is a branch at all: a
    // read-only session stays detached at the pinned commit.
    let branch: string | undefined;
    if (session.branch) {
      const head = await headBranch(session.workspace, this.opts.ghToken);
      branch = head === 'HEAD' ? session.branch : head;
      // A push-only branch the agent never pushed is no branch at all: the
      // factory would try to open a PR from it.
      if (!session.expectsPr && !session.prUrl) {
        const pushed = await branchPushed(session.workspace, branch, this.opts.ghToken);
        if (!pushed) branch = undefined;
      }
    }
    // agy never returns a branch itself: the structured response is the only
    // place one comes from, and HEAD is what the agent actually left behind.
    const reportedBranch = found.branch ?? branch;

    return {
      status: failed ? (outcome.signal ? 'CANCELLED' : 'ERROR') : 'FINISHED',
      resultText,
      branch: reportedBranch,
      // Only an agent told to open a PR names it at the end. Any other links
      // are PRs it read. A push-only branch's PR is found by branch — and a
      // run that opened a PR the agent never named is found the same way, by
      // the controller. No PR URL here means none was found, and the run
      // counts as a refuted groom.
      prUrl: session.expectsPr || session.prUrl ? found.prUrl : undefined,
      durationMs: parsed.durationSeconds !== null ? Math.round(parsed.durationSeconds * 1000) : Date.now() - run.startedAt,
      ...(run.wrappedUp ? { overBudget: true } : {}),
      ...(failureKind ? { failureKind } : {}),
      ...(failed && errorMessage ? { failureMessage: errorMessage.slice(0, 300) } : {}),
    };
  }

  async usage(agentId: string): Promise<TokenUsage | undefined> {
    return sumUsage(this.sessions.get(agentId)?.usage ?? []);
  }

  async cancel(handle: RunHandle): Promise<void> {
    const run = this.runs.get(handle.runId);
    if (!run) {
      this.log(`run ${handle.runId} is not in this process; a local run dies with the tick that started it`);
      return;
    }
    if (run.child.exitCode !== null || run.child.signalCode !== null) return;
    // agy has no mid-run cancel handle: the process is killed. SIGTERM
    // first, so it can write a result event; SIGKILL if it does not.
    run.child.kill('SIGTERM');
    const grace = new Promise<void>((res) => setTimeout(res, KILL_GRACE_MS));
    await Promise.race([run.exited.then(() => undefined), grace]);
    if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL');
  }

  async done(handle: RunHandle): Promise<void> {
    this.sessions.delete(handle.agentId);
  }

  /**
   * Kill every agy child still running and forget every session, whatever
   * phase opened it. The tick calls this in a `finally` after the phases:
   * the counterpart of the muse worker's `closeAll` — a session the
   * controller never `done()`d leaves a child process holding the tick's
   * event loop open. Bounded: the children get one SIGTERM and at most five
   * seconds to exit on it; the tick's force-exit (P0-3 watchdog) ends the
   * process regardless.
   */
  async closeAll(): Promise<void> {
    const runs = [...this.runs.values()];
    for (const run of runs) {
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGTERM');
    }
    await Promise.race([
      Promise.all(runs.map((r) => r.exited.then(() => undefined))),
      sleep(5_000),
    ]);
    const n = this.sessions.size;
    this.runs.clear();
    this.sessions.clear();
    if (n > 0) this.log(`closed ${n} agy session(s)`);
  }

  opaqueRunNote(handle: RunHandle): string {
    const session = this.sessions.get(handle.agentId);
    return session
      ? `agy gave no reason; the session ran in ${session.workspace} — its clone holds what the agent left behind`
      : `agy gave no reason; no session for ${handle.agentId} in this process`;
  }
}
