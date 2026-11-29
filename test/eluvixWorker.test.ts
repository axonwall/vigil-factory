import { describe, expect, it } from 'vitest';
import { ELUVIX_MISSING_ENDPOINT, EluvixWorker } from '../src/eluvixWorker.ts';

describe('EluvixWorker', () => {
  const worker = () => new EluvixWorker({ baseUrl: 'http://127.0.0.1:3588', repoUrl: 'https://github.com/o/r', startingRef: null });

  it('start throws naming the missing task-dispatch endpoint, never faking a run', async () => {
    await expect(worker().start('Do the thing')).rejects.toThrow(ELUVIX_MISSING_ENDPOINT);
  });

  it('check fails fast with the same message', async () => {
    await expect(worker().check()).rejects.toThrow(/no task-dispatch endpoint yet/);
  });

  it('continueRun, awaitResult, and cancel throw the same error', async () => {
    const w = worker();
    await expect(w.continueRun({ agentId: 'x', runId: 'y' }, 'more')).rejects.toThrow(/POST \/api\/v1\/tasks/);
    await expect(w.awaitResult({ agentId: 'x', runId: 'y' })).rejects.toThrow(/GET \/api\/v1\/tasks\/\{id\}/);
    await expect(w.cancel({ agentId: 'x', runId: 'y' })).rejects.toThrow(/POST \/api\/v1\/tasks\/\{id\}\/cancel/);
  });

  it('usage is undefined and the run note names the missing piece', async () => {
    const w = worker();
    await expect(w.usage('eluvix')).resolves.toBeUndefined();
    expect(w.opaqueRunNote({ agentId: 'x', runId: 'y' })).toBe(ELUVIX_MISSING_ENDPOINT);
    expect(w.startingRef).toBeNull();
  });
});
