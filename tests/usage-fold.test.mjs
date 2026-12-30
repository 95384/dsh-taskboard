import test from 'node:test';
import assert from 'node:assert/strict';
import {
  USAGE_KEY, usageDefinition, emptyBucket, isUsageBucket, mergeBuckets, localDay, normalizeUsage,
} from '../usage-fold.mjs';

const d1 = new Date(2026, 11, 28, 23, 55).getTime();
const d2 = new Date(2026, 11, 29, 0, 5).getTime();
const day1 = '2026-12-28', day2 = '2026-12-29';

const counts = (inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens) => ({
  inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens,
  totalTokens: inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens,
});

const data = (usage, turn = 1, step = 1) => ({
  turn, step, ...(usage === undefined ? {} : { usage }),
  message: { content: [{ type: 'text', text: 'Never retained' }] }, stream: [],
});
const stream = (...chunks) => chunks.map(chunk => ({ type: 'chunk', time: d1, chunk }));
const report = usage => ({ type: 'usage', usage });
const finish = { type: 'finish' };
const evt = (seq, type, payload = {}, time = d1) => ({ seq, type, data: payload, time });
const initial = cut => usageDefinition.init({ id: 'Never retained' }, cut);
const fold = (events, cut = 0) => events.reduce(usageDefinition.apply, initial(cut));
const add = (a, b) => mergeBuckets(normalizeUsage(a), normalizeUsage(b));
const missing = { ...emptyBucket(), missingCalls: 1 };

test('host registration, independent bucket objects, no host persistence or content', () => {
  assert.equal(usageDefinition.key, USAGE_KEY);
  assert.equal(usageDefinition.stateSchema, undefined);
  assert.equal(usageDefinition.stateVersion, undefined);
  assert.deepEqual(initial(12), { cut: 12, totals: emptyBucket(), days: {}, last: null });
  const first = emptyBucket();
  first.reportedCalls = 99;
  assert.equal(emptyBucket().reportedCalls, 0);
  assert.equal(isUsageBucket(emptyBucket()), true);
  const state = fold([evt(0, 'assistant/message', data(counts(12, 3, 4, 8)))]);
  assert(!JSON.stringify(state).includes('Never retained'));
  assert(isUsageBucket(state.totals));
});

test('four mutually exclusive provider buckets; no duplicate reasoning/cache', () => {
  const result = normalizeUsage({ ...counts(10, 20, 5, 7), reasoningTokens: 3 });
  assert.deepEqual(result, {
    totalTokens: 42, inputTokens: 35, outputTokens: 7, uncachedInputTokens: 10,
    cacheReadTokens: 20, cacheWriteTokens: 5, unclassifiedCacheTokens: 0,
    reportedCalls: 1, missingCalls: 0, incompleteCalls: 0,
    cacheReadIncomplete: 0, cacheWriteIncomplete: 0,
  });
  assert(isUsageBucket(result));
});

test('exact total can infer one unknown cache bucket, or prove both zero', () => {
  assert.deepEqual(normalizeUsage({ inputTokens: 5, outputTokens: 3, cacheReadTokens: 4, totalTokens: 14 }), normalizeUsage(counts(5, 4, 2, 3)));
  assert.deepEqual(normalizeUsage({ inputTokens: 5, outputTokens: 3, cacheWriteTokens: 4, totalTokens: 14 }), normalizeUsage(counts(5, 2, 4, 3)));
  assert.deepEqual(normalizeUsage({ inputTokens: 5, outputTokens: 3, totalTokens: 8 }), normalizeUsage(counts(5, 0, 0, 3)));
  const result = normalizeUsage({ inputTokens: 5, outputTokens: 3, totalTokens: 14 });
  assert.equal(result.totalTokens, 14);
  assert.equal(result.inputTokens, 11);
  assert.equal(result.unclassifiedCacheTokens, 6);
  assert.equal(result.cacheReadTokens, 0);
  assert.equal(result.cacheWriteTokens, 0);
  assert.equal(result.incompleteCalls, 0);
  assert.equal(result.cacheReadIncomplete, 1);
  assert.equal(result.cacheWriteIncomplete, 1);
  assert(isUsageBucket(result));
});

test('unknown total is lower bound; missing optional buckets are not silently exact zero', () => {
  const partial = normalizeUsage({ inputTokens: 5, outputTokens: 3, cacheReadTokens: 4 });
  assert.equal(partial.totalTokens, 12);
  assert.equal(partial.inputTokens, 9);
  assert.equal(partial.incompleteCalls, 1);
  assert.equal(partial.cacheReadIncomplete, 0);
  assert.equal(partial.cacheWriteIncomplete, 1);
  const partialBoth = normalizeUsage({ inputTokens: 5, outputTokens: 3 });
  assert.equal(partialBoth.totalTokens, 8);
  assert.equal(partialBoth.incompleteCalls, 1);
  assert.equal(partialBoth.cacheReadIncomplete, 1);
  assert.equal(partialBoth.cacheWriteIncomplete, 1);
  const exact = normalizeUsage({ inputTokens: 5, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.deepEqual(exact, normalizeUsage(counts(5, 0, 0, 3)));
  assert(isUsageBucket(partial));
});

test('actual zero report is a reported call, absent or malformed sample is not', () => {
  const zero = normalizeUsage({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
  assert.deepEqual(zero, { ...emptyBucket(), reportedCalls: 1 });
  for (const bad of [
    null, undefined, {}, [], 'abc', { inputTokens: -1, outputTokens: 0 },
    { inputTokens: 1.5, outputTokens: 0 }, { inputTokens: NaN, outputTokens: 0 },
    { inputTokens: 3, outputTokens: 4, cacheReadTokens: '0' },
    { inputTokens: 3, outputTokens: 4, cacheWriteTokens: null },
    { inputTokens: 3, outputTokens: 4, reasoningTokens: 5 },
    { inputTokens: 3, outputTokens: 4, totalTokens: 6 },
    { ...counts(3, 5, 2, 1), totalTokens: 999 },
    { inputTokens: Number.MAX_SAFE_INTEGER + 1, outputTokens: 0 },
  ]) assert.equal(normalizeUsage(bad), null);
  assert.deepEqual(fold([evt(0, 'assistant/message', data())]).totals, missing);
  assert.deepEqual(fold([evt(0, 'assistant/message', data({ inputTokens: -1, outputTokens: 0 }))]).totals, missing);
  assert.deepEqual(fold([evt(0, 'assistant/message', data({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }))]).totals, zero);
});

test('strict persisted numeric summaries and overflow fail safely', () => {
  const valid = normalizeUsage(counts(2, 3, 4, 5));
  for (const malformed of [
    null, [], {}, { ...valid, stuff: 5 }, { ...valid, inputTokens: -1 },
    { ...valid, totalTokens: 100 }, { ...valid, outputTokens: 1 },
    { ...valid, cacheReadTokens: 999 },
    { ...valid, incompleteCalls: 2 }, { ...valid, reportedCalls: 0 },
    { ...valid, totalTokens: Number.MAX_SAFE_INTEGER + 1 },
  ]) assert(!isUsageBucket(malformed));
  assert.throws(() => normalizeUsage({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 }), RangeError);
  const enormous = normalizeUsage(counts(Number.MAX_SAFE_INTEGER, 0, 0, 0));
  assert(isUsageBucket(enormous));
  assert.throws(() => mergeBuckets(enormous, valid), RangeError);
  assert(mergeBuckets(valid, missing).missingCalls === 1);
});

test('durable message usage overrides final raw stream usage, and final raw wins intermediate', () => {
  const low = counts(5, 0, 0, 1), high = counts(20, 3, 4, 8), top = counts(20, 5, 7, 13);
  const packed = [
    ...stream(report(low)),
    { type: 'reasoning-chunks', time0: d1, dt: [1], texts: ['never retained'], index: 1 },
    ...stream(report(high), finish),
  ];
  const a = evt(0, 'assistant/message', { ...data(), stream: packed });
  const b = evt(0, 'assistant/message', { ...data(top), stream: packed });
  assert.deepEqual(fold([a]).totals, normalizeUsage(high));
  assert.deepEqual(fold([b]).totals, normalizeUsage(top));
  assert(!JSON.stringify(fold([a])).includes('never retained'));
});

test('same-step cumulative samples replace, equal duplicates have no state change', () => {
  const a = counts(1, 2, 3, 4), b = counts(2, 3, 4, 5);
  const first = evt(0, 'assistant/attempt', { turn: 1, step: 1, stream: stream(report(a)) });
  const second = evt(1, 'assistant/message', data(b));
  const third = evt(2, 'assistant/message', data(b));
  const one = usageDefinition.apply(initial(0), first);
  const two = usageDefinition.apply(one, second);
  assert.strictEqual(usageDefinition.apply(two, third), two);
  assert.deepEqual(one.totals, normalizeUsage(a));
  assert.deepEqual(two.totals, normalizeUsage(b));
  assert.deepEqual(two.days[day1], two.totals);
});

test('replacement across midnight subtracts earlier day, including lower-bound/missing sample', () => {
  const a = counts(1, 0, 0, 0), b = counts(7, 9, 8, 6);
  const historical = evt(0, 'assistant/message', data(a, 0, 0));
  const unavailable = evt(1, 'assistant/attempt', { turn: 1, step: 1, stream: [] });
  const final = evt(2, 'assistant/message', data(b), d2);
  const state = fold([historical, unavailable, final]);
  assert.equal(state.totals.missingCalls, 0);
  assert.deepEqual(state.totals, add(a, b));
  assert.deepEqual(state.days, { [day1]: normalizeUsage(a), [day2]: normalizeUsage(b) });
  assert.deepEqual(fold([
    evt(0, 'assistant/attempt', { turn: 1, step: 1, stream: stream(report(a)) }),
    evt(1, 'assistant/message', data(b), d2),
  ]).days, { [day2]: normalizeUsage(b) });
});

test('later settlement lacking new report retains prior valid evidence, rather than adding unknown', () => {
  const a = counts(7, 4, 3, 2);
  const events = [
    evt(0, 'assistant/attempt', { turn: 1, step: 1, stream: stream(report(a)) }),
    evt(1, 'assistant/message', data(), d2),
  ];
  const state = fold(events);
  assert.deepEqual(state.totals, normalizeUsage(a));
  assert.deepEqual(state.days, { [day2]: normalizeUsage(a) });
  const invalid = evt(2, 'assistant/message', data({ inputTokens: -9, outputTokens: 0 }), d2);
  assert.deepEqual(usageDefinition.apply(state, invalid).totals, missing);
});

test('retry-started and finished attempts close replacement slots even when usage absent', () => {
  const a = counts(5, 1, 0, 1), b = counts(7, 9, 8, 6);
  const attempt = (seq, chunks) => evt(seq, 'assistant/attempt', { turn: 1, step: 1, stream: stream(...chunks) });
  const final = evt(4, 'assistant/message', data(b));
  assert.deepEqual(fold([
    attempt(0, [report(a)]), evt(1, 'llm/retry', { turn: 1, step: 1 }),
    evt(2, 'llm/retry-started', { turn: 1, step: 1 }), final,
  ]).totals, add(a, b));
  assert.deepEqual(fold([attempt(0, [report(a), finish]), final]).totals, add(a, b));
  assert.deepEqual(fold([attempt(0, [finish]), final]).totals, mergeBuckets(missing, normalizeUsage(b)));
  assert.deepEqual(fold([attempt(0, [report(a)]), attempt(1, [finish]), final]).totals, add(a, b));
  const retryCancelled = fold([
    attempt(0, [report(a)]), evt(1, 'llm/retry', { turn: 1, step: 1 }),
    evt(2, 'step/end', { turn: 1, step: 1 }),
  ]);
  assert.deepEqual(retryCancelled.totals, normalizeUsage(a));
  assert.equal(retryCancelled.last, null);
});

test('a model-free step, empty turn, retry schedule, context estimation or tool result does not fabricate spend', () => {
  const start = initial(0);
  const raw = [
    evt(0, 'turn/start', { turn: 1 }), evt(1, 'step/start', { turn: 1, step: 1 }),
    evt(2, 'request/context', { contextWindow: 999999, tokens: 999999 }),
    evt(3, 'tool/result', { tokens: 99999 }), evt(4, 'llm/retry', { turn: 1, step: 1 }),
    evt(5, 'step/end', { turn: 1, step: 1 }), evt(6, 'turn/end', { turn: 1 }),
  ];
  assert.strictEqual(raw.reduce(usageDefinition.apply, start), start);
});

test('fork ignores inherited prefix even when parent usage was in flight; own new attempts add', () => {
  const a = counts(5, 1, 0, 1), b = counts(7, 9, 8, 6);
  const parent = [
    evt(0, 'turn/start', { turn: 1 }), evt(1, 'step/start', { turn: 1, step: 1 }),
    evt(2, 'assistant/message', data(a)),
  ];
  const inheritedCut = parent.length;
  const child = [
    ...parent, evt(3, 'session/end-seed', { inherited: true }),
    evt(4, 'step/end', { turn: 1, step: 1 }), evt(5, 'turn/end', { turn: 1, reason: { kind: 'forked' } }),
    evt(6, 'turn/start', { turn: 2 }, d2), evt(7, 'step/start', { turn: 2, step: 1 }, d2),
    evt(8, 'assistant/message', data(b, 2), d2),
  ];
  const p = fold(parent), c = fold(child, inheritedCut);
  assert.deepEqual(c.totals, normalizeUsage(b));
  assert.deepEqual(c.days, { [day2]: c.totals });
  assert.deepEqual(mergeBuckets(p.totals, c.totals), add(a, b));
  assert.deepEqual(fold(child.slice(0, 6), inheritedCut).totals, emptyBucket());
  assert.deepEqual(fold(child, child.length).totals, emptyBucket());
});

test('several steps and ordinary subagent log use separate per-session totals', () => {
  const a = counts(5, 1, 0, 1), b = counts(7, 9, 8, 6);
  const main = fold([
    evt(0, 'assistant/message', data(a)), evt(1, 'step/end', { turn: 1, step: 1 }),
    evt(2, 'step/start', { turn: 1, step: 2 }), evt(3, 'assistant/message', data(b, 1, 2)),
  ]);
  const sub = fold([evt(0, 'assistant/message', data(a))]);
  assert.deepEqual(main.totals, add(a, b));
  assert.deepEqual(mergeBuckets(main.totals, sub.totals), mergeBuckets(add(a, b), normalizeUsage(a)));
});

test('compaction/summary is a separate recorded call and does not close or replace current slot', () => {
  const a = counts(5, 1, 0, 1), b = counts(7, 9, 8, 6), c = counts(8, 1, 2, 6);
  const result = fold([
    evt(0, 'assistant/attempt', { turn: 1, step: 1, stream: stream(report(a)) }),
    evt(1, 'compaction/start'), evt(2, 'compaction/summary', { usage: c, llmStreamCall: true }),
    evt(3, 'compaction/prune', { shadowedTokenCount: 100000 }), evt(4, 'compaction/end'),
    evt(5, 'assistant/message', data(b)),
    evt(6, 'compaction/summary', { llmStreamCall: true }, d2),
  ]);
  assert.deepEqual(result.totals, mergeBuckets(add(b, c), missing));
  assert.deepEqual(result.days, { [day1]: add(b, c), [day2]: missing });
});

test('date is host-local, invalid date never becomes a fake current date', () => {
  assert.equal(localDay(d1), day1);
  assert.equal(localDay(d2), day2);
  for (const bad of [undefined, null, NaN, Infinity, '2026-12-29', 1.3, Number.MAX_SAFE_INTEGER]) {
    assert.equal(localDay(bad), null);
  }
  const a = counts(2, 3, 4, 5);
  const result = fold([evt(0, 'assistant/message', data(a), NaN)]);
  assert.deepEqual(result.totals, normalizeUsage(a));
  assert.deepEqual(result.days, {});
  assert.equal(result.last.day, null);
});
