import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { BoardStore } from '../store.mjs';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-board-test-'));
  const handles = [];
  const open = () => { const db = new BoardStore(dir); handles.push(db); return db; };
  t.after(() => {
    for (const db of handles.reverse()) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, open, db: open() };
}
const blocked = (status, fn) => assert.throws(fn, { name: 'BoardError', status });
const move = (db, card, status) => db.update('w', card.id, { version: card.version, status });

test('newest-first listing, defaults, Unicode, independent returned values and persistence after restart', t => {
  const { db, open } = setup(t);
  const checklist = [{ text: ' 测试显示 ', done: false }];
  const one = db.create('w', { title: '  任务一  ', checklist, description: '1. 开机\n2. 核对', priority: 'high', sessionId: 'chat-🟢' });
  const two = db.create('w', { title: '任务二', status: 'todo' });
  assert.equal(one.title, '任务一');
  assert.equal(two.version, 1);
  assert.equal(two.createdAt, two.updatedAt);
  assert.ok(Number.isFinite(Date.parse(two.createdAt)));
  assert.deepEqual([two.status, two.description, two.priority, two.checklist, two.sessionId], ['todo', '', 'normal', [], null]);
  const saved = structuredClone(one);
  checklist[0].done = true;
  one.checklist[0].text = '外部篡改';
  one.history.pop();
  db.close();
  assert.deepEqual(open().list('w'), [two, saved]);
});

test('editing captures one complete history event per real change, no-ops keep version', t => {
  const { db } = setup(t);
  const one = db.create('w', { title: 'T' });
  assert.deepEqual(db.update('w', one.id, { version: 1, title: ' T ' }), one);
  const edited = db.update('w', one.id, { version: 1, title: 'T2', description: '新说明', status: 'doing', priority: 'high',
                                          checklist: [{ text: '检查', done: true }], sessionId: 's' });
  assert.equal(edited.version, 2);
  assert.equal(edited.createdAt, one.createdAt);
  assert.equal(edited.history.length, 2);
  for (const label of ['待办 → 进行中', '标题', '说明', '优先级', '清单（1/1）', '关联了会话'])
    assert.ok(edited.history[1].text.includes(label), label);
  const cleared = db.update('w', one.id, { version: 2, sessionId: null });
  assert.equal(cleared.sessionId, null);
  assert.deepEqual(db.list('w'), [cleared]);
});

test('opaque workspace keys isolate reads, writes, history, agent submissions and deletes', t => {
  const { db } = setup(t);
  const original = db.create('C:\\团队\\项目 A', { title: 'private' });
  const key = "__proto__' OR 1=1--";
  assert.deepEqual(db.list(key), []);
  db.create(key, { title: 'separate' });
  for (const f of [
    () => db.update(key, original.id, { version: 1, title: 'other user' }),
    () => db.remove(key, original.id, { version: 1 }),
    () => db.submitForReview(key, original.id, { version: 1 }),
  ]) blocked(404, f);
  assert.deepEqual(db.list('C:\\团队\\项目 A'), [original]);
  assert.equal(db.list(key).length, 1);
  assert.equal(db.list(key)[0].title, 'separate');
  for (const bad of [null, ' ', 'w\u0000x', 'w'.repeat(4097)]) blocked(400, () => db.list(bad));
});

test('optimistic versions required; stale second handle cannot update, submit or delete', t => {
  const { db, open } = setup(t);
  const second = open();
  const original = db.create('w', { title: 'atomic' });
  for (const version of [undefined, '1', -1, 0, 2.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    blocked(400, () => second.update('w', original.id, { version, title: 'bad' }));
    blocked(400, () => second.remove('w', original.id, { version }));
    blocked(400, () => second.submitForReview('w', original.id, { version }));
  }
  const first = move(db, original, 'doing');
  for (const fn of [
    () => second.update('w', original.id, { version: 1, title: 'old' }),
    () => second.remove('w', original.id, { version: 1 }),
    () => second.submitForReview('w', original.id, { version: 1 }),
  ]) blocked(409, fn);
  assert.deepEqual(second.list('w'), [first]);
});

test('human flow enforces review, unresolved checklist, standalone reopen and sensible backwards moves', t => {
  const { db } = setup(t);
  let c = db.create('w', { title: 'deliver', checklist: [{ text: '验收', done: false }] });
  blocked(409, () => move(db, c, 'done'));
  blocked(409, () => move(db, c, 'review'));
  c = move(db, c, 'doing');
  c = move(db, c, 'todo');
  c = move(db, c, 'doing');
  blocked(409, () => move(db, c, 'done'));
  c = move(db, c, 'review');
  blocked(409, () => move(db, c, 'done'));
  blocked(409, () => db.update('w', c.id, { version: c.version, status: 'done', checklist: [] }));
  assert.deepEqual(db.list('w'), [c]);
  c = move(db, c, 'doing');
  c = db.update('w', c.id, { version: c.version, checklist: [{ text: '验收', done: true }] });
  c = move(db, c, 'review');
  c = move(db, c, 'done');
  assert.match(c.history.at(-1).text, /人工验收通过/);
  blocked(409, () => db.update('w', c.id, { version: c.version, title: '绕过重开' }));
  blocked(409, () => db.update('w', c.id, { version: c.version, status: 'doing', title: '需分步' }));
  c = move(db, c, 'doing');
  assert.equal(db.update('w', c.id, { version: c.version, title: '可重新编辑' }).title, '可重新编辑');
});

test('agent submission capability never completes, changes criteria, or forges an actor', t => {
  const { db } = setup(t);
  const created = db.create('w', { title: 'agent work' });
  blocked(409, () => db.submitForReview('w', created.id, { version: 1 }));
  const active = move(db, created, 'doing');
  for (const extra of [{ status: 'done' }, { actor: 'human' }, { checklist: [] }, { history: [] }, { note: 'x'.repeat(2001) }])
    blocked(400, () => db.submitForReview('w', active.id, { version: active.version, ...extra }));
  const reviewed = db.submitForReview('w', active.id, { version: active.version, note: '已验证打印：三张。' });
  assert.equal(reviewed.status, 'review');
  assert.match(reviewed.history.at(-1).text, /代理提交人工验收：已验证打印：三张。/);
  blocked(409, () => db.submitForReview('w', active.id, { version: reviewed.version }));
  assert.equal(move(db, reviewed, 'done').status, 'done');
});

test('strict JSON fields reject invalid sizes, prototype keys, input shapes and read-only metadata', t => {
  const { db } = setup(t);
  const create = fields => db.create('w', fields);
  for (const fields of [null, [], 'x', {}, { title: '  ' }, { title: [] }, { title: 'x'.repeat(201) },
                        { title: 'bad\u0000name' }, { title: 'x', status: 'review' }, { title: 'x', priority: '__proto__' },
                        { title: 'x', status: 'constructor' }, { title: 'x', description: 'x'.repeat(12001) },
                        { title: 'x', sessionId: false }, { title: 'x', sessionId: ' '.repeat(2) },
                        { title: 'x', checklist: [{}] }, { title: 'x', checklist: [{ text: ' ', done: true }] },
                        { title: 'x', checklist: [{ text: 'x', done: 'false' }] }, { title: 'x', checklist: Array(101).fill({text: 'x', done: false}) },
                        JSON.parse('{"title":"x","__proto__":{"polluted":true}}'),
                        { title: 'x', checklist: [JSON.parse('{"text":"x","done":true,"constructor":{}}')] },
                        { title: 'x', checklist: Array(1) }, Object.create({ title: 'inherited' }),
                        { get title() { throw Error('accessor should never run'); } }])
    blocked(400, () => create(fields));
  assert.deepEqual(db.list('w'), []);
  const c = create({ title: '<literal text> & 🦊' });
  for (const key of ['workspace', 'id', 'history', 'updatedAt', 'createdAt', 'actor', 'constructor', 'prototype', '__proto__']) {
    blocked(400, () => db.update('w', c.id, { version: 1, [key]: 'spoof' }));
    blocked(400, () => create({ title: 'x', [key]: 'spoof' }));
  }
  blocked(400, () => db.update('w', c.id, { version: 1 }));
  assert.equal({}.polluted, undefined);
  assert.deepEqual(db.list('w'), [c]);
});

test('versioned hard delete returns empty object and is durable; other cards remain', t => {
  const { db, open } = setup(t);
  const one = move(db, db.create('w', { title: 'remove' }), 'doing');
  const two = db.create('w', { title: 'keep' });
  blocked(400, () => db.remove('w', one.id, { version: one.version, force: true }));
  assert.deepEqual(db.remove('w', one.id, { version: one.version }), {});
  blocked(404, () => db.remove('w', one.id, { version: one.version }));
  db.close();
  assert.deepEqual(open().list('w'), [two]);
});

test('independent concurrent SQLite writers cannot both win the same version', async t => {
  const { db, dir } = setup(t);
  const c = db.create('w', { title: 'race' });
  const moduleURL = new URL('../store.mjs', import.meta.url).href;
  const write = title => new Promise((resolve, reject) => {
    const worker = new Worker(`
      const { workerData: d, parentPort } = require('node:worker_threads');
      (async () => {
        const { BoardStore } = await import(d.moduleURL);
        const db = new BoardStore(d.dir);
        try { db.update('w', d.id, {version: 1, title: d.title}); parentPort.postMessage(200); }
        catch (e) { if (!e.status) throw e; parentPort.postMessage(e.status); }
        finally { db.close(); }
      })().catch(e => { throw e; });
    `, { eval: true, workerData: { title, moduleURL, dir, id: c.id } });
    let result;
    worker.once('message', value => { result = value; });
    worker.once('error', reject);
    worker.once('exit', code => code === 0 ? resolve(result) : reject(Error('Worker exited with code ' + code)));
  });
  assert.deepEqual((await Promise.all([write('A'), write('B')])).sort(), [200, 409]);
  const [winner] = db.list('w');
  assert.ok(['A', 'B'].includes(winner.title));
  assert.equal(winner.version, 2);
  assert.equal(winner.history.length, 2);
});

test('global read lists all stored projects including unregistered workspaces in creation order, with disjoint history', t => {
  const { db } = setup(t);
  assert.deepEqual(db.listAll(), []);
  const a = '/dev/project A';
  const b = 'E:\\团队\\项目 B';
  const missing = "deleted:__proto__'--";
  const first = db.create(a, { title: 'Shared title', sessionId: 'session-a' });
  const removedWorkspace = db.create(missing, { title: 'Retain this task' });
  const other = db.create(b, { title: 'Shared title', sessionId: 'session-b' });
  const newest = db.create(a, { title: 'A newer task' });
  const active = db.update(a, first.id, { version: 1, status: 'doing' });
  const reviewed = db.submitForReview(a, first.id, { version: active.version, note: 'Only for A' });
  assert.deepEqual(db.listAll(), [
    { ...newest, workspaceId: a },
    { ...other, workspaceId: b },
    { ...removedWorkspace, workspaceId: missing },
    { ...reviewed, workspaceId: a },
  ]);
  assert.deepEqual(db.list(a), [newest, reviewed]);
  assert.deepEqual(db.list(b), [other]);
  assert.equal(db.list(b)[0].workspaceId, undefined);
  assert.equal(db.listAll().filter(card => card.history.some(event => event.text.includes('Only for A'))).length, 1);
  db.remove(missing, removedWorkspace.id, { version: 1 });
  assert.deepEqual(db.listAll().map(card => card.id), [newest.id, other.id, first.id]);
});

test('reads existing v1 DB in place; global workspace identity is from SQL and old data/history remain intact', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-board-v1-test-'));
  const legacy = new DatabaseSync(join(dir, 'board.sqlite'));
  let db;
  t.after(() => {
    db?.close();
    legacy.close();
    rmSync(dir, { recursive: true, force: true });
  });
  legacy.exec(`
    CREATE TABLE board_cards (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, body TEXT NOT NULL) STRICT;
    CREATE INDEX cards_by_workspace ON board_cards(workspace);
    CREATE TABLE board_events (seq INTEGER PRIMARY KEY, card_id TEXT NOT NULL REFERENCES board_cards(id) ON DELETE CASCADE,
                               at TEXT NOT NULL, text TEXT NOT NULL) STRICT;
    CREATE INDEX events_by_card ON board_events(card_id, seq);
    PRAGMA user_version = 1;
  `);
  const at = '2026-01-02T03:04:05.678Z';
  const legacyOne = {
    id: 'old-card', title: 'Old v1 card', description: 'Data from prior version',
    status: 'doing', priority: 'high', checklist: [{ text: 'Review', done: false }],
    sessionId: 'session-1', version: 2, createdAt: at, updatedAt: at,
  };
  const legacyTwo = { ...legacyOne, id: 'orphan-card', title: 'Old project removed', workspaceId: 'forged-in-body' };
  const insert = legacy.prepare('INSERT INTO board_cards(id, workspace, body) VALUES (?, ?, ?)');
  insert.run(legacyOne.id, 'known-project', JSON.stringify(legacyOne));
  insert.run(legacyTwo.id, 'removed-project', JSON.stringify(legacyTwo));
  const event = legacy.prepare('INSERT INTO board_events(card_id, at, text) VALUES (?, ?, ?)');
  event.run(legacyOne.id, at, '创建任务：待办');
  event.run(legacyTwo.id, at, '创建任务：待办');
  event.run(legacyOne.id, at, '待办 → 进行中');
  const schemaBefore = legacy.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name').all();
  const cardsBefore = legacy.prepare('SELECT * FROM board_cards ORDER BY rowid').all();
  const eventsBefore = legacy.prepare('SELECT * FROM board_events ORDER BY seq').all();

  db = new BoardStore(dir);
  const [orphan, known] = db.listAll();
  assert.deepEqual(known, { ...legacyOne, workspaceId: 'known-project',
    history: [{ at, text: '创建任务：待办' }, { at, text: '待办 → 进行中' }] });
  assert.equal(orphan.workspaceId, 'removed-project');
  assert.equal(orphan.id, legacyTwo.id);
  assert.deepEqual(orphan.history, [{ at, text: '创建任务：待办' }]);
  assert.equal(legacy.prepare('PRAGMA user_version').get().user_version, 1);
  assert.deepEqual(legacy.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name').all(), schemaBefore);
  assert.deepEqual(legacy.prepare('SELECT * FROM board_cards ORDER BY rowid').all(), cardsBefore);
  assert.deepEqual(legacy.prepare('SELECT * FROM board_events ORDER BY seq').all(), eventsBefore);
});

test('global listing returns independent snapshots and observes committed card/history pairs only', t => {
  const { dir, db, open } = setup(t);
  const reader = open();
  const card = db.create('project-a', { title: 'original', checklist: [{ text: 'verify', done: false }] });
  let [snapshot] = reader.listAll();
  snapshot.title = 'mutated';
  snapshot.workspaceId = 'project-b';
  snapshot.checklist[0].done = true;
  snapshot.history[0].text = 'mutated';
  assert.deepEqual(db.list('project-a'), [card]);
  assert.deepEqual(reader.listAll(), [{ ...card, workspaceId: 'project-a' }]);

  const writer = new DatabaseSync(join(dir, 'board.sqlite'));
  try {
    writer.exec('BEGIN IMMEDIATE');
    const { history, ...body } = card;
    const updatedBody = { ...body, title: 'committed', version: 2 };
    writer.prepare('UPDATE board_cards SET body = ? WHERE id = ?').run(JSON.stringify(updatedBody), card.id);
    [snapshot] = reader.listAll();
    assert.deepEqual(snapshot, { ...card, workspaceId: 'project-a' });
    const event = { at: card.updatedAt, text: '修改了标题' };
    writer.prepare('INSERT INTO board_events(card_id, at, text) VALUES (?, ?, ?)').run(card.id, event.at, event.text);
    writer.exec('COMMIT');
    const [fresh] = reader.listAll();
    assert.deepEqual(fresh, { ...updatedBody, workspaceId: 'project-a', history: [...history, event] });
    assert.deepEqual(snapshot, { ...card, workspaceId: 'project-a' });
    assert.deepEqual(reader.listAll(), [fresh]);
  } finally {
    writer.close();
  }
});

test('global read does not authorize moving or mutating across projects via spoofed workspace fields', t => {
  const { db } = setup(t);
  const card = db.create('project-a', { title: 'Immutable association' });
  const [globalCard] = db.listAll();
  assert.equal(globalCard.workspaceId, 'project-a');
  for (const key of ['workspace', 'workspaceId']) {
    blocked(400, () => db.create('project-a', { title: 'spoof', [key]: 'project-b' }));
    blocked(400, () => db.update('project-a', card.id, { version: 1, [key]: 'project-b', status: 'doing' }));
    blocked(400, () => db.remove('project-a', card.id, { version: 1, [key]: 'project-b' }));
    blocked(400, () => db.submitForReview('project-a', card.id, { version: 1, [key]: 'project-b' }));
  }
  blocked(404, () => db.update('project-b', card.id, { version: 1, title: 'other project' }));
  blocked(404, () => db.remove('project-b', card.id, { version: 1 }));
  blocked(404, () => db.submitForReview('project-b', card.id, { version: 1 }));
  assert.deepEqual(db.listAll(), [globalCard]);
});
