// RC1/RC2 official tool-produced context messages may enter next-step as
// UserMessage objects. Their producer, not their text content, determines
// whether they are auxiliary to the current task. Unknown sources remain
// ordinary mixed input, as do all new human prompts.
const programTools = new Set(['run_code', 'cua_run_code']);
const idOk = x => typeof x === 'string' && x.length > 0 && x.length <= 256 &&
  x.trim() === x && x.isWellFormed() && !/[\x00-\x1f\x7f]/.test(x);
const indexOk = x => Number.isSafeInteger(x) && x >= 0;
const exactKeys = (x, keys) => x && typeof x === 'object' && !Array.isArray(x) &&
  Object.keys(x).length === keys.length && keys.every(k => Object.hasOwn(x, k));
function goalAction(args) {
  try {
    const action = (typeof args === 'string' ? JSON.parse(args) : args)?.action;
    return action === 'complete' || action === 'blocked' ? action : null;
  } catch { return null; }
}
function sourceOf(message) {
  if (message?.role !== 'user' || !idOk(message.id)) return null;
  const s = message.source;
  if (exactKeys(s, ['kind']) && s.kind === 'ptc-mode') return { kind: s.kind };
  if (!exactKeys(s, ['kind', 'form', 'summary']) || s.form !== 'notice' ||
      typeof s.summary !== 'string') return null;
  if (s.kind === 'repeat-tool-reminder') {
    const m = /^([^\x00-\x1f\x7f]+) × ([1-9]\d*)$/u.exec(s.summary);
    if (!m || !idOk(m[1]) || !Number.isSafeInteger(Number(m[2])) || Number(m[2]) < 2) return null;
  } else if (s.kind === 'tool-goal') {
    // Only inspect the fixed producer metadata, not the goal content.
    // DSH's boundContextSummary limits this field to 120 UTF-16 code units.
    if (s.summary.length > 120 || !/^(complete|blocked): /u.test(s.summary)) return null;
  } else if (s.kind === 'cua-held-inputs') {
    if (s.summary !== 'CUA inputs remain held') return null;
  } else return null;
  return { kind: s.kind, form: s.form, summary: s.summary };
}
const sameSource = (a, b) => !!b && a.kind === b.kind && a.form === b.form && a.summary === b.summary;
const callKey = (step, id) => JSON.stringify([step,id]);
const subKey = (step, root, id) => JSON.stringify([step,root,id]);

export class TurnToolContexts {
  constructor(turn) {
    this.turn = turn;
    this.calls = new Map();
    this.nested = new Map();
    this.ambiguousCalls = new Set();
    this.messages = new Map();
    this.invalid = false;
  }
  // Called in journal order, only while this exact turn is open. Never
  // store tool arguments, results, message content, or model output.
  observe(event) {
    const d = event?.data ?? {};
    if (event?.type === 'tool/call' && d.turn === this.turn && indexOk(d.step)) {
      if (!idOk(d.callId) || !idOk(d.name)) return;
      const key=callKey(d.step,d.callId);
      if (this.calls.has(key)) {
        this.ambiguousCalls.add(key);
        return;
      }
      if (this.ambiguousCalls.has(key)) return;
      this.calls.set(key, {
        id:d.callId, name: d.name, step: d.step, seq: indexOk(event.seq) ? event.seq : null,
        action: d.name === 'update_goal' ? goalAction(d.arguments) : null,
        done: false, success: false,
      });
    } else if (event?.type === 'tool/result' && d.turn === this.turn && indexOk(d.step)) {
      const m = d.message;
      const key=callKey(d.step,m?.toolCallId);
      const call = this.calls.get(key);
      if (!call || call.step !== d.step || m.role !== 'tool' ||
          m.source?.kind !== 'tool' || m.source.callId !== m.toolCallId ||
          typeof m.isError !== 'boolean') return;
      if (call.done || (call.seq !== null &&
          (!Array.isArray(event.sourceEventSeqs) || event.sourceEventSeqs.length !== 1 ||
           event.sourceEventSeqs[0] !== call.seq))) {
        this.ambiguousCalls.add(key);
        return;
      }
      call.done = true;
      call.success = !m.isError && !d.error;
    } else if (event?.type === 'tool/ptc-dispatch-start' || event?.type === 'tool/ptc-dispatch') {
      if (!idOk(d.rootCallId) || !idOk(d.parentCallId) || !idOk(d.subCallId) || !idOk(d.name)) return;
      // PTC sub-dispatches carry a root call ID but no step. Exactly one
      // uncompleted matching direct program must establish the step.
      const roots=[...this.calls].filter(([key,c])=>c.id===d.rootCallId &&
        !c.done && programTools.has(c.name) && !this.ambiguousCalls.has(key));
      if (roots.length!==1) return;
      const [rootKey,root]=roots[0];
      const parentKey=d.parentCallId===d.rootCallId?rootKey:subKey(root.step,d.rootCallId,d.parentCallId);
      const key=subKey(root.step,d.rootCallId,d.subCallId);
      const parent = d.parentCallId === d.rootCallId ? root : this.nested.get(parentKey);
      // The official bridge logs both start and settle INSIDE its root
      // program. A nested parent must be a program in that same root chain.
      if (!parent || parent.done || this.ambiguousCalls.has(parentKey) ||
          !programTools.has(parent.name) ||
          (d.parentCallId !== d.rootCallId && parent.rootKey !== rootKey)) return;
      if (event.type === 'tool/ptc-dispatch-start') {
        if (this.calls.has(callKey(root.step,d.subCallId)) || this.nested.has(key)) {
          this.ambiguousCalls.add(key);
          return;
        }
        if (this.ambiguousCalls.has(key)) return;
        this.nested.set(key, {
          name: d.name, rootKey, parentKey,
          action: d.name === 'update_goal' ? goalAction(d.arguments) : null,
          done: false, success: false,
        });
      } else {
        const sub = this.nested.get(key);
        if (!sub || sub.rootKey !== rootKey || sub.parentKey !== parentKey ||
            sub.name !== d.name || typeof d.isError !== 'boolean' ||
            (sub.name === 'update_goal' && sub.action !== goalAction(d.arguments))) return;
        if (sub.done) {
          this.ambiguousCalls.add(key);
          return;
        }
        sub.done = true;
        sub.success = !d.isError && !d.error;
      }
    }
  }
  provenSub(key, sub) {
    if (!sub.done || this.ambiguousCalls.has(key)) return false;
    const root = this.calls.get(sub.rootKey);
    if (!root?.done || this.ambiguousCalls.has(sub.rootKey)) return false;
    // Every intermediate program is part of the same matched root and
    // completed inside it. Reject cycles or any missing/ambiguous ancestor.
    const seen = new Set([key]);
    let parentKey = sub.parentKey;
    while (parentKey !== sub.rootKey) {
      if (seen.has(parentKey) || this.ambiguousCalls.has(parentKey)) return false;
      seen.add(parentKey);
      const p = this.nested.get(parentKey);
      if (!p?.done || p.rootKey !== sub.rootKey) return false;
      parentKey = p.parentKey;
    }
    return true;
  }
  hasProducer(source) {
    if (this.invalid) return false;
    const calls = [...this.calls].filter(([id]) => !this.ambiguousCalls.has(id)).map(([, c]) => c);
    if (source.kind === 'repeat-tool-reminder') {
      const tool = source.summary.slice(0, source.summary.lastIndexOf(' × '));
      // The official repeat guard can count failed direct calls, too;
      // nested calls are intentionally transparent to the guard.
      return calls.some(c => c.name === tool && c.done);
    }
    if (source.kind === 'ptc-mode')
      return [...this.nested].some(([key,c])=>this.provenSub(key,c));
    if (source.kind === 'cua-held-inputs')
      return calls.some(c => programTools.has(c.name) && c.done && c.success);
    if (source.kind === 'tool-goal') {
      const action = source.summary.split(': ', 1)[0];
      const goal = c => c.name === 'update_goal' && c.action === action && c.done && c.success;
      return calls.some(goal) ||
        [...this.nested].some(([key,c]) => goal(c) && this.provenSub(key,c));
    }
    return false;
  }
  insert(target, message) {
    const id = message?.id;
    if (this.messages.has(id)) { this.invalid = true; return false; }
    const source = sourceOf(message);
    if (target !== 'next-step' || !source || !this.hasProducer(source)) return false;
    this.messages.set(id, { source, state: 'inserted' });
    return true;
  }
  remove(target, message, { canceled = false } = {}) {
    const entry = this.messages.get(message?.id);
    if (!entry) return false;
    if (target !== 'next-step' || entry.state !== 'inserted' ||
        !sameSource(entry.source, sourceOf(message))) {
      this.invalid = true;
      return false;
    }
    entry.state = canceled ? 'canceled' : 'claimed';
    return !canceled;
  }
  append(message) {
    const entry = this.messages.get(message?.id);
    if (!entry) return false;
    if (entry.state !== 'claimed' || !sameSource(entry.source, sourceOf(message))) {
      this.invalid = true;
      return false;
    }
    entry.state = 'appended';
    return true;
  }
  isTracked(id) { return this.messages.has(id); }
  complete() {
    return !this.invalid && [...this.messages.values()].every(c => c.state !== 'claimed');
  }
}
