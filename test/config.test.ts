import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentCredentials, epicGroomModel, goalModel, loadConfig, loadVerification, reviewModel, workerChain } from '../src/config.ts';
import { isolatedRunner } from '../src/controller.ts';

function configDir(worker: Record<string, unknown>, groom: Record<string, unknown> = {}, rest: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(resolve(tmpdir(), 'factory-config-'));
  writeFileSync(resolve(dir, 'factory.config.json'), JSON.stringify({
    repo: { owner: 'o', name: 'r', url: 'https://github.com/o/r' },
    worker: { kind: 'cursor', model: null, pollIntervalSeconds: 30, maxRunMinutes: 90, ...worker },
    labels: { factoryPr: 'factory', issueInProgress: 'factory:wip', groomed: 'factory:groomed', needsWork: 'factory:needs-work' },
    groom: { maxPerTick: 5, principlesFile: 'principles.example.md', ...groom },
    selector: { enabled: false, maxCandidates: 100 },
    ...rest,
  }));
  return dir;
}

describe('agent credentials', () => {
  it('a config that predates agentEnv hands over nothing', () => {
    const config = loadConfig(configDir({}));
    expect(config.worker.agentEnv).toEqual([]);
    expect(agentCredentials(config, {})).toEqual({ present: [], values: {}, missing: [] });
  });

  it('only what is set here is forwarded; the rest is named as missing', () => {
    const config = loadConfig(configDir({ agentEnv: [
      { name: 'MODEL_API_KEY', description: 'Model provider' },
      { name: 'OPENAI_API_KEY', description: 'OpenAI' },
    ] }));
    const creds = agentCredentials(config, { MODEL_API_KEY: 'AQ.x', OPENAI_API_KEY: '' });
    expect(creds.present.map((c) => c.name)).toEqual(['MODEL_API_KEY']);
    expect(creds.values).toEqual({ MODEL_API_KEY: 'AQ.x' });
    expect(creds.missing).toEqual(['OPENAI_API_KEY']);
  });

  it('refuses a name Cursor would reject, and a credential with nothing to say about it', () => {
    expect(() => loadConfig(configDir({ agentEnv: [{ name: 'CURSOR_THING', description: 'x' }] }))).toThrow(/not a usable environment variable name/);
    expect(() => loadConfig(configDir({ agentEnv: [{ name: 'has-dash', description: 'x' }] }))).toThrow(/not a usable environment variable name/);
    expect(() => loadConfig(configDir({ agentEnv: [{ name: 'OK_NAME', description: '' }] }))).toThrow(/needs a description/);
  });
});

describe('tests policy', () => {
  it('a config that predates it keeps no tests; a deployment turns it on', () => {
    expect(loadConfig(configDir({})).tests).toEqual({ keep: false });
    expect(loadConfig(configDir({}, {}, { tests: { keep: true } })).tests.keep).toBe(true);
  });
});

describe('verification', () => {
  it('a deployment with no file of its own gets the built-in live test', () => {
    const dir = configDir({});
    expect(loadVerification(loadConfig(dir), dir)).toEqual({ keepTests: false });
  });

  it('a deployment\'s own file is what agents are handed, beside its tests policy', () => {
    const dir = configDir({}, {}, { tests: { keep: true }, verify: { file: 'verify.md' } });
    writeFileSync(resolve(dir, 'verify.md'), '\nPlan the recipe; never apply it.\n');
    expect(loadVerification(loadConfig(dir), dir)).toEqual({ keepTests: true, live: 'Plan the recipe; never apply it.' });
  });

  it('a file the config names and the deployment lacks stops the tick', () => {
    const dir = configDir({}, {}, { verify: { file: 'verify.md' } });
    expect(() => loadVerification(loadConfig(dir), dir)).toThrow(/verify\.file not found/);
  });
});

describe('merge policy', () => {
  it('no deployment bypasses an approval unless it says so', () => {
    expect(loadConfig(configDir({})).merge).toEqual({ bypassApproval: false });
    expect(loadConfig(configDir({}, {}, { merge: { bypassApproval: true } })).merge.bypassApproval).toBe(true);
  });
});

describe('model override', () => {
  const models = {
    opus: { id: 'claude-opus-5-5', params: { effort: 'medium' } },
    grok: { id: 'grok-4.7', params: { reasoning_effort: 'medium' } },
  };
  const withModel = (value: string | undefined, fn: () => void) => {
    const prev = process.env['FACTORY_MODEL'];
    if (value === undefined) delete process.env['FACTORY_MODEL']; else process.env['FACTORY_MODEL'] = value;
    try { fn(); } finally {
      if (prev === undefined) delete process.env['FACTORY_MODEL']; else process.env['FACTORY_MODEL'] = prev;
    }
  };

  it('an empty FACTORY_MODEL leaves worker.model as configured', () => {
    withModel('', () => {
      expect(loadConfig(configDir({ model: models.opus, models })).worker.model).toEqual(models.opus);
    });
  });

  it('FACTORY_MODEL runs the named model instead', () => {
    withModel('grok', () => {
      expect(loadConfig(configDir({ model: models.opus, models })).worker.model).toEqual(models.grok);
    });
  });

  it('refuses a name worker.models does not have', () => {
    withModel('gpt', () => {
      expect(() => loadConfig(configDir({ model: models.opus, models }))).toThrow(/names no model/);
    });
    withModel('grok', () => {
      expect(() => loadConfig(configDir({}))).toThrow(/has: none/);
    });
  });
});

describe('FACTORY_MAX_SESSIONS', () => {
  const withMaxSessions = (value: string | undefined, fn: () => void) => {
    const prev = process.env['FACTORY_MAX_SESSIONS'];
    if (value === undefined) delete process.env['FACTORY_MAX_SESSIONS']; else process.env['FACTORY_MAX_SESSIONS'] = value;
    try { fn(); } finally {
      if (prev === undefined) delete process.env['FACTORY_MAX_SESSIONS']; else process.env['FACTORY_MAX_SESSIONS'] = prev;
    }
  };

  it('overrides worker.localMaxSessions, and an empty one leaves it as configured', () => {
    withMaxSessions('4', () => expect(loadConfig(configDir({ localMaxSessions: 2 })).worker.localMaxSessions).toBe(4));
    withMaxSessions('', () => expect(loadConfig(configDir({ localMaxSessions: 2 })).worker.localMaxSessions).toBe(2));
    withMaxSessions('', () => expect(loadConfig(configDir({})).worker.localMaxSessions).toBe(1));
  });

  it('refuses anything but a positive integer', () => {
    withMaxSessions('0', () => expect(() => loadConfig(configDir({}))).toThrow(/positive integer/));
    withMaxSessions('many', () => expect(() => loadConfig(configDir({}))).toThrow(/positive integer/));
  });
});

describe('FACTORY_MAX_JOBS', () => {
  const withMaxJobs = (value: string | undefined, fn: () => void) => {
    const prev = process.env['FACTORY_MAX_JOBS'];
    if (value === undefined) delete process.env['FACTORY_MAX_JOBS']; else process.env['FACTORY_MAX_JOBS'] = value;
    try { fn(); } finally {
      if (prev === undefined) delete process.env['FACTORY_MAX_JOBS']; else process.env['FACTORY_MAX_JOBS'] = prev;
    }
  };

  it('overrides maxConcurrentJobs, and an empty one leaves it as configured', () => {
    withMaxJobs('6', () => expect(loadConfig(configDir({}, {}, { maxConcurrentJobs: 3 })).maxConcurrentJobs).toBe(6));
    withMaxJobs('', () => expect(loadConfig(configDir({}, {}, { maxConcurrentJobs: 3 })).maxConcurrentJobs).toBe(3));
  });

  it('refuses anything but a positive integer', () => {
    withMaxJobs('0', () => expect(() => loadConfig(configDir({}))).toThrow(/positive integer/));
    withMaxJobs('lots', () => expect(() => loadConfig(configDir({}))).toThrow(/positive integer/));
  });
});

describe('epic groom model', () => {
  const models = { fable: { id: 'claude-fable-5-1', params: { effort: 'high' } }, sonnet: { id: 'claude-sonnet-5-5' } };

  it('is unset by default: epics are groomed by the worker model like everything else', () => {
    expect(epicGroomModel(loadConfig(configDir({ model: models.sonnet, models })))).toBeUndefined();
  });

  it('names a model from worker.models for epics only', () => {
    const config = loadConfig(configDir({ model: models.sonnet, models }, { epicModel: 'fable' }));
    expect(config.worker.model).toEqual(models.sonnet);
    expect(epicGroomModel(config)).toEqual(models.fable);
  });

  it('refuses a name worker.models does not have', () => {
    expect(() => loadConfig(configDir({ model: models.sonnet, models }, { epicModel: 'opus' }))).toThrow(/groom.epicModel=opus names no model/);
  });

  it('names a model from worker.models for outside-PR reviews', () => {
    const config = loadConfig(configDir({ model: models.sonnet, models }, {}, { review: { enabled: true, model: 'fable' } }));
    expect(reviewModel(config)).toEqual(models.fable);
    expect(reviewModel(loadConfig(configDir({ model: models.sonnet, models })))).toBeUndefined();
    expect(() => loadConfig(configDir({ model: models.sonnet, models }, {}, { review: { enabled: true, model: 'opus' } }))).toThrow(/review.model=opus names no model/);
  });

  it('goals are off, one a tick, and under their own label unless a deployment says otherwise', () => {
    const config = loadConfig(configDir({ model: models.sonnet, models }));
    expect(config.goals).toEqual({ enabled: false, maxPerTick: 1 });
    expect(config.labels.goal).toBe('factory:goal');
    expect(goalModel(config)).toBeUndefined();
    const asked = loadConfig(configDir({ model: models.sonnet, models }, {}, { goals: { enabled: true, model: 'fable' } }));
    expect(asked.goals).toEqual({ enabled: true, maxPerTick: 1, model: 'fable' });
    expect(goalModel(asked)).toEqual(models.fable);
    expect(() => loadConfig(configDir({ model: models.sonnet, models }, {}, { goals: { enabled: true, model: 'opus' } }))).toThrow(/goals.model=opus names no model/);
    expect(() => loadConfig(configDir({}, {}, { goals: { enabled: true, maxPerTick: 0 } }))).toThrow(/goals.maxPerTick must be a positive integer/);
  });

  it('defaults the draft label', () => {
    expect(loadConfig(configDir({})).labels.draft).toBe('factory:draft');
  });
});

describe('local run budget', () => {
  it('gives a claude-code run an hour past the groom-sized budget unless set', () => {
    expect(loadConfig(configDir({})).worker.localMaxRunMinutes).toBe(loadConfig(configDir({})).worker.maxRunMinutes + 60);
    expect(loadConfig(configDir({ localMaxRunMinutes: 200 })).worker.localMaxRunMinutes).toBe(200);
  });
});

describe('local sessions', () => {
  it('runs one claude-code session at once unless set, and refuses what is not a count', () => {
    expect(loadConfig(configDir({})).worker.localMaxSessions).toBe(1);
    expect(loadConfig(configDir({ localMaxSessions: 2 })).worker.localMaxSessions).toBe(2);
    expect(() => loadConfig(configDir({ localMaxSessions: 0 }))).toThrow(/localMaxSessions/);
  });
});

describe('usage pause', () => {
  it('defaults to 90%, takes null for never, and refuses what is not a percentage', () => {
    expect(loadConfig(configDir({})).worker.pauseAtUsagePercent).toBe(90);
    expect(loadConfig(configDir({ pauseAtUsagePercent: null })).worker.pauseAtUsagePercent).toBeNull();
    expect(() => loadConfig(configDir({ pauseAtUsagePercent: 0 }))).toThrow(/pauseAtUsagePercent/);
    expect(() => loadConfig(configDir({ pauseAtUsagePercent: 150 }))).toThrow(/pauseAtUsagePercent/);
  });
});

describe('release line and refile settings', () => {
  it('all three are off unless a deployment asks', () => {
    const config = loadConfig(configDir({}));
    expect(config.review.ignoreBranches).toEqual([]);
    expect(config.groom.backport).toBeUndefined();
    expect(config.groom.refileRepos).toEqual([]);
  });

  it('are read as written', () => {
    const config = loadConfig(configDir({}, { backport: { label: 'backport', branch: 'release/*' }, refileRepos: ['o/private'] }, { review: { enabled: true, ignoreBranches: ['release/*'] } }));
    expect(config.review.ignoreBranches).toEqual(['release/*']);
    expect(config.groom.backport).toEqual({ label: 'backport', branch: 'release/*' });
    expect(config.groom.refileRepos).toEqual(['o/private']);
  });

  it('refuses a backport without both halves, and a refile repo that is not owner/repo', () => {
    expect(() => loadConfig(configDir({}, { backport: { label: 'backport' } }))).toThrow(/groom.backport/);
    expect(() => loadConfig(configDir({}, { backport: { label: '', branch: 'release/*' } }))).toThrow(/groom.backport/);
    expect(() => loadConfig(configDir({}, { refileRepos: ['private'] }))).toThrow(/groom.refileRepos/);
    expect(() => loadConfig(configDir({}, { refileRepos: ['https://github.com/o/private'] }))).toThrow(/groom.refileRepos/);
  });
});

describe('worker kinds', () => {
  const withWorkerEnv = (value: string | undefined, fn: () => void) => {
    const prev = process.env['FACTORY_WORKER'];
    if (value === undefined) delete process.env['FACTORY_WORKER']; else process.env['FACTORY_WORKER'] = value;
    try { fn(); } finally {
      if (prev === undefined) delete process.env['FACTORY_WORKER']; else process.env['FACTORY_WORKER'] = prev;
    }
  };

  it('accepts all six runtimes, and refuses anything else', () => {
    for (const kind of ['cursor', 'claude-code', 'muse-code', 'muse-queue', 'antigravity', 'eluvix'] as const) {
      expect(loadConfig(configDir({ kind })).worker.kind).toBe(kind);
    }
    expect(() => loadConfig(configDir({ kind: 'codex' }))).toThrow(/worker\.kind must be one of cursor, claude-code, muse-code, muse-queue, antigravity, eluvix/);
  });

  it('FACTORY_WORKER overrides the kind for one run, and an empty one leaves it as configured', () => {
    withWorkerEnv('muse-code', () => expect(loadConfig(configDir({})).worker.kind).toBe('muse-code'));
    withWorkerEnv('', () => expect(loadConfig(configDir({ kind: 'antigravity' })).worker.kind).toBe('antigravity'));
    withWorkerEnv('codex', () => expect(() => loadConfig(configDir({}))).toThrow(/worker\.kind must be one of/));
  });
});

describe('new worker settings', () => {
  const withBinEnv = (key: string, value: string | undefined, fn: () => void) => {
    const prev = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
    try { fn(); } finally {
      if (prev === undefined) delete process.env[key]; else process.env[key] = prev;
    }
  };

  it('museBin and agyBin default to the bare binary names, and the env override wins over the config file', () => {
    expect(loadConfig(configDir({})).worker.museBin).toBe('muse');
    expect(loadConfig(configDir({})).worker.agyBin).toBe('agy');
    expect(loadConfig(configDir({ museBin: '/opt/muse', agyBin: '/opt/agy' })).worker.museBin).toBe('/opt/muse');
    withBinEnv('FACTORY_MUSE_BIN', '/usr/local/bin/muse', () => {
      expect(loadConfig(configDir({ museBin: '/opt/muse' })).worker.museBin).toBe('/usr/local/bin/muse');
    });
    withBinEnv('FACTORY_AGY_BIN', '/usr/local/bin/agy', () => {
      expect(loadConfig(configDir({ agyBin: '/opt/agy' })).worker.agyBin).toBe('/usr/local/bin/agy');
    });
    withBinEnv('FACTORY_MUSE_BIN', '', () => {
      expect(loadConfig(configDir({ museBin: '/opt/muse' })).worker.museBin).toBe('/opt/muse');
    });
    expect(() => loadConfig(configDir({ museBin: '' }))).toThrow(/worker\.museBin/);
    expect(() => loadConfig(configDir({ agyBin: '' }))).toThrow(/worker\.agyBin/);
  });

  it('queuePollMinutes defaults to 5 and refuses what is not a positive number', () => {
    expect(loadConfig(configDir({})).worker.queuePollMinutes).toBe(5);
    expect(loadConfig(configDir({ queuePollMinutes: 30 })).worker.queuePollMinutes).toBe(30);
    expect(() => loadConfig(configDir({ queuePollMinutes: 0 }))).toThrow(/queuePollMinutes/);
    expect(() => loadConfig(configDir({ queuePollMinutes: -1 }))).toThrow(/queuePollMinutes/);
  });

  it('eluvixBaseUrl defaults to the local gateway', () => {
    expect(loadConfig(configDir({})).worker.eluvixBaseUrl).toBe('http://127.0.0.1:3588');
    expect(loadConfig(configDir({ eluvixBaseUrl: 'http://eluvix:3588' })).worker.eluvixBaseUrl).toBe('http://eluvix:3588');
    expect(() => loadConfig(configDir({ eluvixBaseUrl: '' }))).toThrow(/eluvixBaseUrl/);
  });
});

describe('ephemeral runners', () => {
  it('is off by default, and read as written', () => {
    expect(loadConfig(configDir({})).worker.ephemeral).toBe(false);
    expect(loadConfig(configDir({ ephemeral: true })).worker.ephemeral).toBe(true);
    expect(() => loadConfig(configDir({ ephemeral: 'yes' }))).toThrow(/worker\.ephemeral must be a boolean/);
  });

  it('isolates the untrusted-code phases with containers or with an ephemeral runner, and neither alone', () => {
    expect(isolatedRunner(loadConfig(configDir({}))) ).toBe(false);
    expect(isolatedRunner(loadConfig(configDir({ containers: true })))).toBe(true);
    expect(isolatedRunner(loadConfig(configDir({ ephemeral: true })))).toBe(true);
  });
});

describe('worker fallbacks', () => {
  it('muse-code falls back to antigravity by default; anything else has no fallback until one is configured', () => {
    expect(loadConfig(configDir({ kind: 'muse-code' })).worker.fallbacks).toEqual(['antigravity']);
    expect(workerChain(loadConfig(configDir({ kind: 'muse-code' })))).toEqual(['muse-code', 'antigravity']);
    expect(loadConfig(configDir({ kind: 'cursor' })).worker.fallbacks).toEqual([]);
    expect(workerChain(loadConfig(configDir({ kind: 'cursor' })))).toEqual(['cursor']);
    expect(loadConfig(configDir({ kind: 'antigravity' })).worker.fallbacks).toEqual([]);
  });

  it('an explicit list is read as written, in order', () => {
    const config = loadConfig(configDir({ kind: 'muse-code', fallbacks: ['claude-code', 'antigravity'] }));
    expect(config.worker.fallbacks).toEqual(['claude-code', 'antigravity']);
    expect(workerChain(config)).toEqual(['muse-code', 'claude-code', 'antigravity']);
  });

  it('the default follows the effective kind: a FACTORY_WORKER override does not inherit muse-code\'s fallback', () => {
    const prev = process.env['FACTORY_WORKER'];
    process.env['FACTORY_WORKER'] = 'antigravity';
    try {
      expect(loadConfig(configDir({ kind: 'muse-code' })).worker.fallbacks).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env['FACTORY_WORKER']; else process.env['FACTORY_WORKER'] = prev;
    }
  });

  it('refuses a fallback that is not a worker, is the primary, cannot run a phase, or is listed twice', () => {
    expect(() => loadConfig(configDir({ kind: 'muse-code', fallbacks: ['codex'] }))).toThrow(/worker\.kind must be one of/);
    expect(() => loadConfig(configDir({ kind: 'muse-code', fallbacks: ['muse-code'] }))).toThrow(/must not include the primary worker/);
    expect(() => loadConfig(configDir({ kind: 'muse-code', fallbacks: ['muse-queue'] }))).toThrow(/cannot include muse-queue/);
    expect(() => loadConfig(configDir({ kind: 'muse-code', fallbacks: ['eluvix'] }))).toThrow(/cannot include eluvix/);
    expect(() => loadConfig(configDir({ kind: 'muse-code', fallbacks: ['antigravity', 'antigravity'] }))).toThrow(/lists antigravity twice/);
    expect(() => loadConfig(configDir({ kind: 'muse-code', fallbacks: 'antigravity' }))).toThrow(/must be an array/);
  });
});
