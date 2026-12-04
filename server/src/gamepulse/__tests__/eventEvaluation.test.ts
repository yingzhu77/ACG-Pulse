import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const fixture = readFileSync('scripts/event-gold.example.jsonl', 'utf8').trim().split('\n').map(line => JSON.parse(line));
const testDir = process.env.ACG_PULSE_TEST_TEMP_ROOT!;

function evaluate(name: string, rows: unknown[]) {
  const gold = join(testDir, name + '.jsonl');
  const out = join(testDir, name + '.json');
  const decoy = join(testDir, name + '-must-not-use.db');
  writeFileSync(gold, rows.map(row => JSON.stringify(row)).join('\n'));
  const result = spawnSync(process.execPath, [
    '--import', 'tsx', 'scripts/eval-events.ts', '--gold', gold, '--out', out, '--split', 'holdout'
  ], { encoding: 'utf8', timeout: 45_000, env: { ...process.env, DATABASE_URL: 'file:' + decoy } });
  if (result.error) throw result.error;
  expect(existsSync(decoy)).toBe(false);
  return { ...result, out };
}

it('evaluates the production query, ties and progress without hiding failed or incorrectly routed cases', () => {
  const base = fixture.find(row => row.caseId === 'same-repost');
  const wrongTarget = {
    ...base, split: 'holdout', stratum: 'accounting', caseId: 'wrong-target',
    query: { ...base.query, game: '' },
    candidates: [
      { ...base.candidates[0], game: '', publishedAt: '2026-08-01T00:00:00Z', createdAt: '2026-08-01T00:00:00Z' },
      { ...base.candidates[0], game: '', eventId: 'B', sourceId: 'second', url: 'https://second.example/another' }
    ]
  };
  // A repeated key in one source cannot be loaded into the real schema.
  const invalid = {
    ...base, split: 'holdout', stratum: 'accounting', caseId: 'bad-identity',
    candidates: [{ ...base.candidates[0], identityKey: 'same' }],
    query: { ...base.query, sourceId: base.candidates[0].sourceId, isOfficial: true, identityKey: 'same' }
  };
  // A report can arrive late even though its source published it first. Replay
  // identical records either side of a failed insert with different manual choices.
  const delayed = {
    ...base, split: 'holdout', caseId: 'delayed', stratum: 'manual',
    query: { ...base.query, url: 'https://press.example/post/118', publishedAt: '2026-10-02T15:00:00Z' }
  };
  const split = { ...delayed, caseId: 'manual', query: { ...delayed.query, eventSplit: true },
    gold: { relation: 'UNRELATED', eventId: null } };
  const run = evaluate('coverage', [split, invalid, delayed, wrongTarget, ...fixture]);
  expect(run.status).toBe(1);
  const report = JSON.parse(readFileSync(run.out, 'utf8'));
  expect(report.summary.errors).toBe(1);
  expect(Object.keys(report.bySplit)).toEqual(['holdout']);
  expect(report.byStratum.accounting).toMatchObject({
    total: 2, evaluated: 1, errors: 1, coverage: 0.5, completeAccuracy: 0,
    positives: 2, candidateHits: 0, falseMerges: 1, missedMerges: 1, failedPositives: 1,
    mergePrecision: 0, mergeRecall: 0, confusion: { SAME_OCCURRENCE: { ERROR: 1 } }
  });
  const cases = new Map<string, { prediction: unknown }>(report.cases.map((row: { caseId: string }) => [row.caseId, row]));
  expect(cases.get('bad-identity')).toMatchObject({ prediction: null, error: 'P2002' });
  expect(cases.get('manual')?.prediction).toMatchObject({ recalled: ['A'], ranked: [], eventId: null });
  expect(cases.get('delayed')?.prediction).toMatchObject({ recalled: ['A'], ranked: ['A'], eventId: 'A' });
  expect(cases.get('wrong-target')?.prediction).toMatchObject({ recalled: ['B'], eventId: 'B' });
  expect(cases.get('two-candidates')?.prediction).toMatchObject({ relation: 'AMBIGUOUS', eventId: null, leaders: ['A', 'B'] });
  expect(cases.get('digest-as-root')?.prediction).toMatchObject({ relation: 'ROUNDUP', eventId: null });
  expect(cases.get('concrete-hotfix')?.prediction).toMatchObject({ relation: 'PROGRESS', eventId: 'A' });
  expect(cases.get('tracking-repost')?.prediction).toMatchObject({ relation: 'SAME_OCCURRENCE', eventId: 'A' });
  expect(cases.get('repeated-post')?.prediction).toMatchObject({ relation: 'UNRELATED', eventId: null });
  expect(JSON.stringify(report)).not.toContain(base.query.title);
}, 60_000);

it('rejects duplicate labels across splits instead of leaking holdout cases into development', () => {
  const run = evaluate('duplicate', [fixture[0], { ...fixture[0], split: 'holdout' }]);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('duplicate caseId');
});

it('rejects a renamed comparison with the same reports in a different order across splits', () => {
  const base = fixture.find(row => row.caseId === 'two-candidates');
  const renamed = { ...base, split: 'development', caseId: 'renamed', candidates: [...base.candidates].reverse() };
  const run = evaluate('renamed', [renamed, base]);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('duplicate comparison across splits');
  expect(existsSync(run.out)).toBe(false);
});

it('rejects candidates that were not yet ingested when the query arrived', () => {
  const base = fixture[0];
  const run = evaluate('future', [{ ...base, split: 'holdout',
    candidates: [{ ...base.candidates[0], createdAt: '2026-10-04T10:01:01+08:00' }] }]);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('candidate createdAt is later than query createdAt');
  expect(existsSync(run.out)).toBe(false);
});

it('rejects inconsistent source metadata before a later report can promote an outlet to official', () => {
  const base = fixture[0];
  const run = evaluate('metadata', [{ ...base, split: 'holdout', candidates: [{ ...base.candidates[0], isOfficial: false }],
    query: { ...base.query, sourceId: base.candidates[0].sourceId, isOfficial: true } }]);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('conflicting metadata for the same sourceId');
  expect(existsSync(run.out)).toBe(false);
});
