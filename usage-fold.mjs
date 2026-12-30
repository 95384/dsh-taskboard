/**
 * Numeric accounting over DSH's durable session log. This unit deliberately
 * has no persisted host checkpoint, model dependency, or conversation body.
 * Native usage fields describe disjoint uncached input, cache read, cache
 * write, and output. Use an authoritative total when available.
 */
export const USAGE_KEY = 'dsh-taskboard/usage-v1';

const fields = Object.freeze([
  'totalTokens', 'inputTokens', 'outputTokens', 'uncachedInputTokens',
  'cacheReadTokens', 'cacheWriteTokens', 'unclassifiedCacheTokens',
  'reportedCalls', 'missingCalls', 'incompleteCalls',
  'cacheReadIncomplete', 'cacheWriteIncomplete',
]);

const isCount = value => Number.isSafeInteger(value) && value >= 0;
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function sum(...values) {
  let result = 0;
  for (const n of values) {
    if (!isCount(n) || !isCount(result + n)) throw new RangeError('Invalid or overflowing token count');
    result += n;
  }
  return result;
}

export const emptyBucket = () => Object.fromEntries(fields.map(key => [key, 0]));

export function isUsageBucket(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== fields.length ||
      !fields.every(key => own(value, key) && isCount(value[key]))) return false;
  const b = value;
  try {
    return sum(b.inputTokens, b.outputTokens) === b.totalTokens &&
      sum(b.uncachedInputTokens, b.cacheReadTokens, b.cacheWriteTokens, b.unclassifiedCacheTokens) === b.inputTokens &&
      b.incompleteCalls <= b.reportedCalls &&
      b.cacheReadIncomplete <= b.reportedCalls &&
      b.cacheWriteIncomplete <= b.reportedCalls &&
      (b.unclassifiedCacheTokens === 0 || (b.cacheReadIncomplete > 0 && b.cacheWriteIncomplete > 0)) &&
      (b.reportedCalls > 0 || b.totalTokens === 0);
  } catch {
    return false;
  }
}

export function mergeBuckets(a, b) {
  return Object.fromEntries(fields.map(key => [key, sum(a[key], b[key])]));
}

function subtractBucket(a, b) {
  return Object.fromEntries(fields.map(key => {
    const n = a[key] - b[key];
    if (!isCount(a[key]) || !isCount(b[key]) || !isCount(n)) throw new RangeError('Inconsistent token accounting');
    return [key, n];
  }));
}

function sameBucket(a, b) {
  return a && b && fields.every(key => a[key] === b[key]);
}

function missingBucket() {
  return { ...emptyBucket(), missingCalls: 1 };
}

/**
 * One model report, or null if missing/invalid. Counts in a partial bucket
 * describe the known minimum, never an estimated total. inputTokens on the
 * returned bucket means ALL input (including known cache), unlike the native
 * LLM field of the same spelling, which excludes cache. Reasoning is output's
 * subset: validate its bound but NEVER add it again.
 */
export function normalizeUsage(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return null;
  const uncached = report.inputTokens, output = report.outputTokens;
  let read = report.cacheReadTokens, write = report.cacheWriteTokens;
  const total = report.totalTokens, reasoning = report.reasoningTokens;
  if (!isCount(uncached) || !isCount(output) ||
      (read !== undefined && !isCount(read)) ||
      (write !== undefined && !isCount(write)) ||
      (total !== undefined && !isCount(total)) ||
      (reasoning !== undefined && (!isCount(reasoning) || reasoning > output))) return null;

  const minimumInput = sum(uncached, read ?? 0, write ?? 0);
  const minimumTotal = sum(minimumInput, output);
  let input = minimumInput;
  let unclassified = 0, incomplete = 0;

  if (total !== undefined) {
    if (total < minimumTotal) return null;
    const residual = total - minimumTotal;
    // The fields are disjoint. A provider's exact total can fill a single
    // unknown cache bucket, but cannot prove which bucket a positive residual
    // belongs to when BOTH were absent. Zero residual proves both zero.
    if (read === undefined && write === undefined) {
      if (residual === 0) { read = 0; write = 0; }
      else unclassified = residual;
    } else if (read === undefined) read = residual;
    else if (write === undefined) write = residual;
    else if (residual !== 0) return null;
    input = total - output;
  } else if (read === undefined || write === undefined) {
    incomplete = 1;
  }

  return {
    totalTokens: total ?? minimumTotal,
    inputTokens: input,
    outputTokens: output,
    uncachedInputTokens: uncached,
    cacheReadTokens: read ?? 0,
    cacheWriteTokens: write ?? 0,
    unclassifiedCacheTokens: unclassified,
    reportedCalls: 1,
    missingCalls: 0,
    incompleteCalls: incomplete,
    cacheReadIncomplete: Number(read === undefined),
    cacheWriteIncomplete: Number(write === undefined),
  };
}

/** Calendar day in the DSH host's local timezone (not implicit UTC). */
export function localDay(time) {
  if (!Number.isSafeInteger(time)) return null;
  const date = new Date(time);
  const year = date.getFullYear(), month = date.getMonth() + 1, day = date.getDate();
  if (!Number.isInteger(year) || year < 0 || year > 9999) return null;
  return String(year).padStart(4, '0') + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0');
}

function lastStreamChunk(records, type) {
  // Native compact streams keep usage and finish as individual raw chunk
  // records, never packed into text/reasoning/tool delta runs. No unpacking,
  // string parsing or retention of any conversation content is necessary.
  if (!Array.isArray(records)) return undefined;
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (record?.type === 'chunk' && record.chunk?.type === type) return record.chunk;
  }
  return undefined;
}

function sameStep(last, data) {
  return last !== null && last.turn === data?.turn && last.step === data?.step;
}

function addSettlement(state, bucket, day, previous, last) {
  if (previous && previous.day === day && sameBucket(previous.bucket, bucket)) {
    // An additional identical sample is a replacement, not another billed
    // request. A closing marker still has to release the replacement slot.
    return last === null ? { ...state, last } : state;
  }
  const totals = mergeBuckets(previous ? subtractBucket(state.totals, previous.bucket) : state.totals, bucket);
  let days = state.days;
  if (previous?.day !== null && previous?.day !== undefined) {
    const priorDay = previous.day;
    const remainder = subtractBucket(days[priorDay] ?? emptyBucket(), previous.bucket);
    days = { ...days };
    if (fields.every(key => remainder[key] === 0)) delete days[priorDay];
    else days[priorDay] = remainder;
  }
  if (day !== null) days = { ...days, [day]: mergeBuckets(days[day] ?? emptyBucket(), bucket) };
  return { ...state, totals, days, last };
}

export const usageDefinition = Object.freeze({
  key: USAGE_KEY,
  init(_header, inheritedEventCount = 0) {
    if (!isCount(inheritedEventCount)) throw new RangeError('Invalid inherited event count');
    return { cut: inheritedEventCount, totals: emptyBucket(), days: {}, last: null };
  },
  apply(state, event) {
    if (!isCount(event?.seq)) throw new RangeError('Invalid durable event sequence');
    // A fork contains exact copies of the parent's costs, which must not be
    // billed a second time. Its synthetic step/turn closers do not add usage.
    if (event.seq < state.cut) return state;
    const data = event.data;
    switch (event.type) {
      case 'step/start':
      case 'turn/start':
        // A new step/turn cannot replace an earlier attempt's usage. A
        // step opened before native stream start is not itself a billed call.
        return state.last === null ? state : { ...state, last: null };
      case 'llm/retry-started':
      case 'step/end':
        return sameStep(state.last, data) ? { ...state, last: null } : state;
      case 'turn/end':
        return state.last !== null && state.last.turn === data?.turn ? { ...state, last: null } : state;
      case 'compaction/summary': {
        // Summarization represents its own recorded model call; its usage is
        // independent of the active assistant step. A summary with no usage
        // leaves accounting uncertain; compaction/prune is model-free.
        const bucket = normalizeUsage(data?.usage) ?? missingBucket();
        return addSettlement(state, bucket, localDay(event.time), null, state.last);
      }
      case 'assistant/message':
      case 'assistant/attempt': {
        if (!isCount(data?.turn) || !isCount(data?.step)) throw new RangeError('Invalid assistant settlement coordinates');
        const turn = data.turn, step = data.step;
        const previous = sameStep(state.last, data) ? state.last : null;
        // The durable assembled message's explicit usage takes precedence.
        // A later settlement with no additional sample preserves the
        // previous evidence. An explicitly invalid report is not silently
        // converted to a known zero or to an older supposedly exact value.
        const sample = event.type === 'assistant/message' && data.usage !== undefined
          ? data.usage
          : lastStreamChunk(data.stream, 'usage')?.usage;
        const bucket = sample === undefined && previous
          ? previous.bucket
          : normalizeUsage(sample) ?? missingBucket();
        const day = localDay(event.time);
        const finished = event.type === 'assistant/attempt' && lastStreamChunk(data.stream, 'finish') !== undefined;
        const last = finished ? null : { turn, step, day, bucket };
        return addSettlement(state, bucket, day, previous, last);
      }
      // No session title estimate, context window, tool output, visible
      // words, or speculative active stream is treated as billed tokens.
      default: return state;
    }
  },
});
