// EluvixWorker: CodingWorker stub for the Eluvix gateway.
//
// Eluvix's gateway (:3588) is an OpenAI-compatible model router. Its MCP
// tools include none that dispatch work, and the only real dispatch — Eluvix
// → Multica via `forwardMulticaHarness` — is chat-shaped: no run handle, no
// repo or branch, transcript-as-text, no cancel from any API. There is NO
// task-dispatch surface today, so this worker implements the interface and
// throws, naming the missing piece, rather than faking a run. Until the
// endpoint exists, use `muse-code`, `antigravity`, or `muse-queue`.
//
// The design sketch for the missing endpoint lives in docs/how-it-works.md
// ("Eluvix task dispatch (design sketch)"). Implementing the Eluvix side is
// a separate repo's work, not this engine's.

import type { CodingWorker, RunHandle, RunResult, StartOptions, TokenUsage } from './types.ts';

/** The missing piece, named in full: what `start()` and `check()` throw. */
export const ELUVIX_MISSING_ENDPOINT =
  'Eluvix has no task-dispatch endpoint yet. The worker needs `POST /api/v1/tasks` (prompt, repo, branch, base, agent, timeoutMs) returning a taskId, plus `GET /api/v1/tasks/{id}` (status/branch/prUrl/usage) and `POST /api/v1/tasks/{id}/cancel` — see the design sketch in docs/how-it-works.md. Until that endpoint exists, use `muse-code`, `antigravity`, or `muse-queue`.';

export interface EluvixWorkerOptions {
  /** The gateway's base URL. Read today only to name it in the error. */
  baseUrl: string;
  repoUrl: string;
  startingRef: string | null;
  log?: (msg: string) => void;
}

export class EluvixWorker implements CodingWorker {
  constructor(private readonly opts: EluvixWorkerOptions) {}

  get startingRef(): string | null {
    return this.opts.startingRef;
  }

  /** Fails fast with the missing piece: there is no host to verify, because
   *  there is no endpoint to call. */
  async check(): Promise<string> {
    throw new Error(`${ELUVIX_MISSING_ENDPOINT} (gateway: ${this.opts.baseUrl})`);
  }

  async start(_prompt: string, _opts?: StartOptions): Promise<RunHandle> {
    throw new Error(ELUVIX_MISSING_ENDPOINT);
  }

  async continueRun(handle: RunHandle, _instruction: string): Promise<RunHandle> {
    throw new Error(ELUVIX_MISSING_ENDPOINT);
  }

  async awaitResult(handle: RunHandle): Promise<RunResult> {
    throw new Error(ELUVIX_MISSING_ENDPOINT);
  }

  async usage(_agentId: string): Promise<TokenUsage | undefined> {
    return undefined;
  }

  async cancel(handle: RunHandle): Promise<void> {
    throw new Error(ELUVIX_MISSING_ENDPOINT);
  }

  opaqueRunNote(handle: RunHandle): string {
    return ELUVIX_MISSING_ENDPOINT;
  }
}
