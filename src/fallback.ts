// The fallback worker: one CodingWorker that runs a chain of runtimes in
// order, switching when the one in use fails machine-wide.
//
// Dec 1 2026 the factory's first live tick ran nine muse-code sessions that
// all failed in ~0.1s — the machine was dead (most likely an invalid
// META_API_KEY) — and the tick burned every phase on it, then hung for
// 5h47m. The fallback exists so that never happens again: the first
// machine-wide failure moves the rest of the tick to the next worker in the
// chain, and a tick whose workers all fail ends cleanly with the failure
// recorded instead of burning the chain.
//
// The switch rule, and what it is not:
//
//   - It switches on a MACHINE-WIDE failure: a run that ended ERROR with a
//     failure kind in MACHINE_WIDE_FAILURE_KINDS (auth, launch, config,
//     environment, model, host internals), or a `start()` that threw (no
//     agent ever launched, so no work is lost by retrying on the next
//     worker), or a `check()` that failed while building the chain. The
//     first such failure switches; the remaining phases start on the new
//     worker.
//   - It does NOT switch on a prompt-specific failure: a run that finished
//     (whatever the agent concluded), a run that failed without a
//     machine-wide kind (the agent fumbled, the task was too big, the turn
//     hit its step limit), or a cancelled run. Those say something about
//     the work, not the machine, and the same work on another worker would
//     fail the same way.
//   - Each worker is tried at most once per tick, in chain order. A
//     session opened on a worker stays on that worker: `continueRun`,
//     `awaitResult`, `cancel`, `done`, and `usage` route to the worker that
//     owns the handle, even after a switch. Only new `start()`s go to the
//     new worker. A phase already running on the dead worker finishes on
//     it; the next phase starts on the fallback.
//   - When the chain is exhausted the tick ends the way it would have
//     without a fallback: the failing result is returned, the throwing
//     `start()` rethrows, and the tick's `finally` closes every session
//     (see `closeAll`) and the process exits. A worker that failed
//     machine-wide never starts another session: once the chain is
//     exhausted a new `start()` throws at once, so the remaining phases
//     fail fast instead of burning sessions on a dead machine the way the
//     Dec 1 tick burned nine on muse-code.
//
// The wrapper is transparent to the controller: phases call `start` /
// `awaitResult` / `done` exactly as before. Every switch is logged and
// reported through `onSwitch` (the tick records it in telemetry).

import type { CodingWorker, RunHandle, RunResult, StartOptions, TokenUsage, WorkerKind } from './types.ts';

/** One switch inside a tick, in order. */
export interface WorkerSwitch {
  from: WorkerKind;
  to: WorkerKind;
  /** What failed, in the failing worker's own words: the error kind and the
   *  first line of its message. */
  reason: string;
  at: string;
}

/**
 * Turn error kinds that say the machine failed, not the work. The muse-code
 * worker names these from the SDK's `TurnErrorKind`; the antigravity worker
 * names `launchError` (a binary that never started) and `authRequired` (an
 * auth-shaped run-level error) and nothing else. Excluded on purpose:
 * `stepLimit` and `contextOverflow` are about the size of the work,
 * `reasoningReplayRefused` about the turn's own history, `mcpLinkError`
 * about one agent's MCP setup — none of them says the next task on the same
 * machine would fail too.
 */
export const MACHINE_WIDE_FAILURE_KINDS: ReadonlySet<string> = new Set([
  'authRequired',
  'launchError',
  'workflowLaunchError',
  'configError',
  'environmentError',
  'modelError',
  'projectionError',
  'logError',
]);

/** Whether a run's failure is machine-wide: it ended ERROR with a named
 *  machine-wide kind. Anything else — finished, cancelled, failed without a
 *  kind — is the work, not the machine. */
export function isMachineWideFailure(result: RunResult): boolean {
  return result.status === 'ERROR'
    && result.failureKind !== undefined
    && MACHINE_WIDE_FAILURE_KINDS.has(result.failureKind);
}

export interface FallbackWorkerOptions {
  /** Ordered chain, primary first. The primary must already be built and
   *  checked (see `buildWorker`); the rest are built lazily, only when the
   *  tick switches to them, so a tick that never fails never pays for a
   *  fallback it does not use. */
  chain: WorkerKind[];
  /** The built primary worker: `chain[0]`, constructed and checked. */
  primary: CodingWorker;
  /** The tick's pinned starting ref, for `startingRef` before any worker is
   *  built and for the fallback workers `build` constructs. */
  startingRef: string | null;
  /** Construct and check one worker of the kind, as `buildWorker` does for
   *  the primary. A build that throws marks the kind dead for this tick. */
  build: (kind: WorkerKind) => Promise<CodingWorker>;
  log?: (msg: string) => void;
  /** Called on every switch, with the switch record — the tick records it in
   *  telemetry. */
  onSwitch?: ((s: WorkerSwitch) => void) | undefined;
}

export class FallbackWorker implements CodingWorker {
  private readonly chain: WorkerKind[];
  private readonly buildOne: (kind: WorkerKind) => Promise<CodingWorker>;
  private readonly logFn: (msg: string) => void;
  private readonly onSwitch?: ((s: WorkerSwitch) => void) | undefined;
  private readonly startingRefValue: string | null;
  private readonly workers = new Map<WorkerKind, CodingWorker>();
  private readonly runOwners = new Map<string, CodingWorker>();
  private readonly runAgents = new Map<string, string>();
  private readonly agentOwners = new Map<string, CodingWorker>();
  private readonly agentKinds = new Map<string, WorkerKind>();
  private readonly dead = new Set<WorkerKind>();
  /** The kind new starts go to, or null when the chain is exhausted: every
   *  worker failed machine-wide, and no new session starts on any of them. */
  private activeKind: WorkerKind | null;
  /** Every switch this tick made, in order. */
  readonly switches: WorkerSwitch[] = [];

  constructor(opts: FallbackWorkerOptions) {
    if (opts.chain.length === 0) throw new Error('FallbackWorker: the worker chain is empty');
    this.chain = [...opts.chain];
    this.buildOne = opts.build;
    this.logFn = opts.log ?? (() => {});
    this.onSwitch = opts.onSwitch;
    this.startingRefValue = opts.startingRef;
    this.workers.set(this.chain[0]!, opts.primary);
    this.activeKind = this.chain[0]!;
  }

  get startingRef(): string | null {
    return this.activeKind !== null ? this.workers.get(this.activeKind)?.startingRef ?? this.startingRefValue : this.startingRefValue;
  }

  /** Whether the active worker's runs end with this process: the handback
   *  path reads this to decide whether to await a run it handed back. */
  get runsEndWithProcess(): boolean {
    return this.activeKind !== null ? this.workers.get(this.activeKind)?.runsEndWithProcess ?? true : true;
  }

  /** The worker kind running the tick's new starts right now, or null when
   *  the chain is exhausted. */
  get currentKind(): WorkerKind | null {
    return this.activeKind;
  }

  /** The worker kind that ran a session, for the telemetry record of the
   *  phase that used it: a groom that ran on muse-code says muse-code even
   *  after the tick switched to antigravity. */
  kindFor(agentId: string): WorkerKind | undefined {
    return this.agentKinds.get(agentId);
  }

  private log(msg: string): void {
    this.logFn(msg);
  }

  private kindOf(worker: CodingWorker): WorkerKind | undefined {
    for (const [kind, w] of this.workers) if (w === worker) return kind;
    return undefined;
  }

  /**
   * Move the tick to the next kind in the chain that has not been tried and
   * can be built and checked. Returns false when the chain is exhausted (the
   * caller then returns or rethrows the failure it already holds) — and the
   * active kind goes null, so no new session starts on a dead worker.
   */
  private async switchToNext(reason: string): Promise<boolean> {
    const from = this.activeKind;
    if (from === null) return false;
    this.dead.add(from);
    const idx = this.chain.indexOf(from);
    for (let i = idx + 1; i < this.chain.length; i++) {
      const kind = this.chain[i]!;
      if (this.dead.has(kind)) continue;
      try {
        const worker = await this.buildOne(kind);
        this.workers.set(kind, worker);
        this.activeKind = kind;
        const sw: WorkerSwitch = { from, to: kind, reason: reason.slice(0, 300), at: new Date().toISOString() };
        this.switches.push(sw);
        this.log(`worker fallback: ${from} failed machine-wide (${sw.reason}); switching to ${kind} for the rest of the tick`);
        this.onSwitch?.(sw);
        return true;
      } catch (err) {
        this.dead.add(kind);
        this.log(`worker ${kind} unavailable as a fallback: ${(err as Error).message}`);
      }
    }
    this.activeKind = null;
    return false;
  }

  async start(prompt: string, opts: StartOptions = {}): Promise<RunHandle> {
    for (;;) {
      // The chain is exhausted: every worker failed machine-wide. Fail fast
      // here, without starting a session on a dead machine.
      if (this.activeKind === null) {
        throw new Error('no worker left in the chain: every worker failed machine-wide');
      }
      const worker = this.workers.get(this.activeKind)!;
      try {
        const handle = await worker.start(prompt, opts);
        this.runOwners.set(handle.runId, worker);
        this.runAgents.set(handle.runId, handle.agentId);
        this.agentOwners.set(handle.agentId, worker);
        this.agentKinds.set(handle.agentId, this.activeKind);
        return handle;
      } catch (err) {
        // A start that threw never launched an agent — no prompt ran — so
        // retrying the same prompt on the next worker loses no work. A
        // start that threw on a worker already dead is not retried: the
        // chain is exhausted and the throw stands.
        const reason = `start failed on ${this.activeKind}: ${(err as Error).message.trim().split('\n')[0]}`;
        if (!(await this.switchToNext(reason))) throw err;
      }
    }
  }

  async continueRun(handle: RunHandle, instruction: string): Promise<RunHandle> {
    // A follow-up stays on the session's own worker: the session, its
    // branch, and its conversation live there, and another worker could not
    // resume them.
    const owner = this.agentOwners.get(handle.agentId);
    if (!owner) throw new Error(`FallbackWorker: no session for ${handle.agentId} in this process`);
    const next = await owner.continueRun(handle, instruction);
    this.runOwners.set(next.runId, owner);
    this.runAgents.set(next.runId, handle.agentId);
    return next;
  }

  async awaitResult(handle: RunHandle): Promise<RunResult> {
    const owner = this.runOwners.get(handle.runId) ?? this.agentOwners.get(handle.agentId);
    if (!owner) throw new Error(`FallbackWorker: unknown run ${handle.runId}`);
    const result = await owner.awaitResult(handle);
    if (isMachineWideFailure(result) && this.kindOf(owner) === this.activeKind) {
      const reason = result.failureKind!
        + (result.failureMessage ? `: ${result.failureMessage.trim().split('\n')[0]!.slice(0, 200)}` : '');
      await this.switchToNext(reason);
    }
    return result;
  }

  async usage(agentId: string): Promise<TokenUsage | undefined> {
    const owner = this.agentOwners.get(agentId);
    return owner ? owner.usage(agentId) : undefined;
  }

  async cancel(handle: RunHandle): Promise<void> {
    const owner = this.runOwners.get(handle.runId) ?? this.agentOwners.get(handle.agentId);
    if (owner) await owner.cancel(handle);
  }

  async done(handle: RunHandle): Promise<void> {
    const owner = this.agentOwners.get(handle.agentId);
    if (!owner) return;
    await owner.done?.(handle);
    this.agentOwners.delete(handle.agentId);
    this.agentKinds.delete(handle.agentId);
    for (const [runId, agentId] of [...this.runAgents]) {
      if (agentId === handle.agentId) {
        this.runOwners.delete(runId);
        this.runAgents.delete(runId);
      }
    }
  }

  opaqueRunNote(handle: RunHandle): string {
    const owner = this.agentOwners.get(handle.agentId);
    if (owner) return owner.opaqueRunNote(handle);
    const active = this.activeKind !== null ? this.workers.get(this.activeKind) : undefined;
    return active ? active.opaqueRunNote(handle) : `no worker in this process knows run ${handle.runId}`;
  }

  async agentForPr(prUrl: string): Promise<RunHandle | null> {
    const active = this.activeKind !== null ? this.workers.get(this.activeKind) : undefined;
    return active?.agentForPr ? active.agentForPr(prUrl) : null;
  }

  /**
   * Close every session every worker in the chain still holds. The tick
   * calls this in a `finally`: the counterpart of the per-phase `done()`,
   * for the sessions a phase never closed. It must never throw — a failure
   * to close one worker must not stop the others from closing.
   */
  async closeAll(): Promise<void> {
    for (const [kind, worker] of this.workers) {
      try {
        await worker.closeAll?.();
      } catch (err) {
        this.log(`could not close ${kind} sessions: ${(err as Error).message}`);
      }
    }
    this.runOwners.clear();
    this.runAgents.clear();
    this.agentOwners.clear();
    this.agentKinds.clear();
  }
}
