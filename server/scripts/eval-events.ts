// Offline replay: candidate retrieval uses the application query on an isolated migrated SQLite database.
import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { parseArgs } from 'node:util';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import setupIsolatedDatabase from '../vitest.global-setup.js';
import { feedIdentity } from '../src/gamepulse/itemIdentity.js';

const relations = ['SAME_OCCURRENCE', 'PROGRESS', 'UNRELATED', 'ROUNDUP', 'AMBIGUOUS'] as const;
const text = z.string().trim().min(1);
const date = z.iso.datetime({ offset: true }).transform(value => new Date(value));
const article = z.object({
  // General-interest sources also have valid historical records with no assigned work.
  game: z.string(), title: text, sourceId: text, url: text, createdAt: date,
  publishedAt: date.nullish(), content: z.string().default(''), externalId: text.nullish(), identityKey: text.nullish(),
  sourceName: text.optional(), sourceType: text.default('rss'), itemKind: text.default('official_post'),
  isOfficial: z.boolean().default(false), category: text.nullish(), summary: z.string().nullish(),
  dedupKeywords: z.array(text).default([]), eventSplit: z.boolean().default(false),
});
const candidate = article.extend({ eventId: text, eventProgress: z.boolean().optional() });
const example = z.object({
  caseId: text, split: z.enum(['development', 'holdout']), sampleType: z.enum(['historical', 'synthetic']),
  stratum: text.optional(), query: article, candidates: z.array(candidate).min(1),
  gold: z.object({ relation: z.enum(relations), eventId: text.nullable() })
});
type Example = z.infer<typeof example> & { sources: Prisma.SourceCreateManyInput[] };
type Prediction = {
  relation: Example['gold']['relation'];
  eventId: string | null;
  recalled: string[];
  ranked: string[];
  leaders: string[];
};
type Outcome = Pick<Example, 'caseId' | 'split' | 'sampleType' | 'stratum' | 'gold'> & {
  prediction: Prediction | null;
  error?: string;
};

function articleKey(input: z.infer<typeof article>) {
  const { article, guid } = feedIdentity(input);
  return JSON.stringify([input.game, input.sourceId, article ?? guid ?? [input.url, input.title, input.createdAt]]);
}

function parseCases(input: string) {
  const seen = new Set<string>();
  const splitByCase = new Map<string, string>();
  const cases: Example[] = [];
  for (const [index, line] of input.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const prefix = 'Line ' + (index + 1) + ': ';
    let raw: unknown;
    try { raw = JSON.parse(line.trim()); } catch { throw new Error(prefix + 'invalid JSON'); }
    const row = example.safeParse(raw);
    if (!row.success) throw new Error(prefix + 'invalid field ' + row.error.issues[0].path.join('.'));
    const { caseId, candidates, gold, query, split } = row.data;
    if (seen.has(caseId)) throw new Error(prefix + 'duplicate caseId');
    seen.add(caseId);
    // A shared historical candidate is legitimate. Relabelling or reordering the
    // same complete comparison must not move it into a second split.
    const key = JSON.stringify([articleKey(query), candidates.map(articleKey).sort()]);
    const priorSplit = splitByCase.get(key);
    if (priorSplit && priorSplit !== split) throw new Error(prefix + 'duplicate comparison across splits');
    splitByCase.set(key, split);
    const sources = new Map<string, Prisma.SourceCreateManyInput>();
    for (const a of [...candidates, query]) {
      const previous = sources.get(a.sourceId);
      const name = a.sourceName ?? a.sourceId;
      if (previous && (previous.name !== name || previous.type !== a.sourceType
        || previous.game !== a.game || previous.isOfficial !== a.isOfficial)) {
        throw new Error(prefix + 'conflicting metadata for the same sourceId');
      }
      sources.set(a.sourceId, { id: a.sourceId, name, type: a.sourceType, game: a.game, isOfficial: a.isOfficial });
    }
    const events = new Map<string, string>();
    for (const c of candidates) {
      if (c.createdAt > query.createdAt) throw new Error(prefix + 'candidate createdAt is later than query createdAt');
      if (events.has(c.eventId) && events.get(c.eventId) !== c.game) throw new Error(prefix + 'one event spans multiple works');
      events.set(c.eventId, c.game);
    }
    const positive = gold.relation === 'SAME_OCCURRENCE' || gold.relation === 'PROGRESS';
    if (positive ? !gold.eventId || !events.has(gold.eventId) : gold.eventId !== null)
      throw new Error(prefix + 'gold.eventId must identify a supplied event for positive cases and be null otherwise');
    if (gold.relation === 'AMBIGUOUS' && events.size < 2) throw new Error(prefix + 'ambiguity requires at least two events');
    cases.push({ ...row.data, sources: [...sources.values()] });
  }
  return cases;
}

async function replay(tx: Prisma.TransactionClient, row: Example, events: typeof import('../src/gamepulse/services/events.js')): Promise<Prediction> {
  // Each case defines the full comparison pool for one new arrival.
  await tx.source.deleteMany();
  await tx.event.deleteMany();
  const articles = [...row.candidates, row.query];
  await tx.source.createMany({ data: row.sources });
  const roots = new Map<string, { id: string; game: string; createdAt: Date }>();
  for (const a of row.candidates) {
    const root = roots.get(a.eventId);
    if (!root || a.createdAt < root.createdAt) roots.set(a.eventId, { id: a.eventId, game: a.game, createdAt: a.createdAt });
  }
  await tx.event.createMany({ data: [...roots.values()] });
  const analyses: Prisma.AnalysisCreateManyInput[] = [];
  const items = articles.map((a, i) => {
    const prior = row.candidates[i];
    const id = prior ? String(i).padStart(8, '0') : 'query';
    if (a.category || a.summary || a.dedupKeywords.length) {
      analyses.push({ feedItemId: id, status: 'completed', category: a.category, summary: a.summary,
        dedupKeywords: JSON.stringify(a.dedupKeywords) });
    }
    return {
      id, sourceId: a.sourceId, game: a.game, title: a.title, url: a.url, content: a.content, contentHash: id,
      publishedAt: a.publishedAt, createdAt: a.createdAt, fetchedAt: a.createdAt, externalId: a.externalId,
      identityKey: a.identityKey, sourceType: a.sourceType, itemKind: a.itemKind, eventId: prior?.eventId,
      eventSplit: a.eventSplit,
      eventProgress: prior?.eventProgress ?? (prior && roots.get(prior.eventId)?.createdAt.getTime() === a.createdAt.getTime())
    };
  });
  await tx.feedItem.createMany({ data: items });
  if (analyses.length) await tx.analysis.createMany({ data: analyses });
  const saved = await tx.feedItem.findUniqueOrThrow({ where: { id: 'query' }, include: events.eventItemInclude });
  const byId = await events.loadEventCandidates(tx, [saved]);
  const query = events.toEventEvidenceItem(saved);
  const { matchedId, eventProgress, matches, leaders } = events.decideEvent(query, saved.eventSplit, byId);
  let relation: Prediction['relation'] = 'UNRELATED';
  if (matchedId) relation = eventProgress ? 'PROGRESS' : 'SAME_OCCURRENCE';
  else if (leaders.length > 1) relation = 'AMBIGUOUS';
  else if (events.isEventRoundup(query) || (byId.size > 0 && [...byId.values()].every(group =>
    group.some(member => member.isAnchor && events.isEventRoundup(member.item))))) relation = 'ROUNDUP';
  return { relation, eventId: matchedId, recalled: [...byId.keys()], ranked: [...matches.keys()], leaders: leaders.map(([id]) => id) };
}

function ratio(n: number, d: number) { return d ? n / d : null; }
function metrics(rows: Outcome[]) {
  const evaluated = rows.filter(entry => entry.prediction);
  const positives = rows.filter(entry => entry.gold.eventId !== null);
  const hits = positives.filter(entry => entry.prediction?.recalled.includes(entry.gold.eventId!)).length;
  const ranked = positives.filter(entry => entry.prediction?.ranked.includes(entry.gold.eventId!)).length;
  const correctMerges = positives.filter(entry => entry.prediction?.eventId === entry.gold.eventId).length;
  // Choosing B when A was expected costs both one false attachment and one missed attachment.
  const falseMerges = evaluated.filter(entry => entry.prediction!.eventId && entry.prediction!.eventId !== entry.gold.eventId).length;
  const missedMerges = positives.filter(entry => entry.prediction && entry.prediction.eventId !== entry.gold.eventId).length;
  const failedPositives = positives.filter(entry => !entry.prediction).length;
  const correct = evaluated.filter(entry => entry.prediction!.relation === entry.gold.relation
    && entry.prediction!.eventId === entry.gold.eventId).length;
  const confusion = Object.fromEntries(relations.map(gold => {
    const samples = rows.filter(entry => entry.gold.relation === gold);
    return [gold, Object.fromEntries([...relations, 'ERROR'].map(prediction =>
      [prediction, samples.filter(entry => (entry.prediction?.relation ?? 'ERROR') === prediction).length]))];
  }));
  return {
    total: rows.length, evaluated: evaluated.length, errors: rows.length - evaluated.length,
    coverage: ratio(evaluated.length, rows.length), correct, completeAccuracy: ratio(correct, rows.length),
    positives: positives.length, candidateHits: hits, candidateRecall: ratio(hits, positives.length),
    rankedHits: ranked, rankedRecall: ratio(ranked, positives.length),
    correctMerges, falseMerges, missedMerges, failedPositives,
    mergePrecision: ratio(correctMerges, correctMerges + falseMerges), mergeRecall: ratio(correctMerges, positives.length),
    confusion
  };
}

async function evaluate(cases: Example[]) {
  const root = join(tmpdir(), 'acg-pulse-event-eval-' + randomUUID());
  const dbPath = join(root, 'test.db');
  // Set the isolated URL before importing the application Prisma singleton.
  process.env.ACG_PULSE_TEST_TEMP_ROOT = root;
  process.env.ACG_PULSE_TEST_DATABASE_URL = process.env.DATABASE_URL = 'file:' + dbPath.split(sep).join('/');
  process.env.DOTENV_CONFIG_PATH = join(root, 'empty.env');
  process.env.ACG_PULSE_OFFLINE = '1';
  const cleanup = setupIsolatedDatabase();
  try {
    const { prisma } = await import('../src/db.js');
    try {
      const files = await prisma.$queryRawUnsafe<Array<{ file: string }>>('PRAGMA database_list');
      if (files.length !== 1 || await realpath(files[0].file) !== await realpath(dbPath))
        throw new Error('Evaluation database isolation failed');
      const events = await import('../src/gamepulse/services/events.js');
      const outcomes: Outcome[] = [];
      for (const row of cases) {
        const { caseId, sampleType, split, stratum, gold } = row;
        const entry = { caseId, sampleType, split, stratum, gold };
        try {
          const prediction = await prisma.$transaction(tx => replay(tx, row, events), { timeout: 15_000 });
          outcomes.push({ ...entry, prediction });
        } catch (error) {
          const code = error instanceof Error && 'code' in error && /^P\d{4}$/.test(String(error.code)) ? String(error.code) : 'REPLAY_ERROR';
          outcomes.push({ ...entry, prediction: null, error: code });
        }
      }
      return outcomes;
    } finally { await prisma.$disconnect(); }
  } finally { cleanup(); }
}

async function main() {
  const { values } = parseArgs({ options: {
    gold: { type: 'string' }, split: { type: 'string', default: 'all' }, out: { type: 'string' }, help: { type: 'boolean' }
  } });
  if (values.help || !values.gold) {
    console.log('npm run eval:events -- --gold path.jsonl [--split development|holdout|all] [--out new-report.json]');
    if (!values.help) process.exitCode = 1;
    return;
  }
  const input = await readFile(values.gold, 'utf8');
  const cases = parseCases(input).filter(row => values.split === 'all' || row.split === values.split);
  if (!cases.length) throw new Error('No cases for requested split');
  const outcomes = await evaluate(cases);
  const groupBy = (field: 'split' | 'sampleType' | 'stratum') => Object.fromEntries(
    [...new Set(outcomes.map(row => row[field] ?? 'unspecified'))].map(key =>
      [key, metrics(outcomes.filter(row => (row[field] ?? 'unspecified') === key))]));
  const report = {
    inputSha256: createHash('sha256').update(input).digest('hex'), split: values.split,
    summary: metrics(outcomes), bySplit: groupBy('split'), bySampleType: groupBy('sampleType'),
    byStratum: groupBy('stratum'), cases: outcomes
  };
  const output = JSON.stringify(report, null, 2) + '\n';
  if (values.out) await writeFile(values.out, output, { flag: 'wx', mode: 0o600 });
  console.log(values.out ? JSON.stringify(report.summary) : output);
  if (report.summary.errors) process.exitCode = 1;
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Event evaluation failed');
  process.exitCode = 1;
});
