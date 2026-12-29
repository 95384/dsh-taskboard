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
const mutable = ['title', 'description', 'status', 'priority', 'checklist', 'sessionId'];
const transitions = {
  todo: ['doing'], doing: ['todo', 'review'], review: ['doing', 'done'], done: ['doing'],
};
const statusLabel = { todo: '待办', doing: '进行中', review: '待验收', done: '已完成' };
const priorityLabel = { low: '低', normal: '普通', high: '高' };
const has = (obj, key) => Object.hasOwn(obj, key);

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

function cleanChanges(fields) {
  const changes = {};
  if (has(fields, 'title')) changes.title = string(fields.title, '标题', 200);
  if (has(fields, 'description')) changes.description = string(fields.description, '说明', 12000, { empty: true, multiline: true, trim: false });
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
  return changes;
}

function humanEvent(card, next, changed) {
  const parts = [];
  if (changed.includes('status')) parts.push(card.status === 'review' && next.status === 'done'
    ? '人工验收通过：待验收 → 已完成'
    : `${statusLabel[card.status]} → ${statusLabel[next.status]}`);
  if (changed.includes('title')) parts.push('修改了标题');
  if (changed.includes('description')) parts.push('修改了说明');
  if (changed.includes('priority')) parts.push(`优先级改为${priorityLabel[next.priority]}`);
  if (changed.includes('checklist')) parts.push(`更新验收清单（${next.checklist.filter(i => i.done).length}/${next.checklist.length}）`);
  if (changed.includes('sessionId')) parts.push(next.sessionId ? '关联了会话' : '取消了会话关联');
  return parts.join('；');
}

// Mutations and append-only history share the same IMMEDIATE transaction. A
// second Studio process therefore cannot accept an already-used version.
export class BoardStore {
  #db;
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
        if (version > 1) throw new Error('看板数据库需要更新版本的 Studio。');
        if (!version) this.#db.exec(`
          CREATE TABLE board_cards (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, body TEXT NOT NULL) STRICT;
          CREATE INDEX cards_by_workspace ON board_cards(workspace);
          CREATE TABLE board_events (seq INTEGER PRIMARY KEY, card_id TEXT NOT NULL REFERENCES board_cards(id) ON DELETE CASCADE,
                                     at TEXT NOT NULL, text TEXT NOT NULL) STRICT;
          CREATE INDEX events_by_card ON board_events(card_id, seq);
          PRAGMA user_version = 1;
        `);
      });
    } catch (err) { this.close(); throw err; }
  }

  close() { if (this.#db) { this.#db.close(); this.#db = null; } }

  #tx(write, work) {
    let open = false;
    try {
      this.#db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
      open = true;
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (err) {
      if (open) try { this.#db.exec('ROLLBACK'); } catch { /* preserve the initial error */ }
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
  }

  #find(workspace, id, version) {
    const row = this.#db.prepare('SELECT body FROM board_cards WHERE workspace = ? AND id = ?').get(workspace, id);
    if (!row) fail(404, '未找到此任务。');
    const card = JSON.parse(row.body);
    if (card.version !== version) fail(409, '任务已更新。请刷新后再试。');
    return card;
  }

  list(workspace) {
    const key = workspaceKey(workspace);
    return this.#tx(false, () => {
      const cards = this.#db.prepare('SELECT body FROM board_cards WHERE workspace = ? ORDER BY rowid DESC').all(key)
        .map(({ body }) => ({ ...JSON.parse(body), history: [] }));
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
        .map(({ id, workspace, body }) => ({ ...JSON.parse(body), id, workspaceId: workspace, history: [] }));
      const byId = new Map(cards.map(card => [card.id, card]));
      for (const event of this.#db.prepare(`
          SELECT e.card_id AS id, e.at AS at, e.text AS text FROM board_cards c
          JOIN board_events e ON c.id = e.card_id ORDER BY e.seq`).iterate()) {
        byId.get(event.id).history.push({ at: event.at, text: event.text });
      }
      return cards;
    });
  }

  create(workspace, fields) {
    const key = workspaceKey(workspace);
    const changes = cleanChanges(objectFields(fields, mutable));
    if (!has(changes, 'title')) fail(400, '请填写任务标题。');
    if (changes.status && changes.status !== 'todo') fail(400, '新建任务只能从待办开始。');
    return this.#tx(true, () => {
      const now = new Date().toISOString();
      const card = { id: randomUUID(), description: '', status: 'todo', priority: 'normal', checklist: [], sessionId: null,
                     ...changes, version: 1, createdAt: now, updatedAt: now };
      this.#db.prepare('INSERT INTO board_cards(id, workspace, body) VALUES (?, ?, ?)').run(card.id, key, JSON.stringify(card));
      const text = '创建任务：待办';
      this.#event(card.id, now, text);
      return { ...card, history: [{ at: now, text }] };
    });
  }

  #save(key, card, next, text) {
    next.version = card.version + 1;
    next.updatedAt = new Date().toISOString();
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
      if (card.status === 'done' && (changes.status !== 'doing' || Object.keys(changes).length !== 1))
        fail(409, '已完成的任务须先重新打开，再编辑。');
      const next = { ...card, ...changes };
      const changed = Object.keys(changes).filter(k => JSON.stringify(changes[k]) !== JSON.stringify(card[k]));
      if (!changed.length) return { ...card, history: this.#history(id) };
      if (changed.includes('status') && !transitions[card.status].includes(next.status))
        fail(409, '不能直接转到该状态。请按待办、进行中、待验收、已完成的顺序推进。');
      if (next.status === 'done' && (card.checklist.some(i => !i.done) || next.checklist.some(i => !i.done)))
        fail(409, '仍有未完成的验收项，请先核对清单并保存，再验收。');
      return this.#save(key, card, next, humanEvent(card, next, changed));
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
      return this.#save(key, card, { ...card, status: 'review' }, '代理提交人工验收' + (note ? '：' + note : ''));
    });
  }

  remove(workspace, id, fields) {
    const key = workspaceKey(workspace);
    id = cardId(id);
    const version = expectedVersion(objectFields(fields, ['version']));
    return this.#tx(true, () => {
      this.#find(key, id, version);
      this.#db.prepare('DELETE FROM board_cards WHERE workspace = ? AND id = ?').run(key, id);
      return {};
    });
  }
}
