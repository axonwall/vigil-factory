import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGY_SUCCESS_STATUS, agyApiKey, agyArgs, agyFailed, agyFailureKind, agyJsonSchema, modelHasEffortSuffix, parseAgyJsonl, prFromResponse, usageFromAgy,
} from '../src/antigravityWorker.ts';

const REPO_URL = 'https://github.com/o/r';

/** A canned agy transcript: init, a step, and a SUCCESS result. */
const CANNED = [
  JSON.stringify({ event: 'init', conversation_id: 'conv-1', init: { tools: ['edit'] } }),
  JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-1', step_type: 'agent_response', text_delta: 'working…' } }),
  JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conv-1',
      status: 'SUCCESS',
      response: '{"branch": "factory/123-fix-the-thing-abcdef01", "prUrl": "https://github.com/o/r/pull/7", "summary": "Fixes it"}',
      usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 10 },
      num_turns: 3,
      duration_seconds: 42,
      denied_actions: [],
    },
  }),
].join('\n');

describe('parseAgyJsonl', () => {
  it('reads a canned result event into session, status, response and usage', () => {
    const parsed = parseAgyJsonl(CANNED);
    expect(parsed.sessionId).toBe('conv-1');
    expect(parsed.status).toBe(AGY_SUCCESS_STATUS);
    expect(parsed.response).toContain('https://github.com/o/r/pull/7');
    expect(parsed.usage).toEqual({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 10 });
    expect(parsed.numTurns).toBe(3);
    expect(parsed.durationSeconds).toBe(42);
    expect(parsed.isError).toBe(false);
    expect(parsed.errorMessage).toBeNull();
    expect(parsed.malformedLines).toBe(0);
  });

  it('counts malformed lines and keeps the assistant text', () => {
    const parsed = parseAgyJsonl('{not json\nplain banner\n' + CANNED);
    expect(parsed.malformedLines).toBe(1);
    expect(parsed.assistantText).toBe('working…');
    expect(parsed.status).toBe('SUCCESS');
  });

  it('a run with no result event has no status', () => {
    const parsed = parseAgyJsonl(JSON.stringify({ event: 'init', conversation_id: 'conv-9' }));
    expect(parsed.sessionId).toBe('conv-9');
    expect(parsed.status).toBeNull();
    expect(parsed.isError).toBe(false);
  });

  it('a non-SUCCESS result is an error with its message', () => {
    const parsed = parseAgyJsonl(JSON.stringify({
      event: 'result', result: { status: 'FAILED', error_message: 'the model refused' },
    }));
    expect(parsed.isError).toBe(true);
    expect(parsed.errorMessage).toBe('the model refused');
  });
});

describe('agyFailed', () => {
  it('SUCCESS is not a failure; a failed status is', () => {
    expect(agyFailed(parseAgyJsonl(CANNED), 0)).toEqual({ failed: false, errorMessage: null, permissionDenied: false });
    const failed = parseAgyJsonl(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'boom' } }));
    expect(agyFailed(failed, 1).failed).toBe(true);
  });

  it('SUCCESS with an empty response and denied actions is a permission failure', () => {
    const parsed = parseAgyJsonl(JSON.stringify({
      event: 'result',
      result: { status: 'SUCCESS', response: '', denied_actions: [{ action: 'bash', display_name: 'Run a command' }] },
    }));
    expect(agyFailed(parsed, 0)).toMatchObject({ failed: true, permissionDenied: true });
  });

  it('no result event falls back to the exit code', () => {
    const parsed = parseAgyJsonl('');
    expect(agyFailed(parsed, 1).failed).toBe(true);
    expect(agyFailed(parsed, 0).failed).toBe(false);
  });
});

describe('usageFromAgy', () => {
  it('maps the result usage; none without a result', () => {
    expect(usageFromAgy(parseAgyJsonl(CANNED))).toEqual({
      inputTokens: 100, outputTokens: 50, cacheWriteTokens: 0, cacheReadTokens: 10, totalTokens: 160,
    });
    expect(usageFromAgy(parseAgyJsonl(''))).toBeNull();
  });
});

describe('agyJsonSchema', () => {
  it('requires branch and prUrl in the final response', () => {
    const schema = JSON.parse(agyJsonSchema()) as { required: string[]; properties: Record<string, unknown> };
    expect(schema.required).toEqual(['branch', 'prUrl']);
    expect(Object.keys(schema.properties).sort()).toEqual(['branch', 'prUrl', 'summary']);
  });
});

describe('prFromResponse', () => {
  it('reads the structured branch and PR URL', () => {
    expect(prFromResponse('{"branch": "factory/1-x-abc", "prUrl": "https://github.com/o/r/pull/7"}', REPO_URL))
      .toEqual({ branch: 'factory/1-x-abc', prUrl: 'https://github.com/o/r/pull/7' });
  });

  it('falls back to the last PR link in free text, as prUrlIn reads it', () => {
    expect(prFromResponse('Opened https://github.com/o/r/pull/7, see also https://github.com/o/r/pull/6', REPO_URL))
      .toEqual({ prUrl: 'https://github.com/o/r/pull/6' });
  });

  it('finds nothing where there is no PR', () => {
    expect(prFromResponse('No PR: the issue should not be built as scoped.', REPO_URL)).toEqual({});
  });
});

describe('agyArgs', () => {
  it('builds the stream-json invocation with the workspace as an added dir', () => {
    expect(agyArgs({ cwd: '/w', model: null })).toEqual([
      '--output-format', 'stream-json',
      '--input-format', 'stream-json',
      '--add-dir', '/w',
      '--dangerously-skip-permissions',
    ]);
  });

  it('adds model, effort, conversation resume, and the PR schema', () => {
    const args = agyArgs({ cwd: '/w', model: { id: 'gemini-3', params: { effort: 'high' } }, conversationId: 'conv-1', jsonSchema: true });
    expect(args).toContain('--model');
    expect(args).toContain('gemini-3');
    expect(args).toContain('--effort');
    expect(args).toContain('high');
    expect(args).toContain('--conversation');
    expect(args).toContain('conv-1');
    const schemaAt = args.indexOf('--json-schema');
    expect(schemaAt).toBeGreaterThan(-1);
    expect(JSON.parse(args[schemaAt + 1]!) as unknown).toEqual(JSON.parse(agyJsonSchema()));
  });

  it('does not pass --effort when the model id already carries the tier', () => {
    expect(modelHasEffortSuffix('gemini-3-high')).toBe(true);
    expect(modelHasEffortSuffix('gemini-3')).toBe(false);
    const args = agyArgs({ cwd: '/w', model: { id: 'gemini-3-high', params: { effort: 'high' } } });
    expect(args).not.toContain('--effort');
  });
});

describe('agyApiKey', () => {
  const keys = ['GEMINI_API_KEY', 'AGY_API_KEY', 'ANTIGRAVITY_API_KEY'];
  const saved = new Map<string, string | undefined>();
  beforeEach(() => { for (const k of keys) { saved.set(k, process.env[k]); delete process.env[k]; } });
  afterEach(() => { for (const k of keys) { const v = saved.get(k); if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  it('prefers GEMINI_API_KEY, then AGY_API_KEY, then ANTIGRAVITY_API_KEY', () => {
    expect(agyApiKey()).toBeNull();
    process.env['ANTIGRAVITY_API_KEY'] = 'third';
    expect(agyApiKey()).toBe('third');
    process.env['AGY_API_KEY'] = 'second';
    expect(agyApiKey()).toBe('second');
    process.env['GEMINI_API_KEY'] = 'first';
    expect(agyApiKey()).toBe('first');
  });
});

describe('agyFailureKind', () => {
  it('a child that never ran is a launch failure', () => {
    expect(agyFailureKind({ code: null, signal: null }, null)).toBe('launchError');
    expect(agyFailureKind({ code: null, signal: null }, 'spawn agy ENOENT')).toBe('launchError');
  });

  it('an auth-shaped run-level error is authRequired', () => {
    expect(agyFailureKind({ code: 1, signal: null }, 'authentication failed: invalid API key')).toBe('authRequired');
    expect(agyFailureKind({ code: 1, signal: null }, 'request unauthorized (401)')).toBe('authRequired');
    expect(agyFailureKind({ code: 1, signal: null }, 'not authenticated; run agy login')).toBe('authRequired');
  });

  it('a run the agent fumbled carries no kind — a hard task is not a dead machine', () => {
    expect(agyFailureKind({ code: 1, signal: null }, 'tool "edit" failed: file not found')).toBeUndefined();
    expect(agyFailureKind({ code: 1, signal: null }, null)).toBeUndefined();
    expect(agyFailureKind({ code: 0, signal: null }, null)).toBeUndefined();
  });

  it('auto-denied actions are not auth: the agent was refused a permission, not a login', () => {
    expect(agyFailureKind({ code: 1, signal: null }, 'some actions were denied by the permission system')).toBeUndefined();
  });
});
