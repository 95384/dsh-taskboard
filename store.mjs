// Local task board for Node.js 24+. The server, not a model or request body,
// supplies the workspace key. Never use that opaque key as a filesystem path.
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class BoardError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'BoardError';
    this.status = status;
  }
}

const fail = (status, message) => { throw new BoardError(status, message); };
const mutable = ['title', 'description', 'executionPrompt', 'status', 'priority', 'checklist', 'sessionId', 'modelSelection'];
const transitions = {
  todo: ['doing'], doing: ['todo', 'review'], review: ['done'], done: ['todo'],
};
const statusLabel = { todo: '待办', doing: '进行中', review: '待验收', done: '已完成' };
const priorityLabel = { low: '低', normal: '普通', high: '高' };
const has = (obj, key) => Object.hasOwn(obj, key);

const activePhases = new Set(['preparing', 'submitted', 'running', 'waiting', 'uncertain']);
const activeExecution = card => activePhases.has(card.execution?.phase);
const pendingDeletion = card => ['pending', 'uncertain'].includes(card.deletion?.phase);
const retryPhases = new Set(['failed', 'canceled']);
// Preparing and submitted are explicit owner/host capabilities, not observer events.
const observedTransitions = {
  preparing: ['running', 'waiting', 'failed', 'canceled', 'finished', 'uncertain'],
  submitted: ['running', 'waiting', 'failed', 'canceled', 'finished', 'uncertain'],
  running: ['waiting', 'failed', 'canceled', 'finished', 'uncertain'],
  waiting: ['running', 'failed', 'canceled', 'finished', 'uncertain'],
  uncertain: ['running', 'waiting', 'failed', 'canceled', 'finished'],
  failed: [], canceled: [], finished: [],
};
const phaseLabel = {
  preparing: '准备中', submitted: '已登记提交', running: '执行中', waiting: '等待输入或操作',
  failed: '执行失败', canceled: '已取消', finished: '执行结束，待人工验收', uncertain: '待确认执行状态',
};
// Existing v1 rows may lack these annotation fields. Reading normalizes only
// the additions; frozen execution.prompt and real engine events remain intact.
const defaultIntervention = () => ({ mode: 'auto', note: '' });
const interventionModes = new Set(['auto', 'required', 'clear']);
const interventionLabel = { auto: '自动判断', required: '标记需要人工介入', clear: '清除手动介入提示' };
const parseCard = body => ({ modelSelection: null, execution: null, executionPrompt: '',
  intervention: defaultIntervention(), comments: [], handoffs: [], deletion: null, ...JSON.parse(body) });

function objectFields(value, allowed) {
  if (!value || typeof value !== 'object' ||
      (Object.getPrototypeOf(value) !== null && Object.getPrototypeOf(value) !== Object.prototype))
    fail(400, '字段必须是普通 JSON 对象。');
  const result = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (!allowed.includes(key)) fail(400, '请求中包含未支持的字段。');
    const prop = Object.getOwnPropertyDescriptor(value, key);
    if (!prop.enumerable || !has(prop, 'value')) fail(400, '仅支持 JSON 数据字段。');
    result[key] = prop.value;
  }
  return result;
}

function string(value, name, max, { empty = false, multiline = false, trim = true } = {}) {
  if (typeof value !== 'string' || value.length > max || !value.isWellFormed() ||
      (multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/).test(value) ||
      (!empty && !value.trim()))
    fail(400, `${name}格式不正确，最多 ${max} 个字符。`);
  return trim ? value.trim() : value;
}
const workspaceKey = value => string(value, '工作区', 4096, { trim: false });
const cardId = value => string(value, '任务编号', 100, { trim: false });

function expectedVersion(fields) {
  if (!Number.isSafeInteger(fields.version) || fields.version < 1) fail(400, '需要有效的任务版本号。');
  return fields.version;
}

// Durable evidence supplied only by the trusted native-log reconciler. This
// metadata never carries an instruction to the model or authorizes a prompt.
const nativeQuestionStates = new Set(['open', 'continued', 'answered', 'resolved', 'closed']);
const nativePendingQuestion = q => q.state === 'open' || q.state === 'continued';
const nativeKindPhases = {
  live: ['waiting'], continued: ['waiting'], running: ['running'],
  uncertain: ['uncertain'], settled: ['finished', 'failed', 'canceled'],
};
function nativeTurn(value, name = '官方轮次') {
  if (!Number.isSafeInteger(value) || value < 0) fail(400, `${name}必须是有效的非负整数。`);
  return value;
}
function denseArray(value, limit, name, mapper) {
  if (!Array.isArray(value) || value.length > limit || Reflect.ownKeys(value).length !== value.length + 1)
    fail(400, `${name}最多 ${limit} 项，且必须为普通数组。`);
  const result = [];
  for (let i = 0; i < value.length; ++i) {
    const prop = Object.getOwnPropertyDescriptor(value, i);
    if (!prop || !prop.enumerable || !has(prop, 'value')) fail(400, `${name}不能有空项或访问器。`);
    result.push(mapper(prop.value));
  }
  return result;
}
function cleanNativeWait(value, phase) {
  const fields = objectFields(value, ['kind', 'currentTurn', 'relatedTurns', 'questions']);
  if (typeof fields.kind !== 'string' || !has(nativeKindPhases, fields.kind) || !nativeKindPhases[fields.kind].includes(phase))
    fail(400, '原生问答进度与执行状态不一致。');
  const currentTurn = fields.currentTurn === null ? null : nativeTurn(fields.currentTurn);
  const relatedTurns = denseArray(fields.relatedTurns, 200, '关联轮次', turn => nativeTurn(turn));
  if (!relatedTurns.length || relatedTurns.some((turn, i) => i > 0 && turn <= relatedTurns[i - 1]))
    fail(400, '关联轮次必须唯一且严格按官方顺序排列。');
  if (currentTurn !== null && currentTurn !== relatedTurns.at(-1))
    fail(400, '当前轮次必须是最新已核实的关联轮次。');
  if (['live', 'running'].includes(fields.kind) && currentTurn === null ||
      ['continued', 'settled'].includes(fields.kind) && currentTurn !== null)
    fail(400, '原生问答当前轮次与等待类型不一致。');
  const callIds = new Set(), replyIds = new Set();
  let questionTextLength = 0;
  const questions = denseArray(fields.questions, 100, '原生问答记录', raw => {
    const q = objectFields(raw, ['callId', 'turn', 'state', 'items', 'replyMessageId', 'replyTurn']);
    const callId = string(q.callId, '原生问答调用编号', 512, { trim: false });
    if (callId.trim() !== callId || callIds.has(callId)) fail(400, '原生问答调用编号必须唯一且完整。');
    callIds.add(callId);
    const turn = nativeTurn(q.turn);
    if (!relatedTurns.includes(turn) || !nativeQuestionStates.has(q.state)) fail(400, '原生问答所属轮次或状态无效。');
    const question = { callId, turn, state: q.state };
    if (has(q, 'items')) {
      const itemIds = new Set();
      question.items = denseArray(q.items, 20, '官方问题条目', rawItem => {
        const item = objectFields(rawItem, ['id', 'question']);
        const id = string(item.id, '问题编号', 512, { trim: false });
        if (id.trim() !== id || itemIds.has(id)) fail(400, '同一问答的官方问题编号必须唯一且完整。');
        itemIds.add(id);
        const text = string(item.question, '官方问题文字', 2000, { multiline: true, trim: false });
        questionTextLength += text.length;
        if (questionTextLength > 100000) fail(400, '官方问题文字总长度超过上限。');
        return { id, question: text };
      });
    }
    if (q.state === 'answered') {
      const replyMessageId = string(q.replyMessageId, '官方回复消息编号', 512, { trim: false });
      const replyTurn = nativeTurn(q.replyTurn, '官方回复轮次');
      if (replyMessageId.trim() !== replyMessageId || replyIds.has(replyMessageId) ||
          replyTurn < turn || !relatedTurns.includes(replyTurn)) fail(400, '官方回复身份或轮次不一致。');
      replyIds.add(replyMessageId);
      question.replyMessageId = replyMessageId;
      question.replyTurn = replyTurn;
    } else if (has(q, 'replyMessageId') || has(q, 'replyTurn')) {
      fail(400, '仅已核实的延迟答复可以记录官方回复编号和轮次。');
    }
    return question;
  });
  if (relatedTurns.slice(1).some(turn => !questions.some(q => q.state === 'answered' && q.replyTurn === turn)))
    fail(400, '每个后续关联轮次都必须有已核实的原生答复消息。');
  if (fields.kind === 'continued' && !questions.some(q => q.state === 'continued'))
    fail(400, '没有真实待答的原生问答，不能记为延迟等待。');
  if (fields.kind === 'settled' && questions.some(nativePendingQuestion))
    fail(400, '仍有原生问答待处理，不能记为已结束。');
  return { kind: fields.kind, currentTurn, relatedTurns, questions };
}
function cleanNativeHandoffs(value) {
  const turns = new Set();
  return denseArray(value, 200, '官方轮次交付记录', raw => {
    const item = objectFields(raw, ['turn', 'text', 'truncated']);
    const turn = nativeTurn(item.turn);
    if (turns.has(turn)) fail(400, '同一提交不能含重复官方轮次交付记录。');
    turns.add(turn);
    const text = string(item.text, '官方执行交付文本', 12000, { multiline: true, trim: false });
    if (has(item, 'truncated') && typeof item.truncated !== 'boolean')
      fail(400, '交付文本截取标记必须是布尔值。');
    return { turn, text, truncated: item.truncated === true };
  });
}
function verifyNativeExtension(previous, next) {
  if (!previous) return;
  if (previous.relatedTurns.some((turn, i) => next.relatedTurns[i] !== turn))
    fail(409, '此前核实的原生问答关联轮次不能删除或更改。');
  const byCall = new Map(next.questions.map(q => [q.callId, q]));
  for (const old of previous.questions) {
    const q = byCall.get(old.callId);
    if (!q || q.turn !== old.turn ||
        (has(old, 'items') && JSON.stringify(q.items) !== JSON.stringify(old.items)))
      fail(409, '此前核实的原生问答身份或问题文字不能删除或更改。');
    const allowed = old.state === 'open' ? ['open', 'continued', 'answered', 'resolved', 'closed'] :
      old.state === 'continued' ? ['continued', 'answered', 'closed'] : [old.state];
    if (!allowed.includes(q.state) || (old.state === 'answered' &&
        (q.replyMessageId !== old.replyMessageId || q.replyTurn !== old.replyTurn)))
      fail(409, '此前核实的原生问答状态或回复身份不能回退或更改。');
  }
}
function archivedNativeWait(card) {
  if (!card.execution?.nativeWait) return {};
  const history = card.nativeWaitHistory ?? [];
  if (history.length >= 100) fail(409, '此任务已达到原生问答执行历史上限；既有记录未被删除。');
  return { nativeWaitHistory: [...history, {
    attemptId: card.execution.id, sessionId: card.execution.sessionId,
    phase: card.execution.phase, turn: card.execution.turn, nativeWait: card.execution.nativeWait,
  }] };
}

function cleanChecklist(items) {
  if (!Array.isArray(items) || items.length > 100) fail(400, '验收清单最多 100 项。');
  const result = [];
  for (let i = 0; i < items.length; ++i) {
    const prop = Object.getOwnPropertyDescriptor(items, i);
    if (!prop || !has(prop, 'value')) fail(400, '清单项不能为空。');
    const item = objectFields(prop.value, ['text', 'done']);
    if (typeof item.done !== 'boolean') fail(400, '清单项需要布尔型的完成标记。');
    result.push({ text: string(item.text, '清单项', 300), done: item.done });
  }
  if (Reflect.ownKeys(items).length !== items.length + 1) fail(400, '清单包含额外字段。');
  return result;
}

function modelIdentifier(value, field, max) {
  const raw = string(value, field, max, { trim: false });
  if (raw.trim() !== raw) fail(400, `${field}不能带首尾空白。`);
  return raw;
}
function cleanModelSelection(value) {
  if (value === null) return null;
  const fields = objectFields(value, ['provider', 'model', 'reasoningEffort']);
  const selection = {
    provider: modelIdentifier(fields.provider, '模型服务商', 128),
    model: modelIdentifier(fields.model, '模型编号', 256),
  };
  if (has(fields, 'reasoningEffort'))
    selection.reasoningEffort = modelIdentifier(fields.reasoningEffort, '思考强度', 64);
  return selection;
}
export function buildExecutionPrompt(card) {
  // New normal executions and definitive retries send only the title and
  // optional execution Prompt. Historic descriptions stay stored but never
  // enter a new payload or backfill the Prompt. Trim only to detect emptiness;
  // preserve intentional whitespace/newlines in the entered Prompt. Existing
  // attempts recover their frozen payload separately; rework sends feedback.
  return [card.title, card.executionPrompt]
    .filter(value => typeof value === 'string' && value.trim() !== '')
    .join('\n\n');
}

function cleanChanges(fields) {
  const changes = {};
  if (has(fields, 'title')) changes.title = string(fields.title, '标题', 200);
  if (has(fields, 'description')) changes.description = string(fields.description, '说明', 12000, { empty: true, multiline: true, trim: false });
  if (has(fields, 'executionPrompt')) changes.executionPrompt = string(fields.executionPrompt, '执行 Prompt', 12000, { empty: true, multiline: true, trim: false });
  if (has(fields, 'status')) {
    if (typeof fields.status !== 'string' || !has(transitions, fields.status)) fail(400, '未知的任务状态。');
    changes.status = fields.status;
  }
  if (has(fields, 'priority')) {
    if (typeof fields.priority !== 'string' || !has(priorityLabel, fields.priority)) fail(400, '优先级无效。');
    changes.priority = fields.priority;
  }
  if (has(fields, 'checklist')) changes.checklist = cleanChecklist(fields.checklist);
  if (has(fields, 'sessionId')) changes.sessionId = fields.sessionId === null ? null : string(fields.sessionId, '会话编号', 256);
  if (has(fields, 'modelSelection')) changes.modelSelection = cleanModelSelection(fields.modelSelection);
  return changes;
}

function humanEvent(card, next, changed) {
  const parts = [];
  if (changed.includes('status')) parts.push(card.status === 'review' && next.status === 'done'
    ? '人工验收通过：待验收 → 已完成'
    : card.status === 'done' && next.status === 'todo'
      ? '人工重新打开：已完成 → 待办'
      : `${statusLabel[card.status]} → ${statusLabel[next.status]}`);
  if (changed.includes('title')) parts.push('修改了标题');
  if (changed.includes('description')) parts.push('修改了说明');
  if (changed.includes('executionPrompt')) parts.push('修改了执行 Prompt');
  if (changed.includes('priority')) parts.push(`优先级改为${priorityLabel[next.priority]}`);
  if (changed.includes('checklist')) parts.push(`更新验收清单（${next.checklist.filter(i => i.done).length}/${next.checklist.length}）`);
  if (changed.includes('sessionId')) parts.push(next.sessionId ? '关联了会话' : '取消了会话关联');
  if (changed.includes('modelSelection')) parts.push(next.modelSelection ? '更新任务模型配置' : '恢复默认模型配置');
  return parts.join('；');
}

// Mutations and append-only history share the same IMMEDIATE transaction. A
// second Studio process therefore cannot accept an already-used version.
export class BoardStore {
  #db;
  #changed = false;
  #listeners = new Set();
  constructor(dataDir) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const file = join(dataDir, 'board.sqlite');
    closeSync(openSync(file, 'a', 0o600));
    this.#db = new DatabaseSync(file);
    try {
      this.#db.exec('PRAGMA busy_timeout = 4000; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF;');
      this.#db.exec('PRAGMA journal_mode = WAL;');
      this.#tx(true, () => {
        const version = this.#db.prepare('PRAGMA user_version').get().user_version;
        if (version > 2) throw new Error('看板数据库需要更新版本的 Studio。');
        if (!version) this.#db.exec(`
          CREATE TABLE board_cards (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, body TEXT NOT NULL) STRICT;
          CREATE INDEX cards_by_workspace ON board_cards(workspace);
          CREATE TABLE board_events (seq INTEGER PRIMARY KEY, card_id TEXT NOT NULL REFERENCES board_cards(id) ON DELETE CASCADE,
                                     at TEXT NOT NULL, text TEXT NOT NULL) STRICT;
          CREATE INDEX events_by_card ON board_events(card_id, seq);
          PRAGMA user_version = 1;
        `);
        // v2 is additive. Retired session IDs must survive removal of their
        // task, and older binaries must refuse to bypass a durable reservation.
        // Never rewrite any pre-existing card body or history event.
        if (version < 2) this.#db.exec(`
          CREATE TABLE board_session_deletions (
            session_id TEXT PRIMARY KEY, workspace TEXT NOT NULL, card_id TEXT NOT NULL UNIQUE,
            reservation_id TEXT NOT NULL, worker_id TEXT NOT NULL,
            session_created_at INTEGER CHECK(session_created_at IS NULL OR session_created_at >= 0),
            generation INTEGER NOT NULL CHECK(generation >= 1),
            state TEXT NOT NULL CHECK(state IN ('pending', 'uncertain', 'retired')),
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
          ) STRICT;
          PRAGMA user_version = 2;
        `);
        // v1.0.18 never deletes sessions. Preserve every prior reservation and
        // retirement row exactly; an owner may explicitly remove its old task,
        // recording abandonment rather than claiming an unverified chat outcome.
        // The separate audit is additive within schema v2, whose state CHECK
        // predates abandonment. Its old session ID remains guarded against
        // rebinding because a previously attempted native deletion is unknown.
        this.#db.exec(`
          CREATE TABLE IF NOT EXISTS board_session_deletion_abandonments (
            session_id TEXT PRIMARY KEY REFERENCES board_session_deletions(session_id) ON DELETE RESTRICT,
            workspace TEXT NOT NULL, card_id TEXT NOT NULL UNIQUE,
            reservation_id TEXT NOT NULL, abandoned_at TEXT NOT NULL,
            previous_error TEXT
          ) STRICT;
        `);
      });
    } catch (err) { this.close(); throw err; }
  }

  close() {
    this.#listeners.clear();
    if (this.#db) { this.#db.close(); this.#db = null; }
  }

  // Process-local invalidation only. The receiver should read a new snapshot;
  // there is no card body, task content or user data in a notification.
  // Independent SQLite connections are covered by periodic revisionRows reads.
  subscribeChanges(listener) {
    if (typeof listener !== 'function') throw new TypeError('Change listener must be a function.');
    if (!this.#db) throw new Error('看板数据库已关闭。');
    const subscription = () => listener();
    this.#listeners.add(subscription);
    return () => { this.#listeners.delete(subscription); };
  }

  #publishChanges() {
    for (const listener of [...this.#listeners]) {
      if (!this.#listeners.has(listener)) continue;
      try { listener(); } catch { /* a committed mutation must remain successful */ }
    }
  }

  #tx(write, work) {
    let open = false;
    try {
      this.#db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
      open = true;
      this.#changed = false;
      const result = work();
      const changed = write && this.#changed;
      this.#db.exec('COMMIT');
      open = false;
      this.#changed = false;
      if (changed) this.#publishChanges(); // after COMMIT; callback may read SQLite
      return result;
    } catch (err) {
      if (open) try { this.#db.exec('ROLLBACK'); } catch { /* preserve the initial error */ }
      this.#changed = false;
      if (err?.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(err.errcode & 255))
        fail(503, '看板正在写入，请稍后重试。');
      throw err;
    }
  }

  #history(id) {
    return this.#db.prepare('SELECT at, text FROM board_events WHERE card_id = ? ORDER BY seq').all(id)
      .map(({ at, text }) => ({ at, text }));
  }

  #event(id, at, text) {
    this.#db.prepare('INSERT INTO board_events(card_id, at, text) VALUES (?, ?, ?)').run(id, at, text);
    this.#changed = true;
  }

  #find(workspace, id, version, allowDeletion = false) {
    const row = this.#db.prepare('SELECT body FROM board_cards WHERE workspace = ? AND id = ?').get(workspace, id);
    if (!row) fail(404, '未找到此任务。');
    const card = parseCard(row.body);
    if (version !== undefined && card.version !== version) fail(409, '任务已更新。请刷新后再试。');
    if (!allowDeletion && pendingDeletion(card))
      fail(409, '旧版会话删除结果未知，不能修改或重新执行此任务；可明确选择仅删除任务。');
    return card;
  }

  list(workspace) {
    const key = workspaceKey(workspace);
    return this.#tx(false, () => {
      const cards = this.#db.prepare('SELECT body FROM board_cards WHERE workspace = ? ORDER BY rowid DESC').all(key)
        .map(({ body }) => ({ ...parseCard(body), history: [] }));
      const byId = new Map(cards.map(card => [card.id, card]));
      for (const event of this.#db.prepare(`
          SELECT e.card_id AS id, e.at AS at, e.text AS text FROM board_cards c
          JOIN board_events e ON c.id = e.card_id WHERE c.workspace = ? ORDER BY e.seq`).iterate(key)) {
        byId.get(event.id).history.push({ at: event.at, text: event.text });
      }
      return cards;
    });
  }

  // Trusted human UI capability only; agents continue to use list(workspace).
  // Take both reads from the same snapshot, include every stored workspace
  // (even when no longer registered) and derive workspaceId from SQL.
  listAll() {
    return this.#tx(false, () => {
      const cards = this.#db.prepare('SELECT id, workspace, body FROM board_cards ORDER BY rowid DESC').all()
        .map(({ id, workspace, body }) => ({ ...parseCard(body), id, workspaceId: workspace, history: [] }));
      const byId = new Map(cards.map(card => [card.id, card]));
      for (const event of this.#db.prepare(`
          SELECT e.card_id AS id, e.at AS at, e.text AS text FROM board_cards c
          JOIN board_events e ON c.id = e.card_id ORDER BY e.seq`).iterate()) {
        byId.get(event.id).history.push({ at: event.at, text: event.text });
      }
      return cards;
    });
  }

  // Trusted host reads, not agent-facing capabilities. Global ordering is
  // identical to listAll. Only three scalar values per card cross into JS,
  // not its potentially large body or history. Every real mutation increments
  // version, insertion/deletion changes the ordered set, and WAL reads reflect
  // committed mutations by independent connections.
  revisionRows(workspaceId) {
    const scoped = workspaceId !== undefined;
    const key = scoped ? workspaceKey(workspaceId) : undefined;
    return this.#tx(false, () => this.#db.prepare(`
      SELECT workspace, id, json_extract(body, '$.version') AS version
      FROM board_cards ${scoped ? 'WHERE workspace = ?' : ''} ORDER BY rowid DESC
    `).all(...(scoped ? [key] : [])).map(({ workspace, id, version }) => [workspace, id, version]));
  }

  // Reconciliation scans only pending attempts. These lightweight bodies are
  // immutable snapshots for observation, and intentionally contain no history.
  pendingExecutions(workspaceId) {
    const scoped = workspaceId !== undefined;
    const key = scoped ? workspaceKey(workspaceId) : undefined;
    const phases = [...activePhases];
    return this.#tx(false, () => this.#db.prepare(`
      SELECT id, workspace, body FROM board_cards
      WHERE ${scoped ? 'workspace = ? AND' : ''} json_extract(body, '$.execution.phase') IN (${phases.map(() => '?').join(',')})
        AND COALESCE(json_extract(body, '$.deletion.phase'), '') NOT IN ('pending', 'uncertain')
      ORDER BY rowid DESC
    `).all(...(scoped ? [key, ...phases] : phases))
      .map(({ id, workspace, body }) => ({ ...parseCard(body), id, workspaceId: workspace })));
  }

  // Older builds considered every root turn end a review. Observe only
  // unapproved, execution-backed review candidates without a native snapshot;
  // never wake the Session, revise approved tasks, or read all handoff text.
  reviewCandidates(workspaceId) {
    const scoped = workspaceId !== undefined;
    const key = scoped ? workspaceKey(workspaceId) : undefined;
    return this.#tx(false, () => this.#db.prepare(`
      SELECT id, workspace, json_extract(body, '$.version') AS version,
        json_extract(body, '$.sessionId') AS sessionId,
        json_extract(body, '$.execution') AS execution
      FROM board_cards
      WHERE ${scoped ? 'workspace = ? AND' : ''} json_extract(body, '$.status') = 'review'
        AND json_extract(body, '$.execution.phase') = 'finished'
        AND json_extract(body, '$.execution.nativeWait') IS NULL
        AND json_type(body, '$.execution.turn') = 'integer'
        AND json_type(body, '$.execution.submittedAt') = 'text'
        AND json_type(body, '$.sessionId') = 'text'
        AND COALESCE(json_extract(body, '$.deletion.phase'), '') NOT IN ('pending', 'uncertain')
      ORDER BY rowid DESC
    `).all(...(scoped ? [key] : [])).map(({ id, workspace, version, sessionId, execution }) => ({
      id, workspaceId: workspace, status: 'review', version, sessionId, execution: JSON.parse(execution),
    })));
  }

  create(workspace, fields) {
    const key = workspaceKey(workspace);
    const changes = cleanChanges(objectFields(fields, mutable));
    if (!has(changes, 'title')) fail(400, '请填写任务标题。');
    if (changes.status && changes.status !== 'todo') fail(400, '新建任务只能从待办开始。');
    // New criteria have not yet been reviewed. Normalize even requests from
    // older owner clients; never rewrite checked states of existing cards.
    if (has(changes, 'checklist')) changes.checklist = changes.checklist.map(item => ({ ...item, done: false }));
    return this.#tx(true, () => {
      this.#assertBindableSession(changes.sessionId);
      const now = new Date().toISOString();
      const card = { id: randomUUID(), description: '', executionPrompt: '', status: 'todo', priority: 'normal', checklist: [], sessionId: null,
                     modelSelection: null, execution: null, intervention: defaultIntervention(), comments: [], handoffs: [], deletion: null,
                     ...changes, version: 1, createdAt: now, updatedAt: now };
      this.#db.prepare('INSERT INTO board_cards(id, workspace, body) VALUES (?, ?, ?)').run(card.id, key, JSON.stringify(card));
      const text = '创建任务：待办';
      this.#event(card.id, now, text);
      return { ...card, history: [{ at: now, text }] };
    });
  }

  #save(key, card, next, text, at = new Date().toISOString()) {
    next.version = card.version + 1;
    next.updatedAt = at;
    this.#db.prepare('UPDATE board_cards SET body = ? WHERE workspace = ? AND id = ?').run(JSON.stringify(next), key, next.id);
    this.#event(next.id, next.updatedAt, text);
    return { ...next, history: this.#history(next.id) };
  }

  // Human UI capability. A trusted adapter must not expose this to an agent.
  update(workspace, id, fields) {
    const key = workspaceKey(workspace);
    id = cardId(id);
    const input = objectFields(fields, ['version', ...mutable]);
    const version = expectedVersion(input);
    const changes = cleanChanges(input);
    if (!Object.keys(changes).length) fail(400, '没有要修改的字段。');
    return this.#tx(true, () => {
      const card = this.#find(key, id, version);
      // Reopening is an explicit passive owner action. A completed task
      // returns to todo, preserving its execution and all session records;
      // neither reopening nor status mutation initiates a new dispatch.
      if (card.status === 'done' && (changes.status !== 'todo' || Object.keys(changes).length !== 1))
        fail(409, '已完成的任务须先重新打开到待办，再编辑或提交返工反馈。');
      const next = { ...card, ...changes };
      const changed = Object.keys(changes).filter(k => JSON.stringify(changes[k]) !== JSON.stringify(card[k]));
      if (!changed.length) return { ...card, history: this.#history(id) };
      if (activeExecution(card) && changed.some(k => k !== 'priority'))
        fail(409, '执行中的任务不能修改任务内容、会话、模型或推进状态。');
      if (card.execution?.sessionId && changed.includes('sessionId'))
        fail(409, '已派发的任务固定使用原会话，重试与返工须复用该会话。');
      if (changed.includes('sessionId')) this.#assertBindableSession(next.sessionId);
      if (card.execution && changed.includes('status') && card.status === 'doing' && next.status === 'review')
        fail(409, '此任务须等待对应官方执行正常结束，不能手动跳过执行核验。');
      if (card.status === 'review' && next.status === 'doing')
        fail(409, '退回返工须提交人工反馈，并在原会话中继续执行。');
      if (card.status === 'todo' && next.status === 'doing' && card.execution?.phase === 'finished')
        fail(409, '已重新打开的任务须填写反馈，并通过原会话返工继续执行。');
      if (changed.includes('status') && !transitions[card.status].includes(next.status))
        fail(409, '不能直接转到该状态。请按待办、进行中、待验收、已完成的顺序推进。');
      if (next.status === 'done' && (card.checklist.some(i => !i.done) || next.checklist.some(i => !i.done)))
        fail(409, '仍有未完成的验收项，请先核对清单并保存，再验收。');
      return this.#save(key, card, next, humanEvent(card, next, changed));
    });
  }

  #findExecution(key, id, attemptId) {
    const card = this.#find(key, id);
    if (card.execution?.id !== attemptId) fail(409, '该执行已被替换或不存在。');
    return card;
  }

  #assertBindableSession(sessionId) {
    if (!sessionId) return;
    if (this.#db.prepare('SELECT 1 FROM board_session_deletions WHERE session_id = ?').get(sessionId))
      fail(409, '此会话有旧版删除记录，状态可能未知，不能重新关联。');
  }

  #ensureAvailableSession(key, id, sessionId) {
    if (!sessionId) return;
    this.#assertBindableSession(sessionId);
    const busy = this.#db.prepare(`
      SELECT id FROM board_cards WHERE id <> ?
        AND (json_extract(body, '$.sessionId') = ? OR json_extract(body, '$.execution.sessionId') = ?)
        AND json_extract(body, '$.execution.phase') IN ('preparing','submitted','running','waiting','uncertain')
      LIMIT 1`).get(id, sessionId, sessionId);
    if (busy) fail(409, '此会话正在执行另一个看板任务。');
  }

  // Explicit owner action commits the durable request ID and task snapshot
  // before any session creation or dispatch.
  beginExecution(workspace, id, fields) {
    const key = workspaceKey(workspace);
    id = cardId(id);
    const input = objectFields(fields, ['version', 'retry']);
    const version = expectedVersion(input);
    if (has(input, 'retry') && typeof input.retry !== 'boolean') fail(400, '重试标记必须是布尔值。');
    return this.#tx(true, () => {
      const card = this.#find(key, id, version);
      if (!['todo', 'doing'].includes(card.status)) fail(409, '仅待办或进行中的任务可以开始执行。');
      if (activeExecution(card)) fail(409, '此任务已有尚未结束的执行，请先确认其状态。');
      if (card.execution?.phase === 'finished')
        fail(409, '已正常结束的任务须提交人工反馈后返工，不能重新发送原始任务。');
      if (retryPhases.has(card.execution?.phase) !== (input.retry === true))
        fail(409, retryPhases.has(card.execution?.phase) ? '执行已失败或取消，请明确重试。' : '此任务没有失败或取消的执行可供重试。');
      const previous = card.execution;
      const rework = input.retry === true && previous?.kind === 'rework';
      if (rework) {
        const feedback = card.comments.find(comment => comment.id === previous.feedbackId && comment.kind === 'rework');
        if (!card.sessionId || previous.sessionId !== card.sessionId || !feedback ||
            feedback.text !== previous.prompt || typeof previous.prompt !== 'string' || !previous.prompt.trim())
          fail(409, '返工反馈或其原会话无法核实，不能重发。');
      }
      this.#ensureAvailableSession(key, id, card.sessionId);
      const now = new Date().toISOString();
      const execution = {
        id: randomUUID(), phase: 'preparing', prompt: rework ? previous.prompt : buildExecutionPrompt(card),
        ...(rework ? { kind: 'rework', feedbackId: previous.feedbackId } : {}),
        modelSelection: structuredClone(card.modelSelection), sessionId: card.sessionId,
        createdAt: now, updatedAt: now,
      };
      const text = (input.retry ? '用户明确重试' : '用户明确启动') + '执行：' + execution.id +
        (card.execution ? '；上一次执行：' + card.execution.id + '（' + phaseLabel[card.execution.phase] + '）' : '');
      return this.#save(key, card, { ...card, ...archivedNativeWait(card), status: 'doing', execution }, text);
    });
  }

  // Explicit owner review rejection. One transaction records the human feedback
  // and the new request ID; only the exact original feedback is sent to the
  // same existing conversation. Generic status edits cannot bypass this.
  beginRework(workspace, id, fields) {
    const key = workspaceKey(workspace);
    id = cardId(id);
    const input = objectFields(fields, ['version', 'feedback']);
    const version = expectedVersion(input);
    const feedback = string(input.feedback, '返工反馈', 12000, { multiline: true, trim: false });
    return this.#tx(true, () => {
      const card = this.#find(key, id, version);
      const previous = card.execution;
      if (activeExecution(card)) fail(409, '此任务已有尚未结束的执行，请先确认其状态。');
      if (!((card.status === 'review' && (previous === null || previous.phase === 'finished')) ||
            (['doing', 'todo'].includes(card.status) && previous?.phase === 'finished')))
        fail(409, '仅待验收或历史上已结束并重新打开的任务可以提交返工反馈。');
      if (!card.sessionId || (previous && previous.sessionId !== card.sessionId))
        fail(409, '返工必须复用可核实的原关联会话。');
      if (card.comments.length >= 2000)
        fail(409, '此任务已达到 2000 条评论及反馈上限；返工未启动。');
      this.#ensureAvailableSession(key, id, card.sessionId);
      const now = new Date().toISOString();
      const attemptId = randomUUID();
      const comment = { id: randomUUID(), at: now, text: feedback, attemptId, kind: 'rework' };
      const execution = {
        id: attemptId, kind: 'rework', feedbackId: comment.id, phase: 'preparing',
        prompt: feedback, modelSelection: structuredClone(card.modelSelection), sessionId: card.sessionId,
        createdAt: now, updatedAt: now,
      };
      const text = '人工退回返工：已保存原始反馈并登记执行：' + attemptId +
        (previous ? '；上一次执行：' + previous.id : '');
      return this.#save(key, card, { ...card, ...archivedNativeWait(card), status: 'doing', execution, comments: [...card.comments, comment] }, text, now);
    });
  }

  // Resume reuses the same official deduplicated request ID and snapshot.
  // The host must check official state and exclude live in-process dispatch.
  resumeExecution(workspace, id, fields) {
    const key = workspaceKey(workspace);
    id = cardId(id);
    const version = expectedVersion(objectFields(fields, ['version']));
    return this.#tx(true, () => {
      const card = this.#find(key, id, version);
      if (card.status !== 'doing' || !['preparing', 'uncertain'].includes(card.execution?.phase))
        fail(409, '仅准备中或状态待确认的执行可以恢复。');
      if (card.execution.nativeWait)
        fail(409, '此执行已进入原生问答；请在原会话操作或等待官方状态核对，不会重新派发。');
      this.#ensureAvailableSession(key, id, card.sessionId);
      const execution = { ...card.execution, phase: 'preparing', updatedAt: new Date().toISOString() };
      delete execution.error;
      return this.#save(key, card, { ...card, execution }, '用户明确恢复同一执行：' + execution.id);
    });
  }

  // Host-only binding. The linked session cannot change for this attempt.
  bindExecution(workspace, id, attemptId, sessionId) {
    const key = workspaceKey(workspace);
    id = cardId(id);
    attemptId = cardId(attemptId);
    sessionId = string(sessionId, '会话编号', 256);
    return this.#tx(true, () => {
      const card = this.#findExecution(key, id, attemptId);
      if (card.execution.phase !== 'preparing') fail(409, '只能在提交前绑定执行会话。');
      if ((card.sessionId && card.sessionId !== sessionId) ||
          (card.execution.sessionId && card.execution.sessionId !== sessionId))
        fail(409, '当前执行已经固定了一个会话。');
      this.#ensureAvailableSession(key, id, sessionId);
      if (card.sessionId === sessionId && card.execution.sessionId === sessionId)
        return { ...card, history: this.#history(id) };
      const execution = { ...card.execution, sessionId, updatedAt: new Date().toISOString() };
      return this.#save(key, card, { ...card, sessionId, execution }, '已绑定执行会话');
    });
  }

  // Record the verified effective official route before committing a dispatch.
  // A recovery can neither change an explicitly requested option nor switch
  // the route previously resolved for this request ID.
  recordExecutionModel(workspace, id, attemptId, selection) {
    const key = workspaceKey(workspace);
    id = cardId(id);
    attemptId = cardId(attemptId);
    const actual = cleanModelSelection(selection);
    if (!actual) fail(400, '需要已验证的实际执行模型。');
    return this.#tx(true, () => {
      const card = this.#findExecution(key, id, attemptId);
      if (card.execution.phase !== 'preparing') fail(409, '只能在提交前核对实际执行模型。');
      const requested = card.execution.modelSelection;
      if (requested && (actual.provider !== requested.provider || actual.model !== requested.model ||
          (has(requested, 'reasoningEffort') && requested.reasoningEffort !== actual.reasoningEffort)))
        fail(409, '实际模型或思考强度与任务冻结的选择不一致。');
      if (card.execution.actualModelSelection) {
        if (JSON.stringify(card.execution.actualModelSelection) !== JSON.stringify(actual))
          fail(409, '该执行已经固定了另一个实际模型配置。');
        return { ...card, history: this.#history(id) };
      }
      const execution = { ...card.execution, actualModelSelection: actual, updatedAt: new Date().toISOString() };
      return this.#save(key, card, { ...card, execution }, '已核对实际执行模型配置');
    });
  }

  // Host-only write-ahead claim; duplicate claims fail so they cannot authorize
  // another dispatch. Explicit resume permits reclaiming the SAME request ID.
  claimSubmission(workspace, id, attemptId) {
    const key = workspaceKey(workspace);
    id = cardId(id);
    attemptId = cardId(attemptId);
    return this.#tx(true, () => {
      const card = this.#findExecution(key, id, attemptId);
      if (card.execution.phase !== 'preparing' || !card.sessionId || card.execution.sessionId !== card.sessionId)
        fail(409, '尚未就绪或此执行已经登记提交。');
      if (!card.execution.actualModelSelection) fail(409, '尚未核对实际执行模型配置。');
      this.#ensureAvailableSession(key, id, card.sessionId);
      const now = new Date().toISOString();
      const alreadyClaimed = Boolean(card.execution.submittedAt);
      const execution = { ...card.execution, phase: 'submitted', submittedAt: card.execution.submittedAt || now, updatedAt: now };
      return this.#save(key, card, { ...card, execution },
        (alreadyClaimed ? '以原请求编号恢复登记提交：' : '登记提交：') + attemptId);
    });
  }

  // Host-only official inbox-claim proof. First verified turn is immutable,
  // and a repeated claim cannot regress a waiting or terminal phase.
  recordExecutionTurn(workspace, id, attemptId, turn) {
    const key = workspaceKey(workspace);
    id = cardId(id);
    attemptId = cardId(attemptId);
    if (!Number.isSafeInteger(turn) || turn < 0) fail(400, '执行轮次必须是有效的非负整数。');
    return this.#tx(true, () => {
      const card = this.#findExecution(key, id, attemptId);
      if (has(card.execution, 'turn')) {
        if (card.execution.turn !== turn) fail(409, '该执行已经关联了不同的轮次。');
        return { ...card, history: this.#history(id) };
      }
      if (!activeExecution(card) || !card.execution.submittedAt || !card.execution.sessionId)
        fail(409, '尚未登记提交或已结束，不能关联执行轮次。');
      const execution = { ...card.execution, phase: 'running', turn, updatedAt: new Date().toISOString() };
      delete execution.error;
      return this.#save(key, card, { ...card, execution }, '官方执行轮次已确认：' + turn);
    });
  }

  // Host-only observer. Match attempt identity; stale and conflicting events
  // cannot regress a task. Pass sanitized diagnostics, never raw exceptions.
  setExecutionPhase(workspace, id, attemptId, phase, error) {
    const key = workspaceKey(workspace);
    id = cardId(id);
    attemptId = cardId(attemptId);
    if (typeof phase !== 'string' || !has(observedTransitions, phase)) fail(400, '执行状态无效。');
    if (error !== undefined) error = string(error, '执行错误摘要', 1000, { empty: true, multiline: true });
    return this.#tx(true, () => {
      const card = this.#findExecution(key, id, attemptId);
      const previous = card.execution.phase;
      if (phase === previous) return { ...card, history: this.#history(id) };
      if (card.execution.nativeWait && card.execution.nativeWait.kind !== 'settled')
        fail(409, '原生问答执行只能依据核实的关联轮次及问答记录更新状态。');
      if (!observedTransitions[previous]?.includes(phase)) fail(409, '过期或不允许的执行状态变化。');
      if (['running', 'waiting', 'finished'].includes(phase) && (!card.execution.submittedAt || !card.execution.sessionId))
        fail(409, '该执行尚未登记提交，不能报告执行结果。');
      if (phase === 'finished' && !Number.isSafeInteger(card.execution.turn))
        fail(409, '尚未核实该请求对应的官方执行轮次。');
      const execution = { ...card.execution, phase, updatedAt: new Date().toISOString() };
      delete execution.error;
      if (error && ['uncertain', 'failed', 'canceled'].includes(phase)) execution.error = error;
      return this.#save(key, card, { ...card, status: phase === 'finished' ? 'review' : 'doing', execution },
        '执行状态：' + phaseLabel[previous] + ' → ' + phaseLabel[phase]);
    });
  }

  // Host-only compare-and-swap of the entire proven native question chain.
  // The root request UUID, its first turn, exact prompt, session and actual
  // model stay immutable. Related turns are observation, not dispatch.
  applyNativeProgress(workspace, id, attemptId, version, fields) {
    const key = workspaceKey(workspace);
    id = cardId(id);
    attemptId = cardId(attemptId);
    expectedVersion({ version });
    const input = objectFields(fields, ['phase', 'nativeWait', 'error', 'handoffs']);
    const phase = input.phase;
    if (typeof phase !== 'string' || !['running', 'waiting', 'uncertain', 'failed', 'canceled', 'finished'].includes(phase))
      fail(400, '原生问答执行状态无效。');
    const nativeWait = cleanNativeWait(input.nativeWait, phase);
    const handoffs = has(input, 'handoffs') ? cleanNativeHandoffs(input.handoffs) : [];
    const error = has(input, 'error') && input.error !== undefined ?
      string(input.error, '执行错误摘要', 1000, { empty: true, multiline: true }) : '';
    if (error && !['uncertain', 'failed', 'canceled'].includes(phase))
      fail(400, '正常执行或等待不能记录执行错误。');
    return this.#tx(true, () => {
      const card = this.#find(key, id, version);
      const execution = card.execution;
      if (!execution || execution.id !== attemptId)
        fail(409, '该执行已被替换或不存在。');
      if (card.status === 'done' || !execution.submittedAt || !card.sessionId ||
          execution.sessionId !== card.sessionId || !execution.actualModelSelection ||
          !Number.isSafeInteger(execution.turn) || nativeWait.relatedTurns[0] !== execution.turn)
        fail(409, '无法核实原生问答的原始执行身份，或任务已人工验收。');
      const previous = execution.phase;
      const legacyReview = previous === 'finished' && card.status === 'review' && !execution.nativeWait;
      if (legacyReview) {
        // Old versions could put a still-continued question in review after
        // the root ended. Reopen only this unapproved card and only for actual
        // unresolved question evidence or an active related later turn.
        const unresolved = nativeWait.questions.some(nativePendingQuestion);
        const laterActive = nativeWait.currentTurn !== null && nativeWait.currentTurn > execution.turn;
        // A verified late native reply may itself end ambiguously, fail,
        // or be canceled. Its exact reply identity, not Session proximity,
        // proves the old review is unsafe even if no turn is currently live.
        const verifiedLaterOutcome = ['uncertain', 'failed', 'canceled'].includes(phase) &&
          nativeWait.relatedTurns.length > 1;
        if (phase !== 'finished' && !verifiedLaterOutcome &&
            !(activePhases.has(phase) && (unresolved || laterActive)))
          fail(409, '旧待验收任务没有已核实的原生等待或继续执行证据，不能回退状态。');
      } else if (phase !== previous && !observedTransitions[previous]?.includes(phase)) {
        fail(409, '过期或不允许的原生问答执行状态变化。');
      }
      verifyNativeExtension(execution.nativeWait, nativeWait);
      if (activePhases.has(phase)) this.#ensureAvailableSession(key, id, card.sessionId);
      const now = new Date().toISOString();
      const nextHandoffs = [...card.handoffs];
      let additions = 0;
      for (const handoff of handoffs) {
        if (!nativeWait.relatedTurns.includes(handoff.turn) || handoff.turn === nativeWait.currentTurn)
          fail(409, '交付文本不是已结束的关联官方轮次。');
        const existing = nextHandoffs.find(item => item.attemptId === attemptId && item.turn === handoff.turn);
        if (existing) {
          if (existing.sessionId !== card.sessionId || existing.text !== handoff.text ||
              (existing.truncated === true) !== handoff.truncated)
            fail(409, '该官方轮次的交付文本已保存，不允许覆盖。');
          continue;
        }
        if (nextHandoffs.length >= 2000) fail(409, '此任务已达到 2000 条官方交付记录上限；既有记录未被删除。');
        nextHandoffs.push({ attemptId, sessionId: card.sessionId, turn: handoff.turn, at: now,
          text: handoff.text, ...(handoff.truncated ? { truncated: true } : {}) });
        additions++;
      }
      const status = phase === 'finished' ? 'review' : 'doing';
      const changed = phase !== previous || status !== card.status ||
        JSON.stringify(execution.nativeWait) !== JSON.stringify(nativeWait) ||
        (execution.error ?? '') !== error || additions !== 0;
      if (!changed) return { ...card, history: this.#history(id) };
      if (!legacyReview && !activePhases.has(previous))
        fail(409, '该原生问答执行已结束，不允许修改已核实的结果。');
      const nextExecution = { ...execution, phase, nativeWait, updatedAt: now };
      delete nextExecution.error;
      if (error) nextExecution.error = error;
      const event = (legacyReview && phase !== 'finished' ? '已核实旧待验收任务的原生问答仍需处理；' : '') +
        '原生问答进度：' + phaseLabel[phase] + '；已核实关联轮次 ' + nativeWait.relatedTurns.length +
        '；待处理问题 ' + nativeWait.questions.filter(nativePendingQuestion).length +
        (additions ? '；已保存官方轮次交付文本 ' + additions + ' 条' : '');
      return this.#save(key, card, { ...card, status, execution: nextExecution, handoffs: nextHandoffs }, event, now);
    });
  }

  // Host-only official result capture, never an owner or model mutation
  // capability. Call only with text from the exact officially completed turn.
  // Preserve previous handoffs when the owner starts rework or retries.
  recordExecutionSummary(workspace, id, attemptId, summary, truncated = false) {
    const key = workspaceKey(workspace);
    id = cardId(id);
    attemptId = cardId(attemptId);
    const text = string(summary, '官方执行交付文本', 12000, { multiline: true, trim: false });
    if (typeof truncated !== 'boolean') fail(400, '交付文本截取标记必须是布尔值。');
    return this.#tx(true, () => {
      const card = this.#findExecution(key, id, attemptId);
      const { phase, sessionId, turn } = card.execution;
      if (phase !== 'finished' || !sessionId || !Number.isSafeInteger(turn) || turn < 0)
        fail(409, '仅可保存已核实并正常结束的官方执行轮次交付文本。');
      const previous = card.handoffs.find(item => item.attemptId === attemptId && item.turn === turn);
      if (previous) {
        if (previous.sessionId !== sessionId || previous.turn !== turn || previous.text !== text ||
            (previous.truncated === true) !== truncated)
          fail(409, '该执行的官方交付文本已保存，不允许覆盖。');
        return { ...card, history: this.#history(id) };
      }
      if (card.handoffs.length >= 2000) fail(409, '此任务已达到 2000 条官方交付记录上限；既有记录未被删除。');
      const at = new Date().toISOString();
      const handoff = { attemptId, sessionId, turn, at, text, ...(truncated ? { truncated: true } : {}) };
      return this.#save(key, card, { ...card, handoffs: [...card.handoffs, handoff] }, '已保存官方完成轮次的交付文本', at);
    });
  }

  // Owner-only annotation. It never replaces execution.phase or changes task
  // status: clearing a manual flag cannot remove a real waiting engine state.
  setIntervention(workspace, id, fields) {
    const key = workspaceKey(workspace);
    id = cardId(id);
    const input = objectFields(fields, ['version', 'mode', 'note']);
    const version = expectedVersion(input);
    if (typeof input.mode !== 'string' || !interventionModes.has(input.mode))
      fail(400, '人工介入标记无效。');
    const suppliedNote = has(input, 'note') ? string(input.note, '介入说明', 2000, { empty: true, multiline: true }) : undefined;
    return this.#tx(true, () => {
      const card = this.#find(key, id, version);
      const note = suppliedNote ?? (card.intervention.mode === input.mode ? card.intervention.note : '');
      const intervention = { mode: input.mode, note };
      if (card.intervention.mode === intervention.mode && card.intervention.note === intervention.note)
        return { ...card, history: this.#history(id) };
      return this.#save(key, card, { ...card, intervention },
        '人工介入设置：' + interventionLabel[intervention.mode] + (note ? '；说明：' + note : ''));
    });
  }

  // Owner-only append. Comments are independent handoff/context annotations,
  // not task prompts, execution results, proof of completion or agent events.
  addComment(workspace, id, fields) {
    const key = workspaceKey(workspace);
    id = cardId(id);
    const input = objectFields(fields, ['version', 'text']);
    const version = expectedVersion(input);
    const text = string(input.text, '评论', 4000, { multiline: true, trim: false });
    return this.#tx(true, () => {
      const card = this.#find(key, id, version);
      if (card.comments.length >= 2000) fail(409, '此任务已达到 2000 条评论上限；既有评论未被删除。');
      const at = new Date().toISOString();
      const comment = { id: randomUUID(), at, text };
      return this.#save(key, card, { ...card, comments: [...card.comments, comment] }, '用户添加评论', at);
    });
  }

  // Narrow agent-facing capability. No executable actions, editable checklist,
  // arbitrary destination status, or actor provided by the caller.
  submitForReview(workspace, id, fields) {
    const key = workspaceKey(workspace);
    id = cardId(id);
    const input = objectFields(fields, ['version', 'note']);
    const version = expectedVersion(input);
    const note = has(input, 'note') ? string(input.note, '交付说明', 2000, { empty: true, multiline: true }) : '';
    return this.#tx(true, () => {
      const card = this.#find(key, id, version);
      if (card.status !== 'doing') fail(409, '仅进行中的任务可以提交验收。');
      if (card.execution) {
        if (!['running', 'waiting'].includes(card.execution.phase) || !Number.isSafeInteger(card.execution.turn))
          fail(409, '尚未核实对应的执行轮次或执行已结束，不能提交验收说明。');
        // This records evidence, not early completion. Only a matching official
        // turn ending successfully can move an execution-backed card to review.
        const text = '代理提交验收说明（等待官方执行结束）' + (note ? '：' + note : '');
        return this.#save(key, card, { ...card }, text);
      }
      return this.#save(key, card, { ...card, status: 'review' }, '代理提交人工验收' + (note ? '：' + note : ''));
    });
  }

  #checkDeletable(card) {
    if (activeExecution(card) || (card.status === 'doing' && !card.execution))
      fail(409, '尚未结束或尚待核实的执行不能删除。');
  }

  #deleteCard(key, id) {
    const deleted = this.#db.prepare('DELETE FROM board_cards WHERE workspace = ? AND id = ?').run(key, id);
    if (deleted.changes !== 1) fail(409, '任务已被其他操作变更。');
    this.#changed = true;
  }

  #reservation(card, key, id) {
    const d = card.deletion;
    if (!pendingDeletion(card) || d.deleteSession !== true || !d.sessionId || card.sessionId !== d.sessionId)
      fail(409, '删除预约已变更或不存在。');
    const row = this.#db.prepare('SELECT * FROM board_session_deletions WHERE session_id = ?').get(d.sessionId);
    if (!row || row.workspace !== key || row.card_id !== id || row.reservation_id !== d.id ||
        row.worker_id !== d.workerId || row.state !== d.phase || row.session_created_at !== d.sessionCreatedAt ||
        row.generation !== d.generation)
      fail(409, '删除预约的持久记录与任务不一致，请先核对。');
    return row;
  }

  // The only owner deletion operation is now task-only. It never invokes
  // or authorizes the native session deletion API. A legacy pending/uncertain
  // removal is a new explicit owner action: preserve the original reservation
  // and mark that old intent abandoned in the same task-deletion transaction.
  // Do not infer, change, or recreate the associated native session.
  remove(workspace, id, fields) {
    const key = workspaceKey(workspace);
    id = cardId(id);
    const version = expectedVersion(objectFields(fields, ['version']));
    return this.#tx(true, () => {
      const card = this.#find(key, id, version, true);
      this.#checkDeletable(card);
      if (pendingDeletion(card)) {
        const row = this.#reservation(card, key, id);
        if (this.#db.prepare('SELECT 1 FROM board_session_deletion_abandonments WHERE session_id = ?').get(row.session_id))
          fail(409, '旧版删除撤销记录与任务不一致，请先核对。');
        this.#db.prepare(`
          INSERT INTO board_session_deletion_abandonments(session_id, workspace, card_id, reservation_id, abandoned_at, previous_error)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(row.session_id, row.workspace, row.card_id, row.reservation_id, new Date().toISOString(), card.deletion.error ?? null);
      }
      this.#deleteCard(key, id);
      return {};
    });
  }
}
