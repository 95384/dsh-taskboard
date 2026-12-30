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

// Build genuine pre-v1.0.22 shared-session rows without opening a new
// production route for creating duplicate links.
function legacyLink(dir,card,sid) {
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try {
    const old=JSON.parse(raw.prepare('SELECT body FROM board_cards WHERE id=?').get(card.id).body);
    old.sessionId=sid;if(old.execution)old.execution.sessionId=sid;
    raw.prepare('UPDATE board_cards SET body=? WHERE id=?').run(JSON.stringify(old),card.id);
    return {...card,...old};
  } finally {raw.close();}
}

test('newest-first listing, defaults, Unicode, independent returned values and persistence after restart', t => {
  const { db, open } = setup(t);
  const checklist = [{ text: ' 测试显示 ', done: false }];
  const one = db.create('w', { title: '  任务一  ', checklist, description: '1. 开机\n2. 核对', priority: 'high', sessionId: 'chat-🟢' });
  const two = db.create('w', { title: '任务二', status: 'todo' });
  assert.equal(one.title, '任务一');
  assert.equal(two.version, 1);
  assert.equal(two.createdAt, two.updatedAt);
  assert.ok(Number.isFinite(Date.parse(two.createdAt)));
  assert.deepEqual([two.status, two.description, two.executionPrompt, two.priority, two.checklist, two.sessionId], ['todo', '', '', 'normal', [], null]);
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
  blocked(409, () => move(db, c, 'doing'));
  c = db.update('w', c.id, { version: c.version, checklist: [{ text: '验收', done: true }] });
  c = move(db, c, 'done');
  assert.match(c.history.at(-1).text, /人工验收通过/);
  blocked(409, () => db.update('w', c.id, { version: c.version, title: '绕过重开' }));
  blocked(409, () => move(db,c,'doing'));
  blocked(409, () => db.update('w', c.id, { version: c.version, status: 'todo', title: '需分步' }));
  c = move(db, c, 'todo');
  assert.equal(c.status,'todo');
  assert.match(c.history.at(-1).text,/人工重新打开：已完成 → 待办/);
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
  let one = move(db, db.create('w', { title: 'remove' }), 'doing');
  const two = db.create('w', { title: 'keep' });
  blocked(400, () => db.remove('w', one.id, { version: one.version, force: true }));
  blocked(409, () => db.remove('w', one.id, { version: one.version })); // unresolved old doing row
  one = move(db,one,'todo');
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
  assert.deepEqual(known, { ...legacyOne, modelSelection: null, execution: null, executionPrompt: '', intervention: {mode:'auto',note:''}, comments: [], handoffs: [], deletion: null, workspaceId: 'known-project',
    history: [{ at, text: '创建任务：待办' }, { at, text: '待办 → 进行中' }] });
  assert.equal(orphan.workspaceId, 'removed-project');
  assert.equal(orphan.id, legacyTwo.id);
  assert.deepEqual(orphan.history, [{ at, text: '创建任务：待办' }]);
  assert.equal(legacy.prepare('PRAGMA user_version').get().user_version, 2);
  const schemaAfter = legacy.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name').all();
  assert.deepEqual(schemaAfter.filter(entry=>schemaBefore.some(before=>before.name===entry.name)),schemaBefore);
  assert.ok(schemaAfter.some(entry=>entry.name==='board_session_deletions'));
  assert.deepEqual(legacy.prepare('SELECT * FROM board_cards ORDER BY rowid').all(), cardsBefore);
  assert.deepEqual(legacy.prepare('SELECT * FROM board_events ORDER BY seq').all(), eventsBefore);
  assert.equal(db.list('known-project')[0].modelSelection, null);
  assert.equal(db.sessionLinkUnique('known-project',legacyOne.id,legacyOne.sessionId),false);
  blocked(409,()=>db.beginExecution('known-project',legacyOne.id,{version:legacyOne.version}));
  db.update('removed-project',orphan.id,{version:orphan.version,sessionId:null});
  const started = db.beginExecution('known-project', legacyOne.id, { version: legacyOne.version });
  assert.equal(started.execution.modelSelection, null);
  assert.equal(started.execution.sessionId, legacyOne.sessionId);
  assert.equal(started.execution.prompt, 'Old v1 card');
  assert.equal(started.description, 'Data from prior version');
  assert.equal(started.executionPrompt, '');
  assert.deepEqual(started.history.slice(0, -1), known.history);
  assert.equal(legacy.prepare('PRAGMA user_version').get().user_version, 2);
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

const model = { provider: 'provider-1', model: 'official-model', reasoningEffort: 'high' };
const start = (db, card, extra = {}) => db.beginExecution('w', card.id, { version: card.version, ...extra });
const phase = (db, card, value, error) => db.setExecutionPhase('w', card.id, card.execution.id, value, error);
const bind = (db, card, sid) => db.bindExecution('w', card.id, card.execution.id, sid);
const resolveModel = (db, card, selection = model) => db.recordExecutionModel('w', card.id, card.execution.id, selection);
const claim = (db, card) => db.claimSubmission('w', card.id, card.execution.id);
const resume = (db, card) => db.resumeExecution('w', card.id, { version: card.version });
const recordTurn = (db, card, turn) => db.recordExecutionTurn('w', card.id, card.execution.id, turn);

test('model selection is strict; owner cannot forge execution metadata or bypass effective route validation', t => {
  const { db } = setup(t);
  const base = db.create('w', { title: 'Default model' });
  assert.equal(base.modelSelection, null);
  assert.equal(base.execution, null);
  for (const modelSelection of [false, '', [], {}, { provider:'p' }, { provider:' p',model:'m' },
    { provider:'p',model:'x'.repeat(257) }, { provider:'p',model:'m',reasoningEffort:3 },
    { provider:'p',model:'m',temperature:1 }, JSON.parse('{"provider":"p","model":"m","__proto__":{}}')]) {
    blocked(400, () => db.create('w', { title:'invalid', modelSelection }));
    blocked(400, () => db.update('w', base.id, { version:1, modelSelection }));
  }
  for (const metadata of [{ execution:null }, { phase:'finished' }, { prompt:'spoof' }, { attemptId:'fake' }, { actualModelSelection:model }]) {
    blocked(400, () => db.create('w', { title:'invalid', ...metadata }));
    blocked(400, () => db.update('w', base.id, { version:1, ...metadata }));
    blocked(400, () => start(db, base, metadata));
  }
  let c = db.update('w', base.id, {version:1, modelSelection:model, sessionId:'s'});
  c = start(db,c);
  blocked(409, () => claim(db,c));
  blocked(400, () => resolveModel(db,c,null));
  for (const wrong of [{...model,model:'other'}, {...model,provider:'other'}, {...model,reasoningEffort:'low'}, {provider:model.provider,model:model.model}])
    blocked(409, () => resolveModel(db,c,wrong));
  c = resolveModel(db,c);
  assert.deepEqual(c.execution.actualModelSelection,model);
  assert.deepEqual(resolveModel(db,c),c);
  assert.equal(claim(db,c).execution.phase,'submitted');
});

test('execution snapshots canonical task, model and actual route; owner edits cannot change active content; only actual completion reaches review', t => {
  const { db,open } = setup(t);
  let c = db.create('w', {title:'Task title',description:'Multiline instruction\nCheck output',executionPrompt:'User-only prompt  \nSecond line',
    checklist:[{text:'First criterion',done:false},{text:'Second criterion',done:false}],sessionId:'s',modelSelection:model});
  c = move(db,c,'doing');
  assert.equal(c.execution,null); // passive/manual legacy state never starts execution
  c = start(db,c);
  const attempt = structuredClone(c.execution);
  assert.equal(c.status,'doing');
  assert.match(attempt.id,/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  assert.equal(attempt.phase,'preparing');
  assert.deepEqual(attempt.modelSelection,model);
  assert.equal(attempt.prompt, 'Task title\n\nUser-only prompt  \nSecond line');
  assert.equal(c.description,'Multiline instruction\nCheck output');
  blocked(409,()=>start(db,c));
  blocked(409,()=>start(db,c,{retry:true}));
  blocked(409,()=>db.remove('w',c.id,{version:c.version}));
  blocked(409,()=>db.submitForReview('w',c.id,{version:c.version}));
  for (const patch of [{status:'review'},{title:'new'},{description:'new'},{executionPrompt:'changed mid-flight'},{sessionId:'new'},{checklist:[]},{modelSelection:null}])
    blocked(409,()=>db.update('w',c.id,{version:c.version,...patch}));
  c = db.update('w',c.id,{version:c.version,priority:'high',modelSelection:model,title:c.title});
  assert.deepEqual(c.execution,attempt);
  c = resolveModel(db,c);
  db.close();
  const reopened=open();
  assert.deepEqual(reopened.list('w'),[c]);
  blocked(409,()=>phase(reopened,c,'running'));
  blocked(409,()=>phase(reopened,c,'finished'));
  c = claim(reopened,c);
  assert.ok(Number.isFinite(Date.parse(c.execution.submittedAt)));
  blocked(409,()=>claim(reopened,c));
  blocked(409,()=>resume(reopened,c));
  blocked(409,()=>phase(reopened,c,'finished'));
  c = recordTurn(reopened,c,12);
  assert.equal(c.execution.turn,12);
  assert.equal(c.status,'doing');
  assert.deepEqual(phase(reopened,c,'running'),c);
  blocked(409,()=>phase(reopened,c,'submitted'));
  c = phase(reopened,c,'waiting');
  c = phase(reopened,c,'running');
  c = phase(reopened,c,'finished');
  assert.equal(c.status,'review');
  assert.deepEqual(phase(reopened,c,'finished'),c);
  blocked(409,()=>phase(reopened,c,'running'));
  blocked(409,()=>move(reopened,c,'done'));
  c = reopened.update('w',c.id,{version:c.version,checklist:c.checklist.map(item=>({...item,done:true}))});
  c = move(reopened,c,'done');
  assert.deepEqual(phase(reopened,c,'finished'),c);
  assert.match(c.history.at(-1).text,/人工验收通过/);
  blocked(409,()=>start(reopened,c));
  blocked(409,()=>move(reopened,c,'doing'));
  c = move(reopened,c,'todo');
  blocked(409,()=>move(reopened,c,'doing'));
  c=reopened.update('w',c.id,{version:c.version,executionPrompt:'New rework prompt'});
  blocked(409,()=>start(reopened,c));
  const rework=reopened.beginRework('w',c.id,{version:c.version,feedback:'Actual feedback only'});
  assert.notEqual(rework.execution.id,attempt.id);
  assert.equal(rework.execution.prompt, 'Actual feedback only');
  assert.match(rework.history.at(-3).text,/人工重新打开/);
});

test('execution binds an immutable session, stays workspace-scoped and excludes simultaneous board jobs in same session', t => {
  const {db,open}=setup(t);
  let c=start(db,db.create('w',{title:'New session'}));
  c=resolveModel(db,c);
  assert.equal(c.execution.sessionId,null);
  blocked(409,()=>claim(db,c));
  blocked(404,()=>db.bindExecution('other',c.id,c.execution.id,'s'));
  blocked(404,()=>db.claimSubmission('other',c.id,c.execution.id));
  blocked(404,()=>db.setExecutionPhase('other',c.id,c.execution.id,'failed'));
  blocked(404,()=>db.recordExecutionModel('other',c.id,c.execution.id,model));
  c=bind(db,c,'s');
  assert.equal(c.sessionId,'s');
  assert.equal(c.execution.sessionId,'s');
  const second=open();
  blocked(409,()=>bind(second,c,'different'));
  assert.deepEqual(bind(second,c,'s'),c);
  blocked(409,()=>db.create('w',{title:'Competing task',sessionId:'s'}));
  const task2=db.create('w',{title:'Competing task'});
  const task3=start(db,db.create('w',{title:'Other new task'}));
  blocked(409,()=>bind(second,task3,'s'));
  c=claim(db,c);
  blocked(409,()=>bind(db,c,'s'));
  c=recordTurn(db,c,0);
  c=phase(db,c,'finished');
  blocked(409,()=>db.update('w',task2.id,{version:task2.version,sessionId:'s'}));
  assert.equal(db.sessionLinkUnique('w',c.id,'s'),true);
  assert.equal(db.list('w').find(card=>card.id===task3.id).sessionId,null);
});

test('definite failure and cancellation stay doing; explicit retry creates fresh UUID, current model/prompt and retains prior audit', t => {
  const {db}=setup(t);
  let c=start(db,db.create('w',{title:'Original',description:'Legacy description must stay stored',modelSelection:model,sessionId:'s'}));
  c=claim(db,resolveModel(db,c));
  c=recordTurn(db,c,4);
  const old=c.execution.id;
  c=phase(db,c,'failed','safe diagnostic');
  assert.equal(c.status,'doing');
  assert.equal(c.execution.error,'safe diagnostic');
  assert.ok(!c.history.some(event=>event.text.includes('safe diagnostic')));
  blocked(409,()=>start(db,c));
  blocked(409,()=>resume(db,c));
  blocked(409,()=>db.submitForReview('w',c.id,{version:c.version}));
  blocked(409,()=>db.update('w',c.id,{version:c.version,status:'review'}));
  blocked(409,()=>db.update('w',c.id,{version:c.version,sessionId:'other'}));
  blocked(409,()=>phase(db,c,'finished'));
  c=db.update('w',c.id,{version:c.version,title:'Corrected',executionPrompt:'Retry exactly this',modelSelection:null});
  assert.deepEqual(c.execution.modelSelection,model);
  const retried=start(db,c,{retry:true});
  assert.notEqual(retried.execution.id,old);
  assert.equal(retried.execution.modelSelection,null);
  assert.equal(retried.execution.actualModelSelection,undefined);
  assert.equal(retried.execution.turn,undefined);
  assert.equal(retried.execution.prompt,'Corrected\n\nRetry exactly this');
  assert.equal(retried.description,'Legacy description must stay stored');
  assert.ok(retried.history.some(event=>event.text.includes(old)));
  blocked(409,()=>db.setExecutionPhase('w',c.id,old,'finished'));
  blocked(409,()=>db.claimSubmission('w',c.id,old));
  blocked(409,()=>db.bindExecution('w',c.id,old,'s'));
  const canceled=phase(db,retried,'canceled');
  assert.equal(canceled.status,'doing');
  blocked(409,()=>start(db,canceled));
  const afterCancel=start(db,canceled,{retry:true});
  assert.notEqual(afterCancel.execution.id,retried.execution.id);
  assert.equal(afterCancel.execution.prompt,'Corrected\n\nRetry exactly this');
  assert.equal(afterCancel.description,'Legacy description must stay stored');
});

test('uncertain/preparing recovery requires explicit version, same ID, model and prompt; claim replay cannot dispatch',t=>{
  const {db,open}=setup(t);
  let c=start(db,db.create('w',{title:'Recover safely',sessionId:'s'}));
  c=resolveModel(db,c);
  const original=c.execution;
  db.close();
  const restored=open();
  c=restored.list('w')[0];
  const beforeResume=c;
  c=resume(restored,c);
  assert.equal(c.version,beforeResume.version+1);
  blocked(409,()=>resume(restored,beforeResume));
  blocked(409,()=>resolveModel(restored,c,{...model,model:'changed-default'}));
  c=claim(restored,c);
  blocked(409,()=>resume(restored,c));
  const submittedAt=c.execution.submittedAt;
  c=phase(restored,c,'uncertain','No receipt');
  blocked(409,()=>start(restored,c,{retry:true}));
  blocked(409,()=>claim(restored,c));
  c=resume(restored,c);
  assert.equal(c.execution.id,original.id);
  assert.equal(c.execution.prompt,original.prompt);
  assert.deepEqual(c.execution.actualModelSelection,original.actualModelSelection);
  assert.equal(c.execution.submittedAt,submittedAt);
  const second=open();
  c=claim(second,c);
  blocked(409,()=>claim(restored,c));
  c=recordTurn(restored,c,2);
  c=phase(restored,c,'uncertain');
  c=resume(restored,c);
  c=phase(restored,c,'finished'); // verified matching end can reconcile without replay
  assert.equal(c.status,'review');
  assert.equal(c.execution.id,original.id);
});

test('official inbox turn proof immutable; agent evidence is audit-only until matching official completion',t=>{
  const {db,open}=setup(t);
  let c=start(db,db.create('w',{title:'Proof',sessionId:'s'}));
  c=resolveModel(db,c);
  for (const value of [null,'0',Number.MAX_SAFE_INTEGER+1,2.5,-1]) blocked(400,()=>recordTurn(db,c,value));
  blocked(409,()=>recordTurn(db,c,1));
  c=claim(db,c);
  blocked(409,()=>phase(db,c,'finished'));
  blocked(409,()=>db.submitForReview('w',c.id,{version:c.version,note:'not proven yet'}));
  blocked(409,()=>db.recordExecutionTurn('w',c.id,'stale-attempt',1));
  blocked(404,()=>db.recordExecutionTurn('other',c.id,c.execution.id,1));
  c=phase(db,c,'uncertain');
  c=recordTurn(db,c,1);
  assert.equal(c.execution.phase,'running');
  assert.deepEqual(recordTurn(db,c,1),c);
  blocked(409,()=>recordTurn(db,c,2));
  const evidence=db.submitForReview('w',c.id,{version:c.version,note:'Output verified'});
  assert.equal(evidence.status,'doing');
  assert.deepEqual(evidence.execution,c.execution);
  assert.match(evidence.history.at(-1).text,/等待官方执行结束.*Output verified/);
  c=phase(db,evidence,'waiting');
  assert.deepEqual(recordTurn(db,c,1),c);
  c=phase(db,c,'running');
  c=phase(db,c,'finished');
  assert.equal(c.status,'review');
  assert.deepEqual(recordTurn(db,c,1),c);
  db.close();
  const restarted=open();
  assert.deepEqual(restarted.list('w'),[c]);
  blocked(409,()=>move(restarted,c,'doing'));
  const next=restarted.beginRework('w',c.id,{version:c.version,feedback:'Review feedback'});
  assert.match(next.history.at(-1).text,/人工退回返工/);
  assert.equal(next.execution.turn,undefined);
  blocked(409,()=>recordTurn(restarted,c,1));
});

test('two independent writers racing start and claim cannot both win',async t=>{
  const {db,dir}=setup(t);
  const c=db.create('w',{title:'Concurrent execution',sessionId:'s'});
  const moduleURL=new URL('../store.mjs',import.meta.url).href;
  const race=data=>new Promise((resolve,reject)=>{
    const worker=new Worker(`
      const {workerData:d,parentPort}=require('node:worker_threads');
      (async()=>{
        const {BoardStore}=await import(d.moduleURL);
        const db=new BoardStore(d.dir);
        try {
          const r=d.op==='begin' ? db.beginExecution('w',d.id,{version:1}) : db.claimSubmission('w',d.id,d.attemptId);
          parentPort.postMessage({status:200,identity:r.execution.id});
        } catch(e) {if(!e.status)throw e;parentPort.postMessage({status:e.status});}
        finally {db.close();}
      })().catch(e=>{throw e;});
    `,{eval:true,workerData:{moduleURL,dir,id:c.id,...data}});
    let result;
    worker.once('message',value=>result=value);
    worker.once('error',reject);
    worker.once('exit',code=>code===0?resolve(result):reject(Error('Worker code '+code)));
  });
  const begins=await Promise.all([race({op:'begin'}),race({op:'begin'})]);
  assert.deepEqual(begins.map(r=>r.status).sort(),[200,409]);
  const identity=begins.find(r=>r.status===200).identity;
  resolveModel(db,db.list('w')[0]);
  const claims=await Promise.all([race({op:'claim',attemptId:identity}),race({op:'claim',attemptId:identity})]);
  assert.deepEqual(claims.map(r=>r.status).sort(),[200,409]);
  const [winner]=db.list('w');
  assert.equal(winner.execution.phase,'submitted');
  assert.equal(winner.execution.id,identity);
  assert.equal(winner.version,4);
  assert.equal(winner.history.length,4);
});


test('execution Prompt is optional; new payload is title and nonblank Prompt only, never description', t => {
  const {db}=setup(t);
  const title='Check project', cases=[
    [{}, title],
    [{description:'description'}, title],
    [{executionPrompt:'instructions'}, title+'\n\ninstructions'],
    [{description:'description',executionPrompt:'instructions'}, title+'\n\ninstructions'],
    [{description:' \t\n',executionPrompt:' \n'}, title],
    [{description:'  keep edges  ',executionPrompt:'line 1\nline 2  '},title+'\n\nline 1\nline 2  '],
    [{description:' \n',executionPrompt:'只读检查'},title+'\n\n只读检查'],
  ];
  for(const [fields,expected] of cases){
    let c=db.create('w',{title,...fields,checklist:[{text:'Never send this checklist',done:false}]});
    assert.equal(c.execution,null);
    assert.equal(c.executionPrompt,fields.executionPrompt??'');
    c=start(db,c);
    assert.equal(c.execution.prompt,expected);
    assert.equal(c.description,fields.description??'');
    assert.equal(c.checklist[0].text,'Never send this checklist');
  }
  const c=db.create('w',{title,description:'Description retained on new UI PATCH',executionPrompt:'exact input  \n'});
  for(const bad of [null,true,{},[],12,'x'.repeat(12001),'bad\u0000']){
    blocked(400,()=>db.create('w',{title,executionPrompt:bad}));
    blocked(400,()=>db.update('w',c.id,{version:c.version,executionPrompt:bad}));
  }
  assert.deepEqual(db.update('w',c.id,{version:c.version,executionPrompt:c.executionPrompt}),c);
  const updated=db.update('w',c.id,{version:c.version,executionPrompt:''});
  assert.equal(updated.executionPrompt,'');
  assert.equal(updated.description,c.description);
  assert.match(updated.history.at(-1).text,/修改了执行 Prompt/);
  assert.equal(start(db,updated).execution.prompt,title);
});

test('v1.0.3 frozen dispatch survives v1.0.4 load and same-ID explicit recovery unchanged', t => {
  const {dir,db,open}=setup(t);
  let a=db.create('w',{title:'Old active card',description:'Old description',sessionId:'same-session',modelSelection:model});
  const draft=db.create('w',{title:'Old unsent draft',description:'Plain text',checklist:[{text:'Keep checklist',done:false}]});
  a=claim(db,resolveModel(db,start(db,a)));
  a=phase(db,a,'uncertain','Simulated crash');
  const oldPrompt='请执行用户通过任务看板明确启动的任务。\n任务编号：'+a.id+'\n任务标题：Old active card\n任务说明：Old description';
  db.close();
  // Recreate the exact on-disk shape from the old v1.0.3 schema: no new
  // editable field and an already-dispatched immutable legacy payload.
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  for(const [id,isActive] of [[a.id,true],[draft.id,false]]){
    const row=JSON.parse(raw.prepare('SELECT body FROM board_cards WHERE id=?').get(id).body);
    delete row.executionPrompt;
    if(isActive)row.execution.prompt=oldPrompt;
    raw.prepare('UPDATE board_cards SET body=? WHERE id=?').run(JSON.stringify(row),id);
  }
  const before=raw.prepare('SELECT * FROM board_cards ORDER BY id').all();
  const beforeHistory=raw.prepare('SELECT * FROM board_events ORDER BY seq').all();
  const restored=open();
  let active=restored.list('w').find(c=>c.id===a.id);
  const unsent=restored.list('w').find(c=>c.id===draft.id);
  assert.equal(active.executionPrompt,'');assert.equal(unsent.executionPrompt,'');
  assert.equal(active.execution.id,a.execution.id);
  assert.equal(active.execution.prompt,oldPrompt);
  assert.deepEqual(raw.prepare('SELECT * FROM board_cards ORDER BY id').all(),before);
  assert.deepEqual(raw.prepare('SELECT * FROM board_events ORDER BY seq').all(),beforeHistory);
  assert.equal(raw.prepare('PRAGMA user_version').get().user_version,2);
  raw.close();
  active=resume(restored,active);
  assert.equal(active.execution.id,a.execution.id);
  assert.equal(active.execution.prompt,oldPrompt);
  active=claim(restored,active);
  assert.equal(active.execution.prompt,oldPrompt);
  assert.equal(active.execution.submittedAt,a.execution.submittedAt);
  const draftExecution=start(restored,unsent);
  assert.equal(draftExecution.execution.prompt,'Old unsent draft');
  assert.equal(draftExecution.description,'Plain text');
  assert.equal(draftExecution.executionPrompt,'');
  assert.equal(draftExecution.checklist[0].text,'Keep checklist');
});

const setIntervention=(db,card,mode,note)=>db.setIntervention('w',card.id,{version:card.version,mode,...(note===undefined?{}:{note})});
const comment=(db,card,text)=>db.addComment('w',card.id,{version:card.version,text});

test('v1.0.4 on-disk rows normalize annotations without rewriting prompt, original events, version or schema',t=>{
  const {db,dir,open}=setup(t);
  let c=db.create('w',{title:'An older task',description:'Only actual user text',executionPrompt:'original Prompt',sessionId:'s'});
  c=claim(db,resolveModel(db,start(db,c)));
  c=recordTurn(db,c,7);
  c=phase(db,c,'waiting');
  db.close();
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try {
    const body=JSON.parse(raw.prepare('SELECT body FROM board_cards WHERE id=?').get(c.id).body);
    delete body.intervention;
    delete body.comments;
    delete body.handoffs;
    raw.prepare('UPDATE board_cards SET body=? WHERE id=?').run(JSON.stringify(body),c.id);
    const cardsBefore=raw.prepare('SELECT * FROM board_cards ORDER BY rowid').all();
    const eventsBefore=raw.prepare('SELECT * FROM board_events ORDER BY seq').all();
    const schemaBefore=raw.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all();
    const restored=open();
    const [row]=restored.listAll();
    assert.deepEqual(row,{...c,workspaceId:'w'});
    assert.deepEqual(row.intervention,{mode:'auto',note:''});
    assert.deepEqual(row.comments,[]);
    assert.deepEqual(row.handoffs,[]);
    assert.deepEqual(raw.prepare('SELECT * FROM board_cards ORDER BY rowid').all(),cardsBefore);
    assert.deepEqual(raw.prepare('SELECT * FROM board_events ORDER BY seq').all(),eventsBefore);
    assert.deepEqual(raw.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all(),schemaBefore);
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version,2);
    const annotated=setIntervention(restored,row,'required','user approval needed');
    assert.deepEqual(annotated.execution,c.execution);
    assert.equal(annotated.execution.prompt,c.execution.prompt);
    assert.deepEqual(annotated.history.slice(0,-1),c.history);
  } finally {raw.close();}
});

test('manual intervention is independent of real waiting, status and submitted prompt; real phase events remain authoritative',t=>{
  const {db,open}=setup(t);
  let c=db.create('w',{title:'Review test',description:'Description',executionPrompt:'Prompt only',sessionId:'s',modelSelection:model});
  assert.deepEqual(c.intervention,{mode:'auto',note:''});
  c=claim(db,resolveModel(db,start(db,c)));
  c=recordTurn(db,c,12);
  c=phase(db,c,'waiting');
  const snapshot=structuredClone(c.execution);
  const history=structuredClone(c.history);
  const flagged=setIntervention(db,c,'required','  waiting for review  ');
  assert.deepEqual(flagged.intervention,{mode:'required',note:'waiting for review'});
  assert.equal(flagged.status,'doing');
  assert.deepEqual(flagged.execution,snapshot);
  assert.equal(flagged.executionPrompt,'Prompt only');
  assert.deepEqual(flagged.history.slice(0,-1),history);
  assert.match(flagged.history.at(-1).text,/人工介入设置.*需要人工介入/);
  assert.deepEqual(setIntervention(db,flagged,'required'),flagged);
  assert.deepEqual(setIntervention(db,flagged,'required','waiting for review'),flagged);
  blocked(409,()=>setIntervention(db,c,'clear'));
  const cleared=setIntervention(db,flagged,'clear','human handled the prompt');
  assert.equal(cleared.intervention.mode,'clear');
  assert.equal(cleared.execution.phase,'waiting');
  assert.deepEqual(cleared.execution,snapshot);
  const auto=setIntervention(db,cleared,'auto');
  assert.deepEqual(auto.intervention,{mode:'auto',note:''});
  assert.deepEqual(auto.execution,snapshot);
  const resumed=phase(db,auto,'running');
  assert.equal(resumed.execution.phase,'running');
  const finished=phase(db,resumed,'finished');
  assert.equal(finished.status,'review');
  assert.deepEqual(finished.intervention,auto.intervention);
  assert.deepEqual(finished.history.slice(0,history.length),history);
  db.close();
  assert.deepEqual(open().list('w'),[finished]);
});

test('owner comments append immutable UUIDs, preserve exact multiline text and never change engine or prompt',t=>{
  const {db,open}=setup(t);
  let c=db.create('w',{title:'handoff',executionPrompt:'real prompt',sessionId:'s'});
  c=claim(db,resolveModel(db,start(db,c)));
  c=recordTurn(db,c,14);
  c=phase(db,c,'running');
  const snapshot=structuredClone(c.execution);
  const text='  Separate handoff\n- exact formatting  ';
  const one=comment(db,c,text);
  assert.equal(one.comments.length,1);
  assert.equal(one.comments[0].text,text);
  assert.match(one.comments[0].id,/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  assert.equal(one.comments[0].at,one.updatedAt);
  assert.deepEqual(one.history.at(-1),{at:one.comments[0].at,text:'用户添加评论'});
  assert.deepEqual(one.execution,snapshot);
  assert.equal(one.executionPrompt,c.executionPrompt);
  assert.equal(one.status,c.status);
  assert.equal(one.version,c.version+1);
  const peer=open();
  blocked(409,()=>comment(peer,c,text)); // stale replay, no duplicate
  const two=comment(peer,one,text); // a deliberately new comment may repeat text
  assert.equal(two.comments.length,2);
  assert.deepEqual(two.comments[0],one.comments[0]);
  assert.notEqual(two.comments[0].id,two.comments[1].id);
  const before=structuredClone(two);
  two.comments[0].text='mutated snapshot';
  two.comments.push({id:'fake',at:'fake',text:'fake'});
  assert.deepEqual(db.list('w'),[before]);
  assert.ok(!before.execution.prompt.includes('Separate handoff'));
});

test('annotation methods reject spoofed fields, invalid text/modes, stale versions and cross-workspace access',t=>{
  const {db}=setup(t);
  const c=db.create('w',{title:'safe'});
  const set=input=>db.setIntervention('w',c.id,{version:c.version,...input});
  const add=input=>db.addComment('w',c.id,{version:c.version,...input});
  for(const mode of [null,{},'', 'constructor','running','__proto__'])blocked(400,()=>set({mode}));
  for(const note of [null,false,{},[],1,'x'.repeat(2001),'bad\u0000'])blocked(400,()=>set({mode:'required',note}));
  for(const text of [null,false,{},[],1,'', ' \n\t','x'.repeat(4001),'bad\u0000'])blocked(400,()=>add({text}));
  for(const prop of ['workspace','workspaceId','id','at','execution','status','author','comments','intervention','__proto__']){
    blocked(400,()=>set({mode:'auto',[prop]:'spoof'}));
    blocked(400,()=>add({text:'comment',[prop]:'spoof'}));
  }
  for(const version of [undefined,0,'1',1.2]){
    blocked(400,()=>set({version,mode:'clear'}));
    blocked(400,()=>add({version,text:'comment'}));
  }
  blocked(404,()=>db.setIntervention('other',c.id,{version:c.version,mode:'required'}));
  blocked(404,()=>db.addComment('other',c.id,{version:c.version,text:'comment'}));
  for(const supplied of [{intervention:{mode:'clear',note:'fake'}},{comments:[{id:'fake',text:'fake'}]},{handoffs:[{attemptId:'fake',text:'fake'}]}]){
    blocked(400,()=>db.create('w',{title:'unsafe',...supplied}));
    blocked(400,()=>db.update('w',c.id,{version:c.version,...supplied}));
    blocked(400,()=>db.beginExecution('w',c.id,{version:c.version,...supplied}));
    blocked(400,()=>db.submitForReview('w',c.id,{version:c.version,...supplied}));
    blocked(400,()=>db.remove('w',c.id,{version:c.version,...supplied}));
  }
  const one=set({mode:'required',note:'needs human'});
  blocked(409,()=>set({mode:'required',note:'needs human'}));
  blocked(409,()=>add({text:'stale'}));
  assert.deepEqual(db.listAll(),[{...one,workspaceId:'w'}]);
});

test('comment cap does not silently discard earlier comments',t=>{
  const {db,dir,open}=setup(t);
  const c=db.create('w',{title:'Many comments'});
  db.close();
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try {
    const body=JSON.parse(raw.prepare('SELECT body FROM board_cards WHERE id=?').get(c.id).body);
    body.comments=Array.from({length:2000},(_,i)=>({id:String(i),at:c.createdAt,text:'note '+i}));
    raw.prepare('UPDATE board_cards SET body=? WHERE id=?').run(JSON.stringify(body),c.id);
    const restored=open();
    const [card]=restored.list('w');
    blocked(409,()=>comment(restored,card,'too many'));
    assert.deepEqual(restored.list('w')[0],card);
  } finally {raw.close();}
});

test('official completed-turn handoff is append-only, exact, deduplicated and independent of status/prompt',t=>{
  const {db,open}=setup(t);
  let c=db.create('w',{title:'Deliver',description:'Keep user description',executionPrompt:'Keep user prompt',sessionId:'s'});
  assert.deepEqual(c.handoffs,[]);
  c=claim(db,resolveModel(db,start(db,c)));
  c=recordTurn(db,c,15);
  const save=(card,text,truncated)=>db.recordExecutionSummary('w',card.id,card.execution.id,text,truncated);
  blocked(409,()=>save(c,'attempt not finished'));
  c=phase(db,c,'finished');
  const output='Actual output from the verified turn\n  retained formatting  ';
  const captured=save(c,output);
  assert.equal(captured.status,'review');
  assert.deepEqual(captured.execution,c.execution);
  assert.equal(captured.executionPrompt,c.executionPrompt);
  assert.deepEqual(captured.handoffs,[{attemptId:c.execution.id,sessionId:'s',turn:15,at:captured.updatedAt,text:output}]);
  assert.deepEqual(captured.comments,[]);
  assert.equal(captured.history.at(-1).text,'已保存官方完成轮次的交付文本');
  assert.deepEqual(captured.history.slice(0,-1),c.history);
  assert.deepEqual(save(captured,output),captured);
  assert.deepEqual(save(captured,output,false),captured);
  blocked(409,()=>save(captured,output,true));
  for(const invalid of [null,'true',0,{},[]])blocked(400,()=>save(captured,output,invalid));
  blocked(409,()=>save(captured,'different output'));
  blocked(409,()=>db.recordExecutionSummary('w',captured.id,'wrong-attempt','fake'));
  blocked(404,()=>db.recordExecutionSummary('other',captured.id,captured.execution.id,'fake'));
  for(const invalid of [null,false,{},[],12,'','   ','x'.repeat(12001),'bad\u0000'])
    blocked(400,()=>save(captured,invalid));
  const annotated=comment(db,captured,'Human comment, not final output');
  assert.deepEqual(annotated.handoffs,captured.handoffs);
  c=db.beginRework('w',annotated.id,{version:annotated.version,feedback:'Rework handoff details'});
  c=claim(db,resolveModel(db,c));
  c=recordTurn(db,c,16);
  assert.notEqual(c.execution.id,captured.execution.id);
  assert.deepEqual(c.handoffs,captured.handoffs);
  blocked(409,()=>db.recordExecutionSummary('w',c.id,captured.execution.id,output));
  c=phase(db,c,'finished');
  const excerpt='B'.repeat(12000);
  const continued=save(c,excerpt,true);
  assert.equal(continued.handoffs.length,2);
  assert.deepEqual(continued.handoffs[0],captured.handoffs[0]);
  assert.equal(continued.handoffs[1].turn,16);
  assert.equal(continued.handoffs[1].text,excerpt);
  assert.equal(continued.handoffs[1].truncated,true);
  assert.deepEqual(save(continued,excerpt,true),continued);
  blocked(409,()=>save(continued,excerpt,false));
  const persisted=structuredClone(continued);
  continued.handoffs[0].text='snapshot mutation';
  db.close();
  assert.deepEqual(open().list('w'),[persisted]);
});

const rework=(db,card,feedback)=>db.beginRework('w',card.id,{version:card.version,feedback});
function finishTask(db,card,turn=31) {
  let c=start(db,card);
  c=claim(db,resolveModel(db,c,card.modelSelection??model));
  c=recordTurn(db,c,turn);
  return phase(db,c,'finished');
}

test('review rejection atomically saves exactly one raw human feedback and new same-session rework attempt, no original task info in prompt',t=>{
  const {db,open}=setup(t);
  const original=db.create('w',{
    title:'ORIGINAL TITLE',description:'ORIGINAL DESCRIPTION',executionPrompt:'ORIGINAL PROMPT',
    sessionId:'original-session',modelSelection:model,checklist:[{text:'ORIGINAL CHECKLIST',done:false}],
  });
  let reviewed=finishTask(db,original,31);
  reviewed=db.recordExecutionSummary('w',reviewed.id,reviewed.execution.id,'Verified first delivery');
  reviewed=comment(db,reviewed,'Existing handoff note');
  const frozenPrior=structuredClone(reviewed);
  const feedback=' \n  请改第 2 段，保持其余内容。\n\t不要重做原任务。  \n ';
  blocked(409,()=>move(db,reviewed,'doing'));
  blocked(409,()=>start(db,reviewed));
  const returned=rework(db,reviewed,feedback);
  assert.equal(returned.status,'doing');
  assert.equal(returned.version,reviewed.version+1);
  assert.equal(returned.sessionId,'original-session');
  assert.equal(returned.execution.sessionId,'original-session');
  assert.equal(returned.execution.kind,'rework');
  assert.equal(returned.execution.phase,'preparing');
  assert.notEqual(returned.execution.id,reviewed.execution.id);
  assert.equal(returned.execution.prompt,feedback);
  assert.equal(returned.executionPrompt,original.executionPrompt);
  assert.deepEqual(returned.execution.modelSelection,model);
  assert.equal(returned.execution.turn,undefined);
  assert.equal(returned.execution.actualModelSelection,undefined);
  assert.deepEqual(returned.handoffs,frozenPrior.handoffs);
  assert.deepEqual(returned.comments.slice(0,-1),frozenPrior.comments);
  const newComment=returned.comments.at(-1);
  assert.match(newComment.id,/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  assert.deepEqual(newComment,{
    id:returned.execution.feedbackId,at:returned.updatedAt,text:feedback,attemptId:returned.execution.id,kind:'rework',
  });
  assert.equal(returned.execution.createdAt,newComment.at);
  assert.deepEqual(returned.history.slice(0,-1),frozenPrior.history);
  assert.match(returned.history.at(-1).text,/人工退回返工/);
  const other=open();
  blocked(409,()=>rework(other,reviewed,feedback)); // stale retry never creates duplicate bubble
  blocked(409,()=>rework(other,returned,feedback)); // still executing
  assert.deepEqual(other.list('w'),[returned]);
  db.close();
  assert.deepEqual(open().list('w'),[returned]);
});

test('legacy manually reviewed tasks may rework only with a real linked session; reopened finished tasks require fresh feedback',t=>{
  const {db}=setup(t);
  let legacy=db.create('w',{title:'Legacy task',sessionId:'old-session'});
  legacy=move(db,move(db,legacy,'doing'),'review');
  legacy=comment(db,legacy,'Existing old-format comment');
  assert.equal(legacy.execution,null);
  const next=rework(db,legacy,'Legacy correction');
  assert.equal(next.execution.prompt,'Legacy correction');
  assert.equal(next.execution.sessionId,'old-session');
  assert.equal(next.comments.length,2);
  assert.deepEqual(next.comments[0],legacy.comments[0]);
  assert.equal(next.comments[1].kind,'rework');
  let unlinked=db.create('w',{title:'No session'});
  unlinked=move(db,move(db,unlinked,'doing'),'review');
  blocked(409,()=>rework(db,unlinked,'Please fix'));
  assert.deepEqual(db.list('w').find(row=>row.id===unlinked.id),unlinked);
  let done=finishTask(db,db.create('w',{title:'Finished previously',sessionId:'completed-session'}));
  done=move(db,done,'done');
  blocked(409,()=>rework(db,done,'Not reopened'));
  blocked(409,()=>move(db,done,'doing'));
  const reopened=move(db,done,'todo');
  assert.equal(reopened.status,'todo');
  assert.deepEqual(reopened.execution,done.execution); // this only reopens, never dispatches
  blocked(409,()=>start(db,reopened));
  blocked(409,()=>move(db,reopened,'doing'));
  const returned=rework(db,reopened,'Fresh rework feedback');
  assert.equal(returned.execution.prompt,'Fresh rework feedback');
  assert.equal(returned.execution.sessionId,done.execution.sessionId);
});

test('rework failure or cancel retries preserve only original feedback, same feedback ID and session, with a fresh attempt and current model',t=>{
  const {db,open}=setup(t);
  let c=finishTask(db,db.create('w',{title:'Initial',description:'Must not resend initial data',sessionId:'s'}));
  c=rework(db,c,' \nOnly the actual feedback.\n ');
  const feedback=c.comments.at(-1);
  const firstAttempt=c.execution.id;
  c=claim(db,resolveModel(db,c));
  c=recordTurn(db,c,32);
  c=phase(db,c,'failed','definite failure');
  assert.equal(c.status,'doing');
  blocked(409,()=>rework(db,c,'Different feedback not allowed while failed'));
  blocked(409,()=>start(db,c));
  blocked(409,()=>db.update('w',c.id,{version:c.version,sessionId:'different'}));
  const updatedModel={provider:'new-provider',model:'new-model',reasoningEffort:'low'};
  c=db.update('w',c.id,{version:c.version,title:'Updated title',description:'Updated description',executionPrompt:'Updated execution prompt',modelSelection:updatedModel});
  let retry=start(db,c,{retry:true});
  assert.notEqual(retry.execution.id,firstAttempt);
  assert.equal(retry.execution.kind,'rework');
  assert.equal(retry.execution.feedbackId,feedback.id);
  assert.equal(retry.execution.prompt,feedback.text);
  assert.equal(retry.execution.sessionId,'s');
  assert.deepEqual(retry.execution.modelSelection,updatedModel);
  assert.deepEqual(retry.comments,c.comments);
  assert.equal(retry.comments.at(-1).attemptId,firstAttempt);
  blocked(409,()=>db.claimSubmission('w',c.id,firstAttempt));
  retry=claim(db,resolveModel(db,retry,updatedModel));
  retry=phase(db,retry,'canceled');
  const third=start(db,retry,{retry:true});
  assert.notEqual(third.execution.id,retry.execution.id);
  assert.equal(third.execution.prompt,feedback.text);
  assert.deepEqual(third.comments,retry.comments);
  let uncertain=claim(db,resolveModel(db,third,updatedModel));
  uncertain=phase(db,uncertain,'uncertain','No confirmed receipt');
  blocked(409,()=>start(db,uncertain,{retry:true}));
  db.close();
  const restored=open();
  const resumed=resume(restored,restored.list('w')[0]);
  assert.equal(resumed.execution.id,uncertain.execution.id);
  assert.equal(resumed.execution.feedbackId,feedback.id);
  assert.equal(resumed.execution.prompt,feedback.text);
  assert.equal(resumed.execution.sessionId,'s');
  assert.equal(resumed.execution.submittedAt,uncertain.execution.submittedAt);
  assert.deepEqual(resumed.comments,[feedback]);
});

test('rework validates exact payload, states, original session ownership and competing active sessions',t=>{
  const {db,dir}=setup(t);
  const todo=db.create('w',{title:'Not reviewed',sessionId:'s'});
  blocked(409,()=>rework(db,todo,'feedback'));
  const doing=move(db,todo,'doing');
  blocked(409,()=>rework(db,doing,'feedback'));
  let c=move(db,doing,'review');
  for(const feedback of [undefined,null,{},[],false,1,'',' \n\t','x'.repeat(12001),'bad\u0000','\uD800'])
    blocked(400,()=>rework(db,c,feedback));
  for(const key of ['workspace','sessionId','attemptId','kind','prompt','comments','execution','feedbackId','__proto__']){
    blocked(400,()=>db.beginRework('w',c.id,{version:c.version,feedback:'valid',[key]:'spoof'}));
    if(key!=='sessionId') blocked(400,()=>db.update('w',c.id,{version:c.version,[key]:'spoof'}));
  }
  for(const version of [undefined,null,0,'1',2.2])blocked(400,()=>db.beginRework('w',c.id,{version,feedback:'valid'}));
  blocked(404,()=>db.beginRework('other',c.id,{version:c.version,feedback:'valid'}));
  const competitor=legacyLink(dir,start(db,db.create('w',{title:'Legacy shared',sessionId:'old-other'})),'s');
  blocked(409,()=>rework(db,c,'Session busy'));
  assert.deepEqual(db.list('w').find(x=>x.id===c.id),c);
  const canceled=phase(db,competitor,'canceled');
  blocked(409,()=>rework(db,c,'Still shared'));
  db.remove('w',canceled.id,{version:canceled.version});
  const attempt=rework(db,c,'x'.repeat(12000));
  assert.equal(attempt.execution.prompt.length,12000);
  assert.equal(attempt.comments.at(-1).text,attempt.execution.prompt);
});

test('rework preserves old rows and refuses mismatched previous session even for old data; event failure rolls back both feedback and execution',t=>{
  const {db,dir,open}=setup(t);
  let c=finishTask(db,db.create('w',{title:'Atomic feedback',sessionId:'real-session'}));
  c=comment(db,c,'Old comment');
  db.close();
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  let restored;
  try {
    const body=JSON.parse(raw.prepare('SELECT body FROM board_cards WHERE id=?').get(c.id).body);
    body.sessionId='wrong-session'; // defensive fixture for an older or inconsistent row
    raw.prepare('UPDATE board_cards SET body=? WHERE id=?').run(JSON.stringify(body),c.id);
    const before=raw.prepare('SELECT * FROM board_cards ORDER BY id').all();
    const eventsBefore=raw.prepare('SELECT * FROM board_events ORDER BY seq').all();
    restored=open();
    const mismatched=restored.list('w')[0];
    blocked(409,()=>rework(restored,mismatched,'No cross-session feedback'));
    assert.deepEqual(raw.prepare('SELECT * FROM board_cards ORDER BY id').all(),before);
    assert.deepEqual(raw.prepare('SELECT * FROM board_events ORDER BY seq').all(),eventsBefore);
    body.sessionId='real-session';
    raw.prepare('UPDATE board_cards SET body=? WHERE id=?').run(JSON.stringify(body),c.id);
    const corrected=restored.list('w')[0];
    assert.deepEqual(corrected,c);
    raw.exec("CREATE TRIGGER force_rework_rollback BEFORE INSERT ON board_events BEGIN SELECT RAISE(ABORT, 'deliberate audit failure'); END");
    assert.throws(()=>rework(restored,corrected,'Must roll back'),/deliberate audit failure/);
    assert.deepEqual(restored.list('w'),[corrected]);
    assert.deepEqual(raw.prepare('SELECT * FROM board_events ORDER BY seq').all(),eventsBefore);
    raw.exec('DROP TRIGGER force_rework_rollback');
    const retried=rework(restored,corrected,'Now atomic');
    assert.equal(retried.comments.length,corrected.comments.length+1);
    assert.deepEqual(retried.comments[0],corrected.comments[0]);
    assert.equal(retried.execution.prompt,'Now atomic');
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version,2);
  } finally {raw.close();}
});

test('two independent rework clients cannot both persist feedback for the same version',async t=>{
  const {db,dir}=setup(t);
  const card=finishTask(db,db.create('w',{title:'Race',sessionId:'s'}));
  const moduleURL=new URL('../store.mjs',import.meta.url).href;
  const race=feedback=>new Promise((resolve,reject)=>{
    const worker=new Worker(`
      const {workerData:d,parentPort}=require('node:worker_threads');
      (async()=>{
        const {BoardStore}=await import(d.moduleURL);
        const db=new BoardStore(d.dir);
        try {
          const result=db.beginRework('w',d.id,{version:d.version,feedback:d.feedback});
          parentPort.postMessage({status:200,identity:result.execution.id});
        } catch(e) {if(!e.status)throw e;parentPort.postMessage({status:e.status});}
        finally {db.close();}
      })().catch(e=>{throw e;});
    `,{eval:true,workerData:{moduleURL,dir,id:card.id,version:card.version,feedback}});
    let result;
    worker.once('message',value=>result=value);
    worker.once('error',reject);
    worker.once('exit',code=>code===0?resolve(result):reject(Error('Worker code '+code)));
  });
  const results=await Promise.all([race('First feedback'),race('Second feedback')]);
  assert.deepEqual(results.map(row=>row.status).sort(),[200,409]);
  const [winner]=db.list('w');
  assert.equal(winner.version,card.version+1);
  assert.equal(winner.comments.length,1);
  assert.equal(winner.comments[0].text,winner.execution.prompt);
  assert.equal(winner.comments[0].id,winner.execution.feedbackId);
  assert.equal(winner.execution.id,results.find(row=>row.status===200).identity);
  assert.equal(winner.history.length,card.history.length+1);
});

test('legal legacy doing/todo rows with finished attempts remain unchanged and can rework only in original session',t=>{
  const {db,dir,open}=setup(t);
  let legacyDoing=finishTask(db,db.create('w',{title:'Legacy reopened',sessionId:'original-session-a'}));
  legacyDoing=move(db,legacyDoing,'done');
  let legacyTodo=finishTask(db,db.create('w',{title:'Legacy reopened then parked',sessionId:'original-session-b'}));
  legacyTodo=move(db,legacyTodo,'done');
  db.close();
  // Previous versions reopened to doing, and v1.0.5 allowed parking that
  // task in todo. Recreate both legal old rows without passive migration.
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try {
    for(const [original,status] of [[legacyDoing,'doing'],[legacyTodo,'todo']]){
      const old=JSON.parse(raw.prepare('SELECT body FROM board_cards WHERE id=?').get(original.id).body);
      old.status=status;
      old.version++;
      const at=new Date().toISOString();
      old.updatedAt=at;
      raw.prepare('INSERT INTO board_events(card_id,at,text) VALUES(?,?,?)').run(original.id,at,'人工重新打开：已完成 → 进行中');
      if(status==='todo'){
        old.version++;
        raw.prepare('INSERT INTO board_events(card_id,at,text) VALUES(?,?,?)').run(original.id,at,'进行中 → 待办');
      }
      raw.prepare('UPDATE board_cards SET body=? WHERE id=?').run(JSON.stringify(old),original.id);
    }
    const rows=raw.prepare('SELECT * FROM board_cards ORDER BY id').all();
    const events=raw.prepare('SELECT * FROM board_events ORDER BY seq').all();
    const restored=open(), snapshot=restored.list('w');
    const oldDoing=snapshot.find(c=>c.id===legacyDoing.id);
    const oldTodo=snapshot.find(c=>c.id===legacyTodo.id);
    assert.equal(oldDoing.status,'doing');
    assert.equal(oldTodo.status,'todo');
    for(const [old,original] of [[oldDoing,legacyDoing],[oldTodo,legacyTodo]]){
      assert.equal(old.execution.phase,'finished');
      assert.deepEqual(old.execution,original.execution);
      blocked(409,()=>start(restored,old));
      blocked(400,()=>rework(restored,old,'   '));
    }
    assert.deepEqual(raw.prepare('SELECT * FROM board_cards ORDER BY id').all(),rows);
    assert.deepEqual(raw.prepare('SELECT * FROM board_events ORDER BY seq').all(),events);
    blocked(409,()=>move(restored,oldTodo,'doing'));
    // The existing doing row is retained on read. It can now explicitly be
    // parked in todo too, without any dispatch, if the owner chooses to.
    const parked=move(restored,oldDoing,'todo');
    assert.deepEqual(parked.execution,oldDoing.execution);
    blocked(409,()=>move(restored,parked,'doing'));
    for(const old of [parked,oldTodo]){
      const returned=rework(restored,old,' Legacy-only feedback. ');
      assert.equal(returned.status,'doing');
      assert.equal(returned.execution.prompt,' Legacy-only feedback. ');
      assert.equal(returned.execution.sessionId,old.sessionId);
      assert.equal(returned.comments.at(-1).text,' Legacy-only feedback. ');
    }
  } finally {raw.close();}
});

test('v1.0.9 old preparing/uncertain dispatches retain frozen description payload on explicit same-ID recovery; new retry does not',t=>{
  const {db,dir,open}=setup(t);
  const make=(title,sessionId)=>start(db,db.create('w',{
    title,description:'Legacy description from version 1.0.9',executionPrompt:'  Current prompt\n保留换行  ',sessionId,
  }));
  let preparing=make('Old preparing','session-a');
  let uncertain=make('Old uncertain','session-b');
  uncertain=claim(db,resolveModel(db,uncertain));
  uncertain=phase(db,uncertain,'uncertain','No confirmed receipt');
  let failed=make('Old failed','session-c');
  failed=phase(db,failed,'failed','Definite failure');
  let canceled=make('Old canceled','session-d');
  canceled=phase(db,canceled,'canceled','Definite cancellation');
  db.close();

  // Recreate valid previous-version persisted attempts. Their dispatch
  // snapshots contained description. Loading/reading must never change them.
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try {
    const cards=[preparing,uncertain,failed,canceled];
    const oldPayload=new Map();
    for(const card of cards){
      const body=JSON.parse(raw.prepare('SELECT body FROM board_cards WHERE id=?').get(card.id).body);
      body.execution.prompt=[body.title,body.description,body.executionPrompt].join('\n\n');
      oldPayload.set(card.id,body.execution.prompt);
      raw.prepare('UPDATE board_cards SET body=? WHERE id=?').run(JSON.stringify(body),card.id);
    }
    const before=raw.prepare('SELECT * FROM board_cards ORDER BY rowid').all();
    const eventsBefore=raw.prepare('SELECT * FROM board_events ORDER BY seq').all();
    const restored=open(), snapshot=restored.list('w');
    assert.deepEqual(raw.prepare('SELECT * FROM board_cards ORDER BY rowid').all(),before);
    assert.deepEqual(raw.prepare('SELECT * FROM board_events ORDER BY seq').all(),eventsBefore);
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version,2);

    for(const old of [preparing,uncertain]){
      const card=snapshot.find(row=>row.id===old.id);
      assert.equal(card.execution.prompt,oldPayload.get(card.id));
      blocked(409,()=>start(restored,card));
      blocked(409,()=>start(restored,card,{retry:true}));
      let recovered=resume(restored,card);
      assert.equal(recovered.execution.id,old.execution.id);
      assert.equal(recovered.execution.prompt,oldPayload.get(card.id));
      if (!recovered.execution.actualModelSelection) recovered=resolveModel(restored,recovered);
      recovered=claim(restored,recovered);
      assert.equal(recovered.execution.id,old.execution.id);
      assert.equal(recovered.execution.prompt,oldPayload.get(card.id));
      assert.equal(recovered.description,old.description);
      assert.equal(recovered.executionPrompt,old.executionPrompt);
      assert.deepEqual(recovered.history.slice(0,old.history.length),old.history);
    }
    for(const old of [failed,canceled]){
      let card=snapshot.find(row=>row.id===old.id);
      assert.equal(card.execution.prompt,oldPayload.get(card.id));
      card=restored.update('w',card.id,{version:card.version,executionPrompt:'New explicit retry prompt'});
      assert.equal(card.description,old.description);
      const retry=start(restored,card,{retry:true});
      assert.notEqual(retry.execution.id,old.execution.id);
      assert.equal(retry.execution.prompt,old.title+'\n\nNew explicit retry prompt');
      assert.equal(retry.description,old.description);
      assert.ok(!retry.execution.prompt.includes(old.description));
      assert.deepEqual(retry.history.slice(0,old.history.length),old.history);
    }
  } finally {raw.close();}
});

test('explicit completed reopen is a passive standalone move to todo, preserving session, handoff, comments and execution; next execution needs feedback',t=>{
  const {db,open}=setup(t);
  let finished=finishTask(db,db.create('w',{title:'Previously delivered',description:'Retain old description',
    executionPrompt:'Do not resend task prompt',sessionId:'original-session',modelSelection:model}));
  finished=db.recordExecutionSummary('w',finished.id,finished.execution.id,'Prior real output');
  finished=comment(db,finished,'Original human note');
  const done=move(db,finished,'done');
  blocked(409,()=>move(db,done,'doing'));
  blocked(409,()=>move(db,done,'review'));
  blocked(409,()=>db.update('w',done.id,{version:done.version,status:'todo',title:'Not standalone'}));
  blocked(409,()=>start(db,done));
  blocked(409,()=>rework(db,done,'Must reopen before rework'));
  const todo=move(db,done,'todo');
  assert.equal(todo.version,done.version+1);
  assert.equal(todo.history.length,done.history.length+1);
  assert.equal(todo.history.at(-1).text,'人工重新打开：已完成 → 待办');
  assert.deepEqual({...todo,status:done.status,version:done.version,updatedAt:done.updatedAt,history:done.history},done);
  assert.equal(todo.execution.phase,'finished');
  assert.equal(todo.sessionId,'original-session');
  blocked(409,()=>move(db,done,'todo')); // stale replay
  blocked(409,()=>move(db,todo,'doing'));
  blocked(409,()=>start(db,todo));
  blocked(409,()=>start(db,todo,{retry:true}));
  blocked(409,()=>resume(db,todo));
  blocked(400,()=>rework(db,todo,''));
  db.close();
  const restored=open();
  assert.deepEqual(restored.list('w'),[todo]);
  const feedback='  仅修改实际交付的第三项。\n ';
  const active=rework(restored,todo,feedback);
  assert.equal(active.status,'doing');
  assert.equal(active.execution.phase,'preparing');
  assert.equal(active.execution.kind,'rework');
  assert.equal(active.execution.prompt,feedback);
  assert.notEqual(active.execution.id,todo.execution.id);
  assert.equal(active.execution.sessionId,todo.sessionId);
  assert.equal(active.comments.length,todo.comments.length+1);
  assert.deepEqual(active.handoffs,todo.handoffs);
  assert.deepEqual(active.history.slice(0,todo.history.length),todo.history);
});

test('review checkbox ticks are versioned, durable and independent of actual execution; approval only after all saved items checked', t=>{
  const {db,open}=setup(t);
  const created=db.create('w',{
    title:'Validate delivery',description:'Keep old description',executionPrompt:'Actual task prompt',
    sessionId:'review-session',modelSelection:model,
    checklist:[{text:' 第一项：检查实际输出 ',done:false},{text:'第二项：核对配置',done:false},{text:'第三项：测试回归',done:false}],
  });
  const initial=[{text:'第一项：检查实际输出',done:false},{text:'第二项：核对配置',done:false},{text:'第三项：测试回归',done:false}];
  assert.deepEqual(created.checklist,initial);
  const tick=(store,card,index,done)=>store.update('w',card.id,{
    version:card.version,checklist:card.checklist.map((item,i)=>({...item,done:i===index?done:item.done})),
  });
  let running=start(db,created);
  running=claim(db,resolveModel(db,running));
  running=recordTurn(db,running,47);
  assert.deepEqual(running.checklist,initial);
  blocked(409,()=>tick(db,running,0,true)); // no ticking inside active execution
  const review=phase(db,running,'finished');
  assert.equal(review.status,'review');
  assert.deepEqual(review.checklist,initial);
  const frozenExecution=structuredClone(review.execution);
  // A late official handoff is a real concurrent change to the review card;
  // the old detail snapshot must not overwrite it while ticking a box.
  const peer=open();
  const delivered=peer.recordExecutionSummary('w',review.id,review.execution.id,'Verified output from actual turn 47');
  blocked(409,()=>tick(db,review,0,true));
  const first=tick(db,delivered,0,true);
  assert.equal(first.version,delivered.version+1);
  assert.deepEqual(first.checklist,[{...initial[0],done:true},initial[1],initial[2]]);
  assert.equal(first.status,'review');
  assert.equal(first.history.at(-1).text,'更新验收清单（1/3）');
  assert.deepEqual(first.history.slice(0,-1),delivered.history);
  assert.deepEqual(first.execution,frozenExecution);
  assert.deepEqual(first.handoffs,delivered.handoffs);
  assert.equal(first.sessionId,review.sessionId);
  blocked(409,()=>tick(peer,delivered,1,true)); // stale simultaneous tick
  blocked(404,()=>db.update('other',first.id,{version:first.version,checklist:first.checklist}));
  blocked(409,()=>move(peer,first,'done'));
  blocked(409,()=>db.update('w',first.id,{version:first.version,status:'done',
    checklist:first.checklist.map(item=>({...item,done:true}))})); // cannot tick and approve in same write
  assert.deepEqual(db.list('w'),[first]);
  db.close();
  peer.close();
  const restored=open();
  assert.deepEqual(restored.list('w'),[first]); // partial state persisted across restart

  const second=tick(restored,first,2,true);
  assert.deepEqual(second.checklist.map(item=>item.done),[true,false,true]);
  assert.equal(second.history.at(-1).text,'更新验收清单（2/3）');
  assert.deepEqual(second.history.slice(0,-1),first.history);
  blocked(409,()=>move(restored,second,'done'));
  let all=tick(restored,second,1,true);
  assert.deepEqual(all.checklist,initial.map(item=>({...item,done:true})));
  assert.equal(all.history.at(-1).text,'更新验收清单（3/3）');
  assert.equal(all.status,'review');
  const unchecked=tick(restored,all,1,false); // changing mind persists too
  assert.deepEqual(unchecked.checklist.map(item=>item.done),[true,false,true]);
  assert.equal(unchecked.history.at(-1).text,'更新验收清单（2/3）');
  blocked(409,()=>move(restored,unchecked,'done'));
  all=tick(restored,unchecked,1,true);
  assert.deepEqual(all.checklist,initial.map(item=>({...item,done:true})));
  assert.deepEqual(tick(restored,all,1,true),all); // true no-op does not create history/version
  for(const key of ['execution','sessionId','handoffs','comments','title','description','executionPrompt','modelSelection','createdAt'])
    assert.deepEqual(all[key],delivered[key],key);
  restored.close();
  const finalReader=open();
  assert.deepEqual(finalReader.list('w'),[all]); // complete ticks persisted before approval

  const done=move(finalReader,all,'done');
  assert.equal(done.status,'done');
  assert.equal(done.version,all.version+1);
  assert.deepEqual(done.checklist,all.checklist);
  assert.deepEqual(done.execution,frozenExecution);
  assert.equal(done.sessionId,review.sessionId);
  assert.deepEqual(done.handoffs,delivered.handoffs);
  assert.deepEqual(done.history.slice(0,-1),all.history);
  assert.equal(done.history.at(-1).text,'人工验收通过：待验收 → 已完成');
  blocked(409,()=>tick(finalReader,done,0,false)); // completed detail cannot mutate checklist
  finalReader.close();
  assert.deepEqual(open().list('w'),[done]);
});

test('an empty review checklist does not invent mandatory criteria',t=>{
  const {db}=setup(t);
  let c=finishTask(db,db.create('w',{title:'No required criteria',sessionId:'s'}));
  assert.deepEqual(c.checklist,[]);
  assert.equal(c.status,'review');
  c=move(db,c,'done');
  assert.equal(c.status,'done');
  assert.deepEqual(c.checklist,[]);
});

test('new task starts with all criteria unchecked, including legacy creates supplying done=true',t=>{
  const {db,open}=setup(t);
  const supplied=[{text:' 第一项 ',done:true},{text:'第二项',done:false},{text:'第三项',done:true}];
  const oldInput=structuredClone(supplied);
  const c=db.create('w',{title:'New task',sessionId:'s',checklist:supplied});
  const unchecked=[{text:'第一项',done:false},{text:'第二项',done:false},{text:'第三项',done:false}];
  assert.deepEqual(c.checklist,unchecked);
  assert.deepEqual(supplied,oldInput); // validation/normalization never mutates caller data
  assert.equal(c.priority,'normal'); // current UI omits the old compatibility field
  assert.equal(c.execution,null);
  assert.equal(c.history.length,1);
  db.close();
  const restored=open();
  assert.deepEqual(restored.list('w'),[c]);
  let r=finishTask(restored,c);
  assert.equal(r.status,'review');
  assert.deepEqual(r.checklist,unchecked);
  blocked(409,()=>move(restored,r,'done'));
  r=restored.update('w',r.id,{version:r.version,checklist:r.checklist.map(item=>({...item,done:true}))});
  assert.equal(move(restored,r,'done').status,'done');
});

test('priority is a legacy compatibility field only; insertion order never depends on it and new-style edits preserve old values',t=>{
  const {db,open}=setup(t);
  const first=db.create('w',{title:'Old low',priority:'low'});
  const second=db.create('w',{title:'Old high',priority:'high'});
  const third=db.create('w',{title:'New default'});
  const fourth=db.create('w',{title:'Newest low',priority:'low'});
  const elsewhere=db.create('other',{title:'Other project high',priority:'high'});
  assert.deepEqual(db.list('w').map(c=>c.id),[fourth.id,third.id,second.id,first.id]);
  assert.deepEqual(db.listAll().map(c=>c.id),[elsewhere.id,fourth.id,third.id,second.id,first.id]);
  assert.equal(third.priority,'normal');
  // Current UI never includes priority, so saving title/prompt/checklist does
  // not overwrite a previous version's stored value.
  const edited=db.update('w',second.id,{version:second.version,title:'Edited old high',
    executionPrompt:'Task text',checklist:[{text:'New unchecked criterion',done:false}]});
  assert.equal(edited.priority,'high');
  assert.ok(!edited.history.at(-1).text.includes('优先级'));
  // Deliberate legacy owner API writes remain valid, but cannot reorder.
  const explicitLegacy=db.update('w',first.id,{version:first.version,priority:'high'});
  assert.equal(explicitLegacy.priority,'high');
  assert.deepEqual(db.list('w').map(c=>c.id),[fourth.id,third.id,second.id,first.id]);
  assert.deepEqual(db.listAll().map(c=>c.id),[elsewhere.id,fourth.id,third.id,second.id,first.id]);
  db.close();
  const saved=open().list('w');
  assert.deepEqual(saved,[fourth,third,edited,explicitLegacy]);
});

test('existing checked rows and priority stay on disk unchanged; editor-style PATCH preserves existing row flags and leaves added criteria unchecked',t=>{
  const {db,dir,open}=setup(t);
  const draft=db.create('w',{title:'Previous release task',priority:'high',sessionId:'existing-session',
    checklist:[{text:'Already reviewed',done:false},{text:'Not yet reviewed',done:false}]});
  db.close();
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try {
    const old=JSON.parse(raw.prepare('SELECT body FROM board_cards WHERE id=?').get(draft.id).body);
    old.checklist[0].done=true; // legal historical row from pre-v1.0.14
    raw.prepare('UPDATE board_cards SET body=? WHERE id=?').run(JSON.stringify(old),draft.id);
    const cardsBefore=raw.prepare('SELECT * FROM board_cards ORDER BY rowid').all();
    const eventsBefore=raw.prepare('SELECT * FROM board_events ORDER BY seq').all();
    const restored=open();
    const [legacy]=restored.list('w');
    assert.deepEqual(legacy.checklist,[{text:'Already reviewed',done:true},{text:'Not yet reviewed',done:false}]);
    assert.equal(legacy.priority,'high');
    assert.deepEqual(raw.prepare('SELECT * FROM board_cards ORDER BY rowid').all(),cardsBefore);
    assert.deepEqual(raw.prepare('SELECT * FROM board_events ORDER BY seq').all(),eventsBefore);
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version,2);
    // This mirrors the new text-only editor: row identity carries the old
    // flag even if its text is amended, and newly appended rows are false.
    const edited=restored.update('w',legacy.id,{version:legacy.version,title:'Updated title',
      checklist:[{...legacy.checklist[0],text:'Already reviewed - revised text'},
                 legacy.checklist[1],{text:'New criterion',done:false}]});
    assert.deepEqual(edited.checklist,[{text:'Already reviewed - revised text',done:true},
      {text:'Not yet reviewed',done:false},{text:'New criterion',done:false}]);
    assert.equal(edited.priority,'high');
    assert.equal(edited.history.at(-1).text,'修改了标题；更新验收清单（1/3）');
    const review=finishTask(restored,edited);
    assert.deepEqual(review.checklist,edited.checklist);
    blocked(409,()=>move(restored,review,'done'));
    restored.close();
    const persisted=open().list('w')[0];
    assert.deepEqual(persisted,review);
  } finally {raw.close();}
});

test('change subscribers see one committed invalidation per real mutation, no read/noop/stale/duplicate event; listeners may safely read revision',t=>{
  const {db}=setup(t);
  const seen=[];
  const unsubscribe=db.subscribeChanges(()=>seen.push(db.revisionRows()));
  const unthrow=db.subscribeChanges(()=>{throw new Error('subscriber failed');});
  assert.throws(()=>db.subscribeChanges(1),TypeError);
  const write=fn=>{
    const before=seen.length;
    const result=fn();
    assert.equal(seen.length,before+1);
    assert.deepEqual(seen.at(-1),db.revisionRows()); // callback observed committed row(s)
    return result;
  };
  const quiet=fn=>{
    const before=seen.length;
    const result=fn();
    assert.equal(seen.length,before);
    return result;
  };
  assert.deepEqual(quiet(()=>db.revisionRows()),[]);
  assert.deepEqual(quiet(()=>db.pendingExecutions()),[]);
  let c=write(()=>db.create('w',{title:'Invalidation',sessionId:'s'}));
  assert.deepEqual(seen[0],[['w',c.id,1]]);
  quiet(()=>db.list('w'));
  quiet(()=>db.listAll());
  quiet(()=>db.update('w',c.id,{version:c.version,title:c.title}));
  quiet(()=>blocked(409,()=>db.update('w',c.id,{version:c.version+1,title:'stale'})));
  quiet(()=>blocked(400,()=>db.update('w',c.id,{version:c.version,unknown:true})));
  c=write(()=>db.update('w',c.id,{version:c.version,title:'Changed'}));
  c=write(()=>start(db,c));
  c=write(()=>resolveModel(db,c));
  quiet(()=>resolveModel(db,c)); // same resolved route
  c=write(()=>claim(db,c));
  quiet(()=>blocked(409,()=>claim(db,c)));
  c=write(()=>recordTurn(db,c,48));
  quiet(()=>recordTurn(db,c,48));
  quiet(()=>phase(db,c,'running'));
  c=write(()=>phase(db,c,'finished'));
  quiet(()=>phase(db,c,'finished'));
  c=write(()=>db.recordExecutionSummary('w',c.id,c.execution.id,'Official output'));
  quiet(()=>db.recordExecutionSummary('w',c.id,c.execution.id,'Official output'));
  c=write(()=>move(db,c,'done'));
  write(()=>db.remove('w',c.id,{version:c.version}));
  assert.deepEqual(seen.at(-1),[]);
  quiet(()=>blocked(404,()=>db.remove('w',c.id,{version:c.version})));
  unsubscribe();
  unsubscribe(); // idempotent
  quiet(()=>db.create('w',{title:'No listener after cleanup'}));
  unthrow();
  db.close();
  assert.throws(()=>db.subscribeChanges(()=>{}),/已关闭/);
  unsubscribe();
});

test('rolled-back audit insert or failed delete never publishes a change or alters revision',t=>{
  const {db,dir}=setup(t);
  const c=db.create('w',{title:'Rollback guard'});
  const rows=db.revisionRows();
  const snapshot=db.listAll();
  const seen=[];
  db.subscribeChanges(()=>seen.push(db.revisionRows()));
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try {
    raw.exec("CREATE TRIGGER rollback_audit BEFORE INSERT ON board_events BEGIN SELECT RAISE(ABORT,'test audit rollback'); END");
    assert.throws(()=>db.update('w',c.id,{version:c.version,title:'Must roll back'}),/test audit rollback/);
    assert.throws(()=>db.create('w',{title:'Must not insert'}),/test audit rollback/);
    assert.deepEqual(seen,[]);
    assert.deepEqual(db.revisionRows(),rows);
    assert.deepEqual(db.listAll(),snapshot);
    raw.exec('DROP TRIGGER rollback_audit');
    raw.exec("CREATE TRIGGER rollback_delete BEFORE DELETE ON board_cards BEGIN SELECT RAISE(ABORT,'test delete rollback'); END");
    assert.throws(()=>db.remove('w',c.id,{version:c.version}),/test delete rollback/);
    assert.deepEqual(seen,[]);
    assert.deepEqual(db.revisionRows(),rows);
    assert.deepEqual(db.listAll(),snapshot);
    raw.exec('DROP TRIGGER rollback_delete');
    const updated=db.update('w',c.id,{version:c.version,title:'Committed'});
    assert.deepEqual(seen,[[['w',updated.id,updated.version]]]);
    db.remove('w',updated.id,{version:updated.version});
    assert.deepEqual(seen,[[['w',updated.id,updated.version]],[]]);
  } finally {raw.close();}
});

test('lightweight revision rows reflect committed independent SQLite changes and ordering without local listener notification',t=>{
  const {db,dir,open}=setup(t);
  const one=db.create('w',{title:'Old',sessionId:'s'});
  const two=db.create('other',{title:'Other workspace'});
  const three=db.create('w',{title:'Newest, not priority sorted'});
  const initial=[['w',three.id,1],['other',two.id,1],['w',one.id,1]];
  assert.deepEqual(db.revisionRows(),initial);
  assert.deepEqual(db.revisionRows('w'),[initial[0],initial[2]]);
  assert.deepEqual(db.revisionRows('missing'),[]);
  blocked(400,()=>db.revisionRows(''));
  let localNotifications=0;
  const unsubscribe=db.subscribeChanges(()=>localNotifications++);
  const external=open();
  const edited=external.update('w',one.id,{version:one.version,title:'External committed edit'});
  assert.equal(localNotifications,0);
  assert.deepEqual(db.revisionRows(),[initial[0],initial[1],['w',edited.id,edited.version]]);
  external.remove('other',two.id,{version:two.version});
  assert.equal(localNotifications,0);
  assert.deepEqual(db.revisionRows(),[initial[0],['w',edited.id,edited.version]]);
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try {
    const before=db.revisionRows();
    raw.exec('BEGIN IMMEDIATE');
    const body=JSON.parse(raw.prepare('SELECT body FROM board_cards WHERE id=?').get(three.id).body);
    body.title='Externally committed later';
    body.version++;
    raw.prepare('UPDATE board_cards SET body=? WHERE id=?').run(JSON.stringify(body),three.id);
    assert.deepEqual(db.revisionRows(),before); // WAL read cannot see uncommitted version
    raw.exec('COMMIT');
    assert.deepEqual(db.revisionRows(),[['w',three.id,body.version],['w',edited.id,edited.version]]);
    assert.equal(localNotifications,0); // periodic revision detection compensates for external writers
  } finally {raw.close();unsubscribe();}
});

test('pending execution scan excludes inactive/terminal/legacy rows and never loads audit histories',t=>{
  const {db}=setup(t);
  const terminalStatuses=['finished','failed','canceled'];
  const finished=finishTask(db,db.create('w',{title:'Finished',sessionId:'finished-s'}));
  assert.equal(finished.execution.phase,'finished');
  for(const status of terminalStatuses.slice(1)){
    let c=start(db,db.create('w',{title:'Terminal '+status,sessionId:status+'-s'}));
    c=phase(db,c,status);
    assert.equal(c.execution.phase,status);
  }
  move(db,db.create('w',{title:'Legacy in progress'}),'doing');
  db.create('w',{title:'Ordinary todo'});
  let preparing=start(db,db.create('w',{title:'preparing',sessionId:'prep-s'}));
  let submitted=start(db,db.create('w',{title:'submitted',sessionId:'submit-s'}));
  submitted=claim(db,resolveModel(db,submitted));
  let running=start(db,db.create('w',{title:'running',sessionId:'run-s'}));
  running=recordTurn(db,claim(db,resolveModel(db,running)),50);
  let waiting=start(db,db.create('w',{title:'waiting',sessionId:'wait-s'}));
  waiting=recordTurn(db,claim(db,resolveModel(db,waiting)),51);
  waiting=phase(db,waiting,'waiting');
  let uncertain=start(db,db.create('w',{title:'uncertain',sessionId:'uncertain-s'}));
  uncertain=phase(db,uncertain,'uncertain');
  const other=db.create('other',{title:'Other pending',sessionId:'other-s'});
  const otherActive=db.beginExecution('other',other.id,{version:other.version});
  const expected=[otherActive,uncertain,waiting,running,submitted,preparing];
  const pending=db.pendingExecutions();
  assert.deepEqual(pending.map(c=>c.id),expected.map(c=>c.id));
  for(let i=0;i<expected.length;i++){
    const {history,...body}=expected[i];
    assert.deepEqual(pending[i],{...body,workspaceId:i===0?'other':'w'});
    assert.equal(Object.hasOwn(pending[i],'history'),false);
  }
  assert.deepEqual(db.pendingExecutions('w'),pending.slice(1));
  assert.deepEqual(db.pendingExecutions('other'),pending.slice(0,1));
  assert.deepEqual(db.pendingExecutions('missing'),[]);
  blocked(400,()=>db.pendingExecutions(''));
  pending[0].execution.prompt='snapshot mutation';
  assert.equal(db.pendingExecutions('other')[0].execution.prompt,otherActive.execution.prompt);
});

// v1.0.17 compatibility fixtures. These reproduce its exact persisted
// reservation/card shape without keeping any retired deletion entry point in
// the current implementation. No official session operation is involved here.
function seedLegacyDeletion(dir,card,{workspace='w',phase='pending',sessionCreatedAt=1234,generation=1}={}){
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try {
    const now='2026-11-02T03:04:05.678Z';
    const deletion={id:'reservation-'+card.id,workerId:'worker-'+card.id,generation,phase,
      deleteSession:true,sessionId:card.sessionId,sessionCreatedAt,createdAt:now,updatedAt:now};
    if(phase!=='pending') deletion.error='已核验的历史错误摘要';
    const {history,...body}=card;
    const fixture={...body,deletion,version:card.version+1,updatedAt:now};
    raw.exec('BEGIN IMMEDIATE');
    if(phase!=='failed') raw.prepare(`
      INSERT INTO board_session_deletions(session_id,workspace,card_id,reservation_id,worker_id,
        session_created_at,generation,state,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(card.sessionId,workspace,card.id,deletion.id,deletion.workerId,
        sessionCreatedAt,generation,phase,now,now);
    raw.prepare('UPDATE board_cards SET body=? WHERE workspace=? AND id=?').run(JSON.stringify(fixture),workspace,card.id);
    const event=phase==='pending'?'已登记删除任务及原关联会话，等待官方核验':
      phase==='uncertain'?'关联会话删除结果待核验；任务保留':'删除预检查失败；未删除任务或会话';
    raw.prepare('INSERT INTO board_events(card_id,at,text) VALUES (?,?,?)').run(card.id,now,event);
    raw.exec('COMMIT');
    return {...fixture,history:[...history,{at:now,text:event}]};
  } finally {raw.close();}
}
const reservationRows=raw=>raw.prepare('SELECT * FROM board_session_deletions ORDER BY session_id').all();
const abandonmentRows=raw=>raw.prepare('SELECT * FROM board_session_deletion_abandonments ORDER BY session_id').all();

test('only explicit versioned task deletion exists; linked/shared and unlinked tasks delete without touching session records',t=>{
  const {db,dir,open}=setup(t);
  let a=db.create('w',{title:'Linked task A'});
  let b=db.create('other',{title:'Linked task B',sessionId:'shared'});
  b=db.beginExecution('other',b.id,{version:b.version});
  b=db.recordExecutionModel('other',b.id,b.execution.id,model);
  b=db.claimSubmission('other',b.id,b.execution.id);
  b=db.recordExecutionTurn('other',b.id,b.execution.id,61);
  b=db.setExecutionPhase('other',b.id,b.execution.id,'finished');
  // A historical handoff is equally unaffected.
  b=db.recordExecutionSummary('other',b.id,b.execution.id,'Original verified result');
  a=legacyLink(dir,a,'shared');
  const unlinked=db.create('w',{title:'Unlinked'});
  for(const name of ['reserveDeletion','finishDeletion','failDeletion','assertDeletionWorker'])
    assert.equal(typeof db[name],'undefined',name+' is not a current store capability');
  for(const extra of [{deleteSession:true},{deleteSession:false},{sessionId:a.sessionId},{sessionCreatedAt:1234}])
    blocked(400,()=>db.remove('w',a.id,{version:a.version,...extra}));
  blocked(409,()=>db.remove('w',a.id,{version:a.version+1}));
  blocked(404,()=>db.remove('other',a.id,{version:a.version}));
  assert.deepEqual(db.remove('w',a.id,{version:a.version}),{});
  assert.deepEqual(db.remove('w',unlinked.id,{version:unlinked.version}),{});
  assert.deepEqual(db.list('other'),[b]);
  blocked(409,()=>db.create('w',{title:'Still owned by B',sessionId:'shared'}));
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try {
    assert.deepEqual(reservationRows(raw),[]);
    assert.deepEqual(abandonmentRows(raw),[]);
  } finally {raw.close();}
  db.close();
  const restored=open();
  assert.deepEqual(restored.list('other'),[b]);
  restored.remove('other',b.id,{version:b.version});
  assert.equal(restored.create('w',{title:'Still no retirement',sessionId:'shared'}).sessionId,'shared');
});

test('task deletion still blocks every active/uncertain and unresolved legacy doing task, permits definite terminal doing',t=>{
  const {db}=setup(t);
  let current=start(db,db.create('w',{title:'Active task',sessionId:'active-s'}));
  for(const phaseName of ['preparing','submitted','running','waiting','uncertain']){
    assert.equal(current.execution.phase,phaseName);
    blocked(409,()=>db.remove('w',current.id,{version:current.version}));
    if(phaseName==='preparing') current=claim(db,resolveModel(db,current));
    if(phaseName==='submitted') current=recordTurn(db,current,55);
    if(phaseName==='running') current=phase(db,current,'waiting');
    if(phaseName==='waiting') current=phase(db,current,'uncertain');
  }
  let legacy=move(db,db.create('w',{title:'Legacy unresolved',sessionId:'legacy-s'}),'doing');
  blocked(409,()=>db.remove('w',legacy.id,{version:legacy.version}));
  legacy=move(db,legacy,'todo');
  assert.deepEqual(db.remove('w',legacy.id,{version:legacy.version}),{});
  for(const terminal of ['failed','canceled']){
    let task=start(db,db.create('w',{title:terminal,sessionId:'s-'+terminal}));
    task=phase(db,task,terminal);
    assert.deepEqual(db.remove('w',task.id,{version:task.version}),{});
  }
  assert.deepEqual(db.list('w'),[current]);
});

test('actual v2 body shape remains intact, old pending/uncertain stay frozen until versioned task-only removal, original reservation and retirement facts survive',t=>{
  const {db,dir,open}=setup(t);
  let target=finishTask(db,db.create('w',{title:'Official completed task',sessionId:'exact-s'}),65);
  target=db.recordExecutionSummary('w',target.id,target.execution.id,'Prior verified result');
  target=comment(db,target,'Prior human comment');
  const pending=seedLegacyDeletion(dir,target);
  const uncertain=seedLegacyDeletion(dir,db.create('other',{title:'Prior unknown deletion',sessionId:'unknown-s'}),
    {workspace:'other',phase:'uncertain',sessionCreatedAt:null,generation:3});
  const failed=seedLegacyDeletion(dir,db.create('w',{title:'Prior preflight refusal',sessionId:'failed-s'}),{phase:'failed'});
  let unrelated=finishTask(db,db.create('w',{title:'Unrelated retained task',sessionId:'preserved-s'}),66);
  unrelated=db.recordExecutionSummary('w',unrelated.id,unrelated.execution.id,'Verified retained output');
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try {
    raw.prepare(`
      INSERT INTO board_session_deletions(session_id,workspace,card_id,reservation_id,worker_id,
        session_created_at,generation,state,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run('retired-s','w','already-removed-card','historical-reservation',
        'historical-worker',5678,1,'retired',target.createdAt,target.updatedAt);
    const originals=reservationRows(raw);
    assert.deepEqual(abandonmentRows(raw),[]);
    const beforeCards=raw.prepare('SELECT * FROM board_cards ORDER BY rowid').all();
    const beforeEvents=raw.prepare('SELECT * FROM board_events ORDER BY seq').all();
    db.close();
    raw.exec('DROP TABLE board_session_deletion_abandonments'); // old schema v2 on disk
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version,2);
    const upgraded=open();
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version,2);
    assert.deepEqual(raw.prepare('SELECT * FROM board_cards ORDER BY rowid').all(),beforeCards);
    assert.deepEqual(raw.prepare('SELECT * FROM board_events ORDER BY seq').all(),beforeEvents);
    assert.deepEqual(reservationRows(raw),originals);
    assert.deepEqual(abandonmentRows(raw),[]);
    assert.deepEqual(upgraded.list('w'),[unrelated,failed,pending]);
    assert.deepEqual(upgraded.list('other'),[uncertain]);
    assert.deepEqual(upgraded.pendingExecutions(),[]);
    const notifications=[];
    upgraded.subscribeChanges(()=>notifications.push(upgraded.revisionRows()));
    const attempt=target.execution.id;
    for(const fn of [
      ()=>upgraded.update('w',pending.id,{version:pending.version,title:'freeze'}),
      ()=>upgraded.update('w',pending.id,{version:pending.version,status:'done'}),
      ()=>upgraded.update('w',pending.id,{version:pending.version,checklist:[]}),
      ()=>upgraded.update('w',pending.id,{version:pending.version,priority:'low'}),
      ()=>upgraded.beginExecution('w',pending.id,{version:pending.version}),
      ()=>upgraded.beginRework('w',pending.id,{version:pending.version,feedback:'freeze'}),
      ()=>upgraded.resumeExecution('w',pending.id,{version:pending.version}),
      ()=>upgraded.bindExecution('w',pending.id,attempt,'exact-s'),
      ()=>upgraded.recordExecutionModel('w',pending.id,attempt,model),
      ()=>upgraded.claimSubmission('w',pending.id,attempt),
      ()=>upgraded.recordExecutionTurn('w',pending.id,attempt,65),
      ()=>upgraded.setExecutionPhase('w',pending.id,attempt,'finished'),
      ()=>upgraded.recordExecutionSummary('w',pending.id,attempt,'Prior verified result'),
      ()=>upgraded.addComment('w',pending.id,{version:pending.version,text:'freeze'}),
      ()=>upgraded.setIntervention('w',pending.id,{version:pending.version,mode:'required'}),
      ()=>upgraded.submitForReview('w',pending.id,{version:pending.version,note:'freeze'}),
      ()=>upgraded.update('other',uncertain.id,{version:uncertain.version,title:'freeze'}),
      ()=>upgraded.remove('w',pending.id,{version:target.version}), // stale prior version
    ])blocked(409,fn);
    blocked(404,()=>upgraded.remove('other',pending.id,{version:pending.version}));
    blocked(400,()=>upgraded.remove('w',pending.id,{version:pending.version,deleteSession:true}));
    for(const id of ['exact-s','unknown-s','retired-s'])
      blocked(409,()=>upgraded.create('elsewhere',{title:'Unsafe old binding',sessionId:id}));
    assert.deepEqual(notifications,[]);
    assert.deepEqual(abandonmentRows(raw),[]);
    // A prior pre-call failure had no pending reservation; that task does not
    // create an abandonment record and its session is not treated as retired.
    assert.deepEqual(upgraded.remove('w',failed.id,{version:failed.version}),{});
    assert.equal(upgraded.create('w',{title:'Known prior preflight failed',sessionId:'failed-s'}).sessionId,'failed-s');
    assert.deepEqual(upgraded.remove('w',pending.id,{version:pending.version}),{});
    assert.deepEqual(upgraded.remove('other',uncertain.id,{version:uncertain.version}),{});
    assert.equal(notifications.length,4);
    blocked(404,()=>upgraded.remove('w',pending.id,{version:pending.version}));
    const abandoned=abandonmentRows(raw);
    assert.equal(abandoned.length,2);
    for(const [row,old,workspace] of [[abandoned[0],pending,'w'],[abandoned[1],uncertain,'other']]){
      assert.equal(row.session_id,old.sessionId);
      assert.equal(row.workspace,workspace);
      assert.equal(row.card_id,old.id);
      assert.equal(row.reservation_id,old.deletion.id);
      assert.equal(row.previous_error,old.deletion.error??null);
      assert.ok(Number.isFinite(Date.parse(row.abandoned_at)));
      assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM board_events WHERE card_id=?').get(old.id).count,0);
    }
    assert.deepEqual(reservationRows(raw),originals); // no false retirement or identity changes
    assert.deepEqual(upgraded.list('other'),[]);
    assert.deepEqual(upgraded.list('w').find(card=>card.id===unrelated.id),unrelated);
    upgraded.close();
    const restored=open();
    assert.deepEqual(abandonmentRows(raw),abandoned);
    assert.deepEqual(reservationRows(raw),originals);
    for(const id of ['exact-s','unknown-s','retired-s'])
      blocked(409,()=>restored.create('w',{title:'Old ID remains guarded',sessionId:id}));
    let candidate=restored.create('other',{title:'Candidate'});
    blocked(409,()=>restored.update('other',candidate.id,{version:candidate.version,sessionId:'exact-s'}));
    candidate=restored.beginExecution('other',candidate.id,{version:candidate.version});
    blocked(409,()=>restored.bindExecution('other',candidate.id,candidate.execution.id,'unknown-s'));
    assert.deepEqual(restored.list('w').find(card=>card.id===unrelated.id),unrelated);
  } finally {raw.close();}
});

test('legacy abandonment and task deletion commit atomically; rejection preserves task, audit, reservation and invalidation state',t=>{
  const {db,dir}=setup(t);
  const target=seedLegacyDeletion(dir,db.create('w',{title:'Atomic old deletion',sessionId:'s'}));
  const other=seedLegacyDeletion(dir,db.create('other',{title:'Other reserved task',sessionId:'other-s'}),
    {workspace:'other',phase:'uncertain'});
  const seen=[];
  db.subscribeChanges(()=>seen.push(db.revisionRows()));
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try {
    const originals=reservationRows(raw);
    raw.exec("CREATE TRIGGER abandon_rollback BEFORE INSERT ON board_session_deletion_abandonments BEGIN SELECT RAISE(ABORT,'abandon rollback'); END");
    assert.throws(()=>db.remove('w',target.id,{version:target.version}),/abandon rollback/);
    assert.deepEqual(abandonmentRows(raw),[]);
    assert.deepEqual(reservationRows(raw),originals);
    assert.deepEqual(db.list('w'),[target]);
    assert.deepEqual(seen,[]);
    raw.exec('DROP TRIGGER abandon_rollback');
    raw.exec("CREATE TRIGGER delete_rollback BEFORE DELETE ON board_cards BEGIN SELECT RAISE(ABORT,'delete rollback'); END");
    assert.throws(()=>db.remove('w',target.id,{version:target.version}),/delete rollback/);
    assert.deepEqual(abandonmentRows(raw),[]);
    assert.deepEqual(reservationRows(raw),originals);
    assert.deepEqual(db.list('w'),[target]);
    assert.deepEqual(seen,[]);
    raw.exec('DROP TRIGGER delete_rollback');
    // A mismatched legacy record is never reassigned to another task or abandoned.
    raw.prepare('UPDATE board_session_deletions SET worker_id=? WHERE session_id=?').run('wrong-worker','s');
    blocked(409,()=>db.remove('w',target.id,{version:target.version}));
    assert.deepEqual(abandonmentRows(raw),[]);
    assert.deepEqual(db.list('w'),[target]);
    raw.prepare('UPDATE board_session_deletions SET worker_id=? WHERE session_id=?').run(target.deletion.workerId,'s');
    assert.deepEqual(db.remove('w',target.id,{version:target.version}),{});
    assert.deepEqual(reservationRows(raw),originals);
    assert.equal(abandonmentRows(raw).length,1);
    assert.equal(abandonmentRows(raw)[0].card_id,target.id);
    assert.deepEqual(seen,[[['other',other.id,other.version]]]);
    assert.deepEqual(db.list('other'),[other]);
  } finally {raw.close();}
});

test('even an old malformed pending record cannot allow deletion of an active or unresolved legacy doing task',t=>{
  const {db,dir}=setup(t);
  const active=start(db,db.create('w',{title:'Active with invalid historic reservation',sessionId:'a'}));
  const pendingActive=seedLegacyDeletion(dir,active);
  const legacy=move(db,db.create('w',{title:'Unresolved with invalid historic reservation',sessionId:'b'}),'doing');
  const pendingLegacy=seedLegacyDeletion(dir,legacy,{phase:'uncertain'});
  for(const task of [pendingActive,pendingLegacy])blocked(409,()=>db.remove('w',task.id,{version:task.version}));
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try {
    assert.deepEqual(abandonmentRows(raw),[]);
    assert.equal(reservationRows(raw).length,2);
    assert.deepEqual(db.list('w'),[pendingLegacy,pendingActive]);
  } finally {raw.close();}
});

test('v1 migration remains additive v2 and downgrade to old schema reader is refused',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'dsh-v1-migration-'));
  const {BoardStore:LegacyStore}=await import('./fixtures/v1.0.1/store.mjs');
  let legacy,newer,raw;
  t.after(()=>{newer?.close();legacy?.close();raw?.close();rmSync(dir,{recursive:true,force:true});});
  legacy=new LegacyStore(dir);
  const old=legacy.create('w',{title:'Legacy task still stored',sessionId:'old-s',priority:'high'});
  legacy.close();
  raw=new DatabaseSync(join(dir,'board.sqlite'));
  const before=raw.prepare('SELECT * FROM board_cards ORDER BY rowid').all();
  const events=raw.prepare('SELECT * FROM board_events ORDER BY seq').all();
  assert.equal(raw.prepare('PRAGMA user_version').get().user_version,1);
  newer=new BoardStore(dir);
  assert.equal(raw.prepare('PRAGMA user_version').get().user_version,2);
  assert.deepEqual(raw.prepare('SELECT * FROM board_cards ORDER BY rowid').all(),before);
  assert.deepEqual(raw.prepare('SELECT * FROM board_events ORDER BY seq').all(),events);
  assert.equal(newer.list('w')[0].deletion,null);
  assert.equal(newer.list('w')[0].title,old.title);
  assert.deepEqual(reservationRows(raw),[]);
  assert.deepEqual(abandonmentRows(raw),[]);
  newer.close();
  assert.throws(()=>new LegacyStore(dir),/需要更新版本/);
  newer=new BoardStore(dir);
  assert.equal(newer.list('w')[0].title,old.title);
});

test('concurrent independent task-only deletion attempts on the same old reservation produce exactly one committed abandonment',async t=>{
  const {db,dir}=setup(t);
  const target=seedLegacyDeletion(dir,db.create('w',{title:'Race old intent',sessionId:'race-s'}));
  const moduleURL=new URL('../store.mjs',import.meta.url).href;
  const run=()=>new Promise((resolve,reject)=>{
    const worker=new Worker(`
      const {workerData:d,parentPort}=require('node:worker_threads');
      (async()=>{
        const {BoardStore}=await import(d.moduleURL);
        const db=new BoardStore(d.dir);
        try {
          db.remove('w',d.id,{version:d.version});
          parentPort.postMessage(200);
        } catch(e){if(!e.status)throw e;parentPort.postMessage(e.status);}
        finally {db.close();}
      })().catch(e=>{throw e;});
    `,{eval:true,workerData:{moduleURL,dir,id:target.id,version:target.version}});
    let result;
    worker.once('message',value=>result=value);
    worker.once('error',reject);
    worker.once('exit',code=>code===0?resolve(result):reject(Error('Worker code '+code)));
  });
  assert.deepEqual((await Promise.all([run(),run()])).sort(),[200,404]);
  assert.deepEqual(db.list('w'),[]);
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try {
    assert.equal(abandonmentRows(raw).length,1);
    assert.equal(reservationRows(raw).length,1);
    assert.equal(reservationRows(raw)[0].state,'pending');
    assert.equal(abandonmentRows(raw)[0].reservation_id,target.deletion.id);
  } finally {raw.close();}
  blocked(409,()=>db.create('other',{title:'No unsafe rebind after concurrent abandonment',sessionId:'race-s'}));
});

// All native progress inputs represent observations from the pinned DSH
// runtime; these store tests perform no actual prompt or model request.
const waitShape=(kind,currentTurn,relatedTurns,questions=[])=>({kind,currentTurn,relatedTurns,questions});
const nativeProgress=(db,c,phaseName,nativeWait,extra={},workspace='w')=>
  db.applyNativeProgress(workspace,c.id,c.execution.id,c.version,{phase:phaseName,nativeWait,...extra});
const nativeQuestion=(callId,turn,state,extra={})=>({callId,turn,state,...extra});
const questionItems=[{id:'native-q',question:'  Actual official question\nwith formatting  '}];
const question=(state,extra={})=>nativeQuestion('call-id-1',100,state,{items:questionItems,...extra});
const rootHandoff={turn:100,text:'Actual first response: waiting for native answer.\n'};
function nativeTask(db,turn=100,workspace='w',sessionId='native-session'){
  let c=db.create(workspace,{title:'Official native task',description:'Never sent',executionPrompt:'  Exact owner prompt  ',
    sessionId,modelSelection:model,checklist:[{text:'Review final output',done:false}]});
  c=db.beginExecution(workspace,c.id,{version:c.version});
  c=db.recordExecutionModel(workspace,c.id,c.execution.id,model);
  c=db.claimSubmission(workspace,c.id,c.execution.id);
  return db.recordExecutionTurn(workspace,c.id,c.execution.id,turn);
}

test('native blocking question stays doing/waiting, then same official round settles without a new request',t=>{
  const {db,open}=setup(t);
  const original=nativeTask(db);
  const id=original.execution.id;
  const root=original.execution.turn;
  const prompt=original.execution.prompt;
  const live=waitShape('live',root,[root],[question('open')]);
  const waiting=nativeProgress(db,original,'waiting',live);
  assert.equal(waiting.version,original.version+1);
  assert.equal(waiting.status,'doing');
  assert.equal(waiting.execution.phase,'waiting');
  assert.deepEqual(waiting.execution.nativeWait,live);
  assert.deepEqual(waiting.handoffs,[]);
  assert.deepEqual(nativeProgress(db,waiting,'waiting',live),waiting); // no duplicate write
  assert.equal(waiting.comments.length,0);
  blocked(409,()=>db.setExecutionPhase('w',waiting.id,id,'finished'));
  blocked(409,()=>db.setExecutionPhase('w',waiting.id,id,'running'));
  blocked(409,()=>db.remove('w',waiting.id,{version:waiting.version}));
  blocked(409,()=>db.beginRework('w',waiting.id,{version:waiting.version,feedback:'Not a new task'}));
  blocked(409,()=>db.beginExecution('w',waiting.id,{version:waiting.version}));
  blocked(409,()=>db.update('w',waiting.id,{version:waiting.version,status:'review'}));
  blocked(409,()=>db.update('w',waiting.id,{version:waiting.version,title:'Changed while waiting'}));
  blocked(409,()=>db.update('w',waiting.id,{version:waiting.version,sessionId:'other-session'}));
  blocked(409,()=>db.applyNativeProgress('w',waiting.id,id,original.version,{phase:'waiting',nativeWait:live}));
  const concurrent=open();
  const snapshot=concurrent.list('w')[0];
  assert.deepEqual(snapshot,waiting);
  const running=nativeProgress(concurrent,snapshot,'running',
    waitShape('running',root,[root],[question('resolved')]));
  blocked(409,()=>db.applyNativeProgress('w',waiting.id,id,waiting.version,{phase:'waiting',nativeWait:live}));
  const final=waitShape('settled',null,[root],[question('resolved')]);
  const reviewed=nativeProgress(db,running,'finished',final,{handoffs:[{turn:root,text:'Actual answer and delivery.'}]});
  assert.equal(reviewed.execution.id,id);
  assert.equal(reviewed.execution.turn,root);
  assert.equal(reviewed.execution.prompt,prompt);
  assert.deepEqual(reviewed.execution.actualModelSelection,original.execution.actualModelSelection);
  assert.deepEqual(reviewed.checklist,original.checklist);
  assert.deepEqual(reviewed.comments,original.comments);
  assert.equal(reviewed.status,'review');
  assert.deepEqual(reviewed.handoffs,[{attemptId:id,sessionId:'native-session',turn:root,at:reviewed.updatedAt,text:'Actual answer and delivery.'}]);
  assert.deepEqual(nativeProgress(db,reviewed,'finished',final,{handoffs:[{turn:root,text:'Actual answer and delivery.'}]}),reviewed);
  blocked(409,()=>db.update('w',reviewed.id,{version:reviewed.version,status:'done'}));
  const checked=db.update('w',reviewed.id,{version:reviewed.version,checklist:[{text:'Review final output',done:true}]});
  const approved=move(db,checked,'done');
  blocked(409,()=>nativeProgress(db,approved,'finished',final)); // never revise human-approved tasks
  assert.deepEqual(db.list('w'),[approved]);
});

test('timed native question root completes but task remains pending through multiple exact reply rounds, persisted across restart',t=>{
  const {db,dir,open}=setup(t);
  const original=nativeTask(db);
  const id=original.execution.id;
  const initialHistory=original.history;
  const continuedSnapshot=waitShape('continued',null,[100],[question('continued')]);
  let c=nativeProgress(db,original,'waiting',continuedSnapshot,{handoffs:[rootHandoff]});
  assert.equal(c.status,'doing');
  assert.equal(c.execution.phase,'waiting');
  assert.equal(c.execution.turn,100);
  assert.deepEqual(c.execution.nativeWait,continuedSnapshot);
  assert.deepEqual(c.history.slice(0,-1),initialHistory);
  assert.equal(c.handoffs.length,1);
  assert.equal(c.handoffs[0].turn,100);
  assert.equal(c.handoffs[0].text,rootHandoff.text);
  assert.equal(db.pendingExecutions().find(row=>row.id===c.id).execution.nativeWait.kind,'continued');
  assert.deepEqual(db.reviewCandidates(),[]);
  blocked(409,()=>db.recordExecutionSummary('w',c.id,id,'Cannot force terminal summary'));
  blocked(409,()=>db.applyNativeProgress('w',c.id,id,c.version,{phase:'running',
    nativeWait:waitShape('running',100,[100],[question('open')])})); // state cannot regress
  blocked(409,()=>db.remove('w',c.id,{version:c.version}));
  blocked(409,()=>db.beginExecution('w',c.id,{version:c.version}));
  blocked(409,()=>db.beginExecution('w',c.id,{version:c.version,retry:true}));
  blocked(409,()=>db.beginRework('w',c.id,{version:c.version,feedback:'Wrong new request'}));
  blocked(409,()=>db.create('other-workspace',{title:'Same official session',sessionId:'native-session'}));
  const stored=c;
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try {
    const originalBody=raw.prepare('SELECT body FROM board_cards WHERE id=?').get(c.id).body;
    const originalEvents=raw.prepare('SELECT * FROM board_events WHERE card_id=? ORDER BY seq').all(c.id);
    db.close();
    const restored=open();
    assert.deepEqual(restored.list('w'),[stored]);
    assert.equal(raw.prepare('SELECT body FROM board_cards WHERE id=?').get(c.id).body,originalBody);
    assert.deepEqual(raw.prepare('SELECT * FROM board_events WHERE card_id=? ORDER BY seq').all(c.id),originalEvents);
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version,2);
    const uncertainShape=waitShape('uncertain',null,[100],[question('continued')]);
    c=nativeProgress(restored,c,'uncertain',uncertainShape,{error:'待核实真实原生答复'});
    blocked(409,()=>restored.resumeExecution('w',c.id,{version:c.version}));
    blocked(409,()=>restored.claimSubmission('w',c.id,id));
    blocked(409,()=>restored.setExecutionPhase('w',c.id,id,'finished'));
    const answered=question('answered',{replyMessageId:'reply-native-1',replyTurn:103});
    const second=nativeQuestion('call-id-2',103,'open',{items:[{id:'second-q',question:'Follow-on actual question'}]});
    c=nativeProgress(restored,c,'running',waitShape('running',103,[100,103],[answered]));
    assert.equal(c.execution.turn,100); // first/root turn never changes
    assert.equal(c.execution.error,undefined);
    assert.equal(c.execution.id,id);
    c=nativeProgress(restored,c,'waiting',waitShape('live',103,[100,103],[answered,second]));
    c=nativeProgress(restored,c,'waiting',waitShape('continued',null,[100,103],[answered,{...second,state:'continued'}]),
      {handoffs:[rootHandoff,{turn:103,text:'Actual second response.'}]});
    assert.equal(c.handoffs.length,2);
    blocked(409,()=>nativeProgress(restored,c,'waiting',waitShape('continued',null,[100,103],[answered,{...second,state:'continued'}]),
      {handoffs:[{...rootHandoff,text:'Altered previous text'}]}));
    const secondAnswered={...second,state:'answered',replyMessageId:'reply-native-2',replyTurn:104};
    const settled=waitShape('settled',null,[100,103,104],[answered,secondAnswered]);
    c=nativeProgress(restored,c,'finished',settled,{handoffs:[rootHandoff,{turn:104,text:'Actual final delivery',truncated:true}]});
    assert.equal(c.status,'review');
    assert.equal(c.execution.phase,'finished');
    assert.equal(c.execution.id,id);
    assert.equal(c.execution.turn,100);
    assert.equal(c.execution.prompt,original.execution.prompt);
    assert.equal(c.execution.submittedAt,original.execution.submittedAt);
    assert.equal(c.execution.sessionId,original.execution.sessionId);
    assert.deepEqual(c.execution.modelSelection,original.execution.modelSelection);
    assert.deepEqual(c.execution.actualModelSelection,original.execution.actualModelSelection);
    assert.deepEqual(c.comments,original.comments);
    assert.deepEqual(c.handoffs.map(h=>[h.attemptId,h.turn,h.text,h.truncated??false]),[
      [id,100,rootHandoff.text,false],[id,103,'Actual second response.',false],[id,104,'Actual final delivery',true]]);
    assert.equal(restored.pendingExecutions().length,0);
    assert.deepEqual(restored.reviewCandidates(),[]);
    assert.deepEqual(restored.recordExecutionSummary('w',c.id,id,rootHandoff.text),c); // legacy root API still deduplicates exact root
    const old=c;
    const next=restored.beginRework('w',c.id,{version:c.version,feedback:'Own explicit feedback'});
    assert.notEqual(next.execution.id,id);
    assert.equal(next.execution.prompt,'Own explicit feedback');
    assert.deepEqual(next.handoffs,old.handoffs);
    assert.deepEqual(next.nativeWaitHistory,[{attemptId:id,sessionId:'native-session',phase:'finished',turn:100,nativeWait:settled}]);
    assert.equal(next.execution.nativeWait,undefined);
    assert.equal(next.comments.length,1);
    assert.equal(next.comments[0].text,'Own explicit feedback');
    restored.close();
    assert.deepEqual(open().list('w'),[next]);
  } finally {raw.close();}
});

test('native progress rejects spoofed or inconsistent data, missing exact reply identities, stale versions, and non-owned rounds',t=>{
  const {db}=setup(t);
  const base=db.create('w',{title:'Not submitted',sessionId:'other-s'});
  let preparing=start(db,base);
  const runningShape=waitShape('running',100,[100],[]);
  blocked(409,()=>nativeProgress(db,preparing,'running',runningShape));
  const c=nativeTask(db);
  const id=c.execution.id;
  const call=(fields,workspace='w',version=c.version)=>db.applyNativeProgress(workspace,c.id,id,version,fields);
  const shape=waitShape('continued',null,[100],[question('continued')]);
  const valid={phase:'waiting',nativeWait:shape};
  const invalid=[
    {...valid,sessionId:'forged'},{...valid,nativeWait:null},{...valid,phase:'done'},
    {...valid,phase:'finished'},
    {...valid,nativeWait:{...shape,kind:'live'}},
    {...valid,nativeWait:{...shape,questions:[]}},
    {...valid,nativeWait:{...shape,currentTurn:100}},
    {...valid,nativeWait:{...shape,relatedTurns:[100,100]}},
    {...valid,nativeWait:{...shape,relatedTurns:[100,99]}},
    {...valid,nativeWait:{...shape,relatedTurns:[100,101]}}, // no exact reply for later turn
    {...valid,nativeWait:{...shape,questions:[question('continued'),question('continued')]}},
    {...valid,nativeWait:{...shape,questions:[question('continued',{turn:99})]}},
    {...valid,nativeWait:{...shape,questions:[question('continued',{state:'bogus'})]}},
    {...valid,nativeWait:{...shape,questions:[question('continued',{replyMessageId:'invented'})]}},
    {...valid,nativeWait:{...shape,questions:[question('continued',{items:[{id:'i',question:'x'.repeat(2001)}]})]}},
    {...valid,nativeWait:{...shape,questions:[question('continued',{items:[{id:'i',question:'q'},{id:'i',question:'q'}]})]}},
    {...valid,nativeWait:{...shape,questions:[question('continued',{items:[{id:'i',question:'q',answer:'forged'}]})]}},
    {...valid,nativeWait:{...shape,questions:new Array(1)}},
    {...valid,error:'Not an error phase'},
    {...valid,handoffs:[rootHandoff,rootHandoff]},
    {...valid,handoffs:[{turn:100,text:'\u0000'}]},
    {...valid,handoffs:[{turn:100,text:'text',truncated:'true'}]},
    {phase:'finished',nativeWait:waitShape('settled',null,[100],[question('continued')])},
    {phase:'running',nativeWait:waitShape('running',101,[100,101],[question('answered',{replyTurn:101})])},
    {phase:'running',nativeWait:waitShape('running',101,[100,101],[question('answered',{replyMessageId:'reply',replyTurn:99})])},
    {phase:'running',nativeWait:waitShape('running',101,[100,101],[question('answered',{replyMessageId:'reply',replyTurn:101}),
      nativeQuestion('call2',100,'answered',{replyMessageId:'reply',replyTurn:101})])},
    JSON.parse('{"phase":"waiting","nativeWait":{"kind":"continued","currentTurn":null,"relatedTurns":[100],"questions":[],"__proto__":{}}}'),
  ];
  for(const fields of invalid)blocked(400,()=>call(fields));
  blocked(409,()=>call({phase:'running',nativeWait:waitShape('running',99,[99],[])}));
  blocked(409,()=>call({...valid,handoffs:[{turn:111,text:'Unrelated'}]}));
  blocked(409,()=>call({phase:'running',nativeWait:runningShape,handoffs:[rootHandoff]})); // active turn not ended
  blocked(404,()=>call(valid,'other-workspace'));
  blocked(409,()=>call(valid,'w',c.version-1));
  blocked(409,()=>db.applyNativeProgress('w',c.id,'incorrect-attempt',c.version,valid));
  for(const fields of [{nativeWait:shape},{execution:{nativeWait:shape}},{nativeWaitHistory:[]}]) {
    blocked(400,()=>db.create('w',{title:'Forged metadata',...fields}));
    blocked(400,()=>db.update('w',c.id,{version:c.version,...fields}));
  }
  assert.deepEqual(db.list('w')[0],c);
  const waiting=call(valid);
  blocked(409,()=>nativeProgress(db,waiting,'waiting',waitShape('continued',null,[100],
    [question('continued',{items:[{id:'native-q',question:'Altered prior question'}]})])));
  blocked(409,()=>nativeProgress(db,waiting,'waiting',waitShape('continued',null,[100],
    [nativeQuestion('unrelated-call',100,'continued')])));
  const answered=question('answered',{replyMessageId:'exact-reply',replyTurn:101});
  const active=nativeProgress(db,waiting,'running',waitShape('running',101,[100,101],[answered]));
  blocked(409,()=>nativeProgress(db,active,'running',waitShape('running',101,[100,101],
    [{...answered,replyMessageId:'different-reply'}])));
  blocked(409,()=>nativeProgress(db,active,'running',waitShape('running',100,[100],
    [question('answered',{replyMessageId:'exact-reply',replyTurn:100})])));
  blocked(409,()=>nativeProgress(db,active,'running',waitShape('running',101,[100,101],
    [question('continued'),nativeQuestion('other',100,'answered',{replyMessageId:'reply-2',replyTurn:101})])));
  // Terminal failure is allowed only when the trusted native proof settles all
  // questions; an unresolved reply plus failure is represented as uncertain.
  const failed=nativeProgress(db,active,'failed',waitShape('settled',null,[100,101],[answered]),{error:'Native turn failed'});
  assert.equal(failed.status,'doing');
  assert.equal(failed.execution.phase,'failed');
  assert.equal(failed.execution.error,'Native turn failed');
  blocked(409,()=>nativeProgress(db,failed,'finished',waitShape('settled',null,[100,101],[answered])));
});

test('legacy v118 unapproved false review can recover proven continued ask; approved or unrelated rows never change and historical handoff persists',t=>{
  const {db,dir,open}=setup(t);
  const old=nativeTask(db);
  let legacy=phase(db,old,'finished');
  legacy=db.recordExecutionSummary('w',legacy.id,legacy.execution.id,rootHandoff.text);
  let approved=nativeTask(db,50,'w','manually-approved-session');
  approved=phase(db,approved,'finished');
  approved=db.update('w',approved.id,{version:approved.version,checklist:[{text:'Review final output',done:true}]});
  approved=move(db,approved,'done');
  let plain=nativeTask(db,60,'other','plain-session');
  plain=db.setExecutionPhase('other',plain.id,plain.execution.id,'finished');
  let locked=nativeTask(db,70,'w','legacy-deletion-session');
  locked=phase(db,locked,'finished');
  locked=seedLegacyDeletion(dir,locked); // unresolved old session-deletion task must never be scanned
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try {
    const before=raw.prepare('SELECT * FROM board_cards ORDER BY rowid').all();
    db.close();
    const restored=open();
    assert.deepEqual(raw.prepare('SELECT * FROM board_cards ORDER BY rowid').all(),before);
    const candidates=restored.reviewCandidates();
    assert.deepEqual(candidates.map(c=>c.id),[plain.id,legacy.id]);
    assert.deepEqual(restored.reviewCandidates('w').map(c=>c.id),[legacy.id]);
    assert.deepEqual(restored.reviewCandidates('other').map(c=>c.id),[plain.id]);
    assert.deepEqual(restored.reviewCandidates('missing'),[]);
    blocked(400,()=>restored.reviewCandidates(''));
    for(const candidate of candidates) assert.deepEqual(Object.keys(candidate).sort(),
      ['id','workspaceId','status','version','sessionId','execution'].sort());
    blocked(409,()=>nativeProgress(restored,legacy,'running',waitShape('running',100,[100],[])));
    blocked(409,()=>nativeProgress(restored,legacy,'uncertain',waitShape('uncertain',null,[100],[])));
    blocked(409,()=>nativeProgress(restored,approved,'waiting',waitShape('continued',null,[50],[nativeQuestion('q',50,'continued')])));
    blocked(409,()=>nativeProgress(restored,locked,'waiting',waitShape('continued',null,[70],[nativeQuestion('q',70,'continued')])));
    const conflicting=legacyLink(dir,nativeTask(restored,102,'other','old-side-session'),'native-session');
    blocked(409,()=>nativeProgress(restored,legacy,'waiting',waitShape('continued',null,[100],[question('continued')]),
      {handoffs:[rootHandoff]})); // do not seize another task's active global session
    const finished=restored.setExecutionPhase('other',conflicting.id,conflicting.execution.id,'finished');
    restored.remove('other',finished.id,{version:finished.version});
    const recovered=nativeProgress(restored,legacy,'waiting',waitShape('continued',null,[100],[question('continued')]),
      {handoffs:[rootHandoff]});
    assert.equal(recovered.status,'doing');
    assert.equal(recovered.execution.id,legacy.execution.id);
    assert.equal(recovered.execution.prompt,legacy.execution.prompt);
    assert.equal(recovered.execution.turn,legacy.execution.turn);
    assert.deepEqual(recovered.handoffs,legacy.handoffs);
    assert.deepEqual(recovered.history.slice(0,-1),legacy.history);
    assert.match(recovered.history.at(-1).text,/旧待验收/);
    assert.equal(restored.reviewCandidates('w').length,0);
    const plainChecked=nativeProgress(restored,plain,'finished',waitShape('settled',null,[60],[]),{},'other');
    assert.equal(plainChecked.status,'review');
    assert.equal(plainChecked.execution.turn,plain.execution.turn);
    assert.deepEqual(restored.list('w').find(c=>c.id===approved.id),approved);
    assert.deepEqual(restored.list('w').find(c=>c.id===locked.id),locked);
  } finally {raw.close();}
});

test('native snapshot can recover directly on an already active or already settled proven later reply of an old review',t=>{
  const {db}=setup(t);
  let prior=phase(db,nativeTask(db,200,'w','old-session-a'),'finished');
  const replied=nativeQuestion('prior-call',200,'answered',{replyMessageId:'actual-native-reply',replyTurn:202});
  const reopened=nativeProgress(db,prior,'running',waitShape('running',202,[200,202],[replied]),
    {handoffs:[{turn:200,text:'First actual response'}]});
  assert.equal(reopened.status,'doing');
  assert.equal(reopened.execution.turn,200);
  assert.equal(reopened.execution.id,prior.execution.id);
  const completed=nativeProgress(db,reopened,'finished',waitShape('settled',null,[200,202],[replied]),
    {handoffs:[{turn:202,text:'Late answer actual final response'}]});
  assert.equal(completed.status,'review');
  assert.deepEqual(completed.handoffs.map(h=>h.turn),[200,202]);
  prior=phase(db,nativeTask(db,300,'w','old-session-b'),'finished');
  const directlyFinished=nativeProgress(db,prior,'finished',waitShape('settled',null,[300,301],
    [nativeQuestion('prior-call-2',300,'answered',{replyMessageId:'actual-native-reply-2',replyTurn:301})]),
    {handoffs:[{turn:300,text:'Original actual response'},{turn:301,text:'Final actual response'}]});
  assert.equal(directlyFinished.status,'review');
  assert.equal(directlyFinished.execution.id,prior.execution.id);
  assert.deepEqual(directlyFinished.handoffs.map(h=>h.turn),[300,301]);
  prior=phase(db,nativeTask(db,400,'w','old-session-c'),'finished');
  const uncertain=nativeProgress(db,prior,'uncertain',waitShape('uncertain',null,[400,406],
    [nativeQuestion('prior-call-3',400,'answered',{replyMessageId:'exact-late-uncertain',replyTurn:406})]),
    {error:'Exact native related turn model mismatch'});
  assert.equal(uncertain.status,'doing');
  assert.equal(uncertain.execution.phase,'uncertain');
  assert.equal(uncertain.execution.turn,400);
  assert.equal(uncertain.execution.id,prior.execution.id);
  blocked(409,()=>db.update('w',uncertain.id,{version:uncertain.version,status:'done'}));
  blocked(409,()=>db.resumeExecution('w',uncertain.id,{version:uncertain.version}));
  for(const [root,terminal] of [[500,'failed'],[600,'canceled']]){
    prior=phase(db,nativeTask(db,root,'w','legacy-'+terminal),'finished');
    blocked(409,()=>nativeProgress(db,prior,terminal,waitShape('settled',null,[root],[])));
    const ended=nativeProgress(db,prior,terminal,waitShape('settled',null,[root,root+3],
      [nativeQuestion('call-'+terminal,root,'answered',{replyMessageId:'exact-'+terminal,replyTurn:root+3})]),
      {error:'Exact related native turn '+terminal});
    assert.equal(ended.status,'doing');
    assert.equal(ended.execution.phase,terminal);
    assert.equal(ended.execution.id,prior.execution.id);
    assert.equal(ended.execution.turn,root);
    blocked(409,()=>db.update('w',ended.id,{version:ended.version,status:'done'}));
  }
});

test('native progress handoffs and status are one transaction; rollback or racing independent CAS cannot publish partial state',async t=>{
  const {db,dir}=setup(t);
  const c=nativeTask(db);
  const fields={phase:'waiting',nativeWait:waitShape('continued',null,[100],[question('continued')]),handoffs:[rootHandoff]};
  const seen=[];
  db.subscribeChanges(()=>seen.push(db.revisionRows()));
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try {
    raw.exec("CREATE TRIGGER native_rollback BEFORE INSERT ON board_events BEGIN SELECT RAISE(ABORT,'native rollback'); END");
    assert.throws(()=>db.applyNativeProgress('w',c.id,c.execution.id,c.version,fields),/native rollback/);
    assert.deepEqual(db.list('w'),[c]);
    assert.deepEqual(seen,[]);
    raw.exec('DROP TRIGGER native_rollback');
    const moduleURL=new URL('../store.mjs',import.meta.url).href;
    const run=()=>new Promise((resolve,reject)=>{
      const worker=new Worker(`
        const {workerData:d,parentPort}=require('node:worker_threads');
        (async()=>{
          const {BoardStore}=await import(d.moduleURL);
          const db=new BoardStore(d.dir);
          try {
            db.applyNativeProgress('w',d.id,d.attemptId,d.version,d.fields);
            parentPort.postMessage(200);
          } catch(e){if(!e.status)throw e;parentPort.postMessage(e.status);}
          finally {db.close();}
        })().catch(e=>{throw e;});
      `,{eval:true,workerData:{moduleURL,dir,id:c.id,attemptId:c.execution.id,version:c.version,fields}});
      let result;
      worker.once('message',value=>result=value);
      worker.once('error',reject);
      worker.once('exit',code=>code===0?resolve(result):reject(Error('Worker code '+code)));
    });
    assert.deepEqual((await Promise.all([run(),run()])).sort(),[200,409]);
    const current=db.list('w')[0];
    assert.equal(current.version,c.version+1);
    assert.equal(current.history.length,c.history.length+1);
    assert.equal(current.handoffs.length,1);
    assert.deepEqual(current.execution.nativeWait,fields.nativeWait);
    assert.equal(current.status,'doing');
    assert.deepEqual(seen,[]); // independent writers do not emit local notification
    assert.deepEqual(db.revisionRows(),[['w',c.id,current.version]]);
    assert.deepEqual(db.applyNativeProgress('w',current.id,current.execution.id,current.version,fields),current);
    assert.deepEqual(seen,[]);
  } finally {raw.close();}
});

// A passive host observation can change a card but never dispatch a model
// request. Test through two independent SQLite clients, including stale CAS.
const sessionProgress=(kind,startSeq,throughSeq,startTurn,currentTurn,lastTurn,questions=[])=>({
  scope:'session',kind,startSeq,startTurn,currentTurn,throughSeq,lastTurn,questions,
});
const sessionInput=(db,card,phase,progress,extra={},workspace='w')=>db.applySessionProgress(workspace,card.id,card.version,{
  sessionId:card.sessionId,phase,progress,...extra,
});
test('session ownership is global and includes inactive rows; trusted baselines are CAS-protected and invisible updates', t=>{
  const {db,open,dir}=setup(t), other=open(), observed=[];
  db.subscribeChanges(()=>observed.push('change'));
  const baseline={sessionId:'s1',baselineSeq:40,baselineAt:1000};
  const c=db.create('w',{title:'Linked',sessionId:'s1'},baseline);
  assert.deepEqual(c.sessionTrack,baseline);
  blocked(400,()=>db.create('w',{title:'Forged baseline',sessionTrack:baseline}));
  blocked(409,()=>other.create('different',{title:'One owner only',sessionId:'s1'}));
  const loose=other.create('other',{title:'New link'});
  blocked(409,()=>other.update('other',loose.id,{version:loose.version,sessionId:'s1'},baseline));
  assert.equal(db.sessionLinkUnique('w',c.id,'s1'),true);
  assert.equal(db.sessionLinkUnique('other',c.id,'s1'),false);
  assert.equal(db.sessionLinkUnique('other',loose.id,'s1'),false);
  const track2={sessionId:'s2',baselineSeq:-1,baselineAt:2000};
  const bound=other.update('other',loose.id,{version:loose.version,sessionId:'s2'},track2);
  assert.deepEqual(bound.sessionTrack,track2);
  const renamed=other.update('other',loose.id,{version:bound.version,sessionId:'s2',title:'No new capture'},{...track2,baselineSeq:99});
  assert.deepEqual(renamed.sessionTrack,track2);
  assert.deepEqual(db.linkedCards(undefined,'s2').map(x=>x.id),[loose.id]);
  assert.deepEqual(db.linkedCards('w','s2'),[]);
  assert.deepEqual(db.linkedCards('w').map(x=>x.id),[c.id]);
  assert.equal(Object.hasOwn(db.linkedCards('other')[0],'comments'),false);
  other.update('other',loose.id,{version:renamed.version,sessionId:null});
  assert.deepEqual(db.linkedCards('other'),[]);
  assert.deepEqual(db.sessionLinkUnique('w',c.id,'s1'),true);
  const legacy=db.create('w',{title:'Older',sessionId:'s3'}), writes=[...observed];
  const seed=db.applySessionProgress('w',legacy.id,legacy.version,{sessionId:'s3',baselineCursor:75,baselineAt:3000});
  assert.deepEqual([seed.status,seed.version,seed.updatedAt,seed.history],[legacy.status,legacy.version,legacy.updatedAt,legacy.history]);
  assert.deepEqual(seed.sessionTrack,{sessionId:'s3',baselineSeq:75,baselineAt:3000});
  assert.deepEqual(observed,writes);
  assert.deepEqual(db.applySessionProgress('w',seed.id,seed.version,{sessionId:'s3',baselineCursor:90}).sessionTrack,seed.sessionTrack);
  blocked(409,()=>sessionInput(db,seed,'running',sessionProgress('running',70,80,5,5,5),{reopen:true}));
  blocked(409,()=>sessionInput(db,seed,'running',sessionProgress('running',76,78,6,6,6),{reopen:false}));
  const pre=db.create('w',{title:'v1.0.21 legacy A'}), shared=legacyLink(dir,pre,'s1');
  assert.equal(db.sessionLinkUnique('w',c.id,'s1'),false);
  blocked(409,()=>sessionInput(db,c,'running',sessionProgress('running',41,44,2,2,2),{reopen:true}));
  blocked(409,()=>db.beginExecution('w',shared.id,{version:shared.version}));
  other.remove('w',shared.id,{version:shared.version});
  assert.equal(db.sessionLinkUnique('w',c.id,'s1'),true);
});
test('observed-only Session cycles cannot dispatch; fast review/done reopen once, no replay, pending/failed/queued sticky',t=>{
  const {db,open}=setup(t), second=open();
  const track={sessionId:'same',baselineSeq:8,baselineAt:1000};
  const draft=db.create('w',{title:'Passive',sessionId:'same',checklist:[{text:'Inspect again',done:false}]},track);
  const running=sessionInput(db,draft,'running',sessionProgress('queued',10,10,null,null,null),{reopen:true});
  const id=running.execution.id;
  assert.equal(running.status,'doing');assert.equal(running.execution.kind,'observed');
  for(const f of ['prompt','turn','submittedAt','actualModelSelection'])assert.equal(Object.hasOwn(running.execution,f),false);
  blocked(409,()=>db.claimSubmission('w',running.id,id));
  blocked(409,()=>sessionInput(second,draft,'finished',sessionProgress('settled',10,20,3,null,3),{reopen:true}));
  const current=sessionInput(db,running,'running',sessionProgress('running',10,14,3,3,3));
  const noExtra=sessionInput(db,current,'running',sessionProgress('running',10,16,3,3,3));
  assert.deepEqual(noExtra,current); // ordinary steps don't churn board timestamps/versions
  blocked(409,()=>sessionInput(db,current,'running',sessionProgress('running',10,13,3,3,3)));
  const h={turn:3,text:'Result of the actual native follow-up'};
  let reviewed=sessionInput(db,current,'finished',sessionProgress('settled',10,23,3,null,3),{handoffs:[h]});
  assert.equal(reviewed.sessionTrack.baselineSeq,23);assert.equal(reviewed.status,'review');
  assert.deepEqual(reviewed.handoffs.map(x=>[x.sessionId,x.turn,x.text]),[['same',3,h.text]]);
  reviewed=db.update('w',reviewed.id,{version:reviewed.version,checklist:[{text:'Inspect again',done:true}]});
  const approved=move(db,reviewed,'done');
  const quiet=sessionInput(db,approved,'finished',sessionProgress('settled',10,23,3,null,3),{handoffs:[h]});
  assert.deepEqual(quiet,approved);
  blocked(409,()=>sessionInput(db,approved,'running',sessionProgress('running',22,25,4,4,4),{reopen:true}));
  const again=sessionInput(db,approved,'finished',sessionProgress('settled',24,31,4,null,4),{reopen:true,handoffs:[{turn:4,text:'short new turn'}]});
  assert.equal(again.status,'review');assert.equal(again.execution.id,id);
  assert.equal(again.checklist[0].done,false);assert.equal(again.handoffs.length,2);
  assert.ok(again.history.some(x=>x.text.includes('人工验收通过')));
  assert.equal(again.history.filter(x=>x.text.includes('上次验收已勾选第')).length,1);
  assert.deepEqual(sessionInput(db,again,'finished',sessionProgress('settled',24,31,4,null,4),{reopen:true}),again);
  const reopened=sessionInput(db,again,'running',sessionProgress('running',33,34,5,5,5),{reopen:true});
  const uncertain=sessionInput(db,reopened,'uncertain',sessionProgress('uncertain',33,36,5,null,5),{error:'官方日志尚不完整'});
  blocked(409,()=>db.resumeExecution('w',uncertain.id,{version:uncertain.version}));
  const ended=sessionInput(db,uncertain,'failed',sessionProgress('settled',33,39,5,null,5),{error:'官方失败'});
  blocked(409,()=>db.beginExecution('w',ended.id,{version:ended.version,retry:true}));
  assert.equal(ended.status,'doing'); assert.equal(ended.execution.id,id);
  const manual=sessionInput(db,ended,'finished',sessionProgress('settled',41,45,6,null,6));
  const retry=db.beginRework('w',manual.id,{version:manual.version,feedback:'Please change this.'});
  assert.equal(retry.execution.kind,'rework');assert.equal(retry.execution.prompt,'Please change this.');
  assert.notEqual(retry.execution.id,id);assert.equal(retry.sessionId,'same');
});
test('unique-session scope preserves frozen original attempt, archives legacy native evidence only when proven, and stores handoffs once',t=>{
  const {db,open}=setup(t);
  let c=nativeTask(db,100);
  c=nativeProgress(db,c,'uncertain',waitShape('uncertain',null,[100],[question('continued')]),{error:'旧归属不明'});
  const original=c.execution, legacy=structuredClone(original.nativeWait);
  const q={callId:'call-id-1',turn:100,state:'continued',items:questionItems};
  let ambiguous=sessionInput(db,c,'uncertain',sessionProgress('uncertain',10,12,100,null,100,[q]),{error:'核实中'});
  assert.deepEqual(ambiguous.execution.nativeWait,legacy);assert.equal(ambiguous.nativeWaitHistory,undefined);
  const h={turn:100,text:'Waiting for your real reply'};
  let waiting=sessionInput(db,ambiguous,'waiting',sessionProgress('continued',10,17,100,null,100,[q]),{handoffs:[h]});
  assert.deepEqual(waiting.nativeWaitHistory,[{attemptId:original.id,sessionId:c.sessionId,phase:'uncertain',turn:100,nativeWait:legacy}]);
  assert.equal(waiting.execution.nativeWait,undefined);
  const canonical=waiting.nativeWaitHistory;
  blocked(409,()=>sessionInput(db,waiting,'finished',sessionProgress('settled',10,18,100,null,100,[q])));
  blocked(409,()=>sessionInput(db,waiting,'running',sessionProgress('running',10,21,100,101,101),{handoffs:[{turn:100,text:'not the real output'}]}));
  blocked(409,()=>sessionInput(db,waiting,'running',sessionProgress('running',10,21,100,101,101),{rootTurn:101,accepted:true}));
  let active=sessionInput(db,waiting,'running',sessionProgress('running',10,21,100,101,101),{handoffs:[h]});
  let done=sessionInput(db,active,'finished',sessionProgress('settled',10,26,100,null,101),{handoffs:[h,{turn:101,text:'Actual native answer'}]});
  assert.deepEqual(done.nativeWaitHistory,canonical); assert.equal(done.handoffs.length,2);
  const reopened=sessionInput(db,done,'running',sessionProgress('running',27,28,102,102,102),{reopen:true});
  for(const f of ['id','turn','prompt','submittedAt','sessionId','actualModelSelection','modelSelection'])
    assert.deepEqual(reopened.execution[f],original[f]);
  assert.deepEqual(reopened.nativeWaitHistory,canonical);assert.deepEqual(reopened.handoffs,done.handoffs);
  db.close(); assert.deepEqual(open().list('w'),[reopened]);
});
test('official manual input mirror is read-only, exact per native message ID/session, ordered by journal timestamps and never used for dispatch', t=>{
  const {db,open}=setup(t);
  const draft=db.create('w',{title:'Original task',sessionId:'source'}, {sessionId:'source',baselineSeq:8,baselineAt:1000});
  const m={messageId:'native-real-id',turn:3,text:'  Actual native input  \n',at:'2026-08-01T00:00:01.000Z',truncated:false};
  const running=sessionInput(db,draft,'running',sessionProgress('running',9,12,3,3,3),{reopen:true,userMessages:[m]});
  assert.equal(running.comments.length,1);
  const c=running.comments[0];
  assert.equal(c.kind,'session-user');assert.equal(c.text,m.text);assert.equal(c.messageId,m.messageId);
  assert.equal(c.at,m.at);assert.equal(c.sessionId,'source');assert.equal(c.turn,3);
  assert.deepEqual(sessionInput(db,running,'running',sessionProgress('running',9,15,3,3,3),{userMessages:[m]}),running);
  blocked(409,()=>sessionInput(db,running,'running',sessionProgress('running',9,15,3,3,3),{userMessages:[{...m,text:'fake'}]}));
  blocked(409,()=>sessionInput(db,running,'running',sessionProgress('running',9,15,3,3,3),{userMessages:[{...m,messageId:'historic',turn:2}]}));
  blocked(400,()=>sessionInput(db,running,'running',sessionProgress('running',9,15,3,3,3),{userMessages:[{...m,at:'unparseable'}]}));
  const actualAnswerAt='2026-08-01T00:00:04.000Z';
  const h={turn:3,text:'Actual final response',at:actualAnswerAt};
  const review=sessionInput(db,running,'finished',sessionProgress('settled',9,17,3,null,3),{handoffs:[h],userMessages:[m]});
  assert.equal(review.handoffs[0].at,actualAnswerAt);assert.equal(review.comments.length,1);
  const rework=db.beginRework('w',review.id,{version:review.version,feedback:'Explicit board feedback'});
  assert.equal(rework.comments.length,2);assert.deepEqual(rework.comments[0],c);
  assert.equal(rework.execution.prompt,'Explicit board feedback');assert.equal(rework.comments[1].kind,'rework');
  const [meta]=db.linkedCards('w','source');
  assert.equal(meta.title,'Original task');assert.deepEqual(meta.reworkAttemptIds,[rework.execution.id]);
  assert.equal(Object.hasOwn(meta,'comments'),false);
  db.close();assert.deepEqual(open().list('w'),[rework]);
});
test('shared epoch baseline persists silently for all legacy rows and rejects stale adoption after inactive duplicate removal',t=>{
  const {db,dir,open}=setup(t);
  const first=db.create('w',{title:'Original',sessionId:'s'},{sessionId:'s',baselineSeq:3,baselineAt:1000});
  const second=legacyLink(dir,db.create('else',{title:'Legacy duplicate'}),'s');
  const notifications=[];db.subscribeChanges(()=>notifications.push(1));
  assert.equal(db.recordSharedBaseline('s',20,2000),true);
  assert.equal(db.recordSharedBaseline('s',19,3000),true);
  for(const [wid,c] of [['w',first],['else',second]]){
    const stored=db.list(wid)[0];
    assert.equal(stored.version,c.version);assert.equal(stored.updatedAt,c.updatedAt);
    assert.deepEqual(stored.history,c.history);assert.deepEqual(stored.sessionTrack,{sessionId:'s',baselineSeq:20,baselineAt:2000,sharedCutoff:true});
  }
  assert.deepEqual(notifications,[]);
  db.remove('else',second.id,{version:second.version});
  assert.equal(db.recordSharedBaseline('s',25,4000),false);
  assert.equal(db.sessionLinkUnique('w',first.id,'s'),true);
  blocked(409,()=>sessionInput(db,first,'running',sessionProgress('running',19,22,1,1,1),{reopen:true}));
  const started=sessionInput(db,first,'running',sessionProgress('running',21,25,2,2,2),{reopen:true});
  assert.equal(started.status,'doing');assert.equal(started.execution.kind,'observed');
  assert.equal(started.sessionTrack.baselineSeq,20);assert.equal(started.sessionTrack.sharedCutoff,true);
  const active=sessionInput(db,started,'running',sessionProgress('running',21,27,2,2,2));
  assert.equal(active.sessionTrack.sharedCutoff,true);
  const settled=sessionInput(db,active,'finished',sessionProgress('settled',21,29,2,null,2));
  assert.equal(settled.sessionTrack.baselineSeq,29);assert.equal(settled.sessionTrack.sharedCutoff,undefined);
  db.close();assert.deepEqual(open().list('w'),[settled]);
});
test('trusted legacy false-review recovery needs matching old root and cannot override shared baseline or approval', t=>{
  const {db,dir}=setup(t);
  let old=nativeTask(db,100);
  old=phase(db,old,'finished');
  old=db.applySessionProgress('w',old.id,old.version,{sessionId:old.sessionId,baselineCursor:90,baselineAt:1000});
  const q={callId:'call-id-1',turn:100,state:'continued',items:questionItems};
  const wait=sessionProgress('continued',20,91,100,null,100,[q]);
  const same={reopen:true,accepted:true,rootTurn:100};
  blocked(409,()=>sessionInput(db,old,'waiting',wait,same));
  blocked(409,()=>sessionInput(db,old,'waiting',wait,{...same,legacyRecovery:true,rootTurn:101}));
  const legacyDup=legacyLink(dir,db.create('old',{title:'Legacy duplicate'}),old.sessionId);
  db.recordSharedBaseline(old.sessionId,90,1100);
  db.remove('old',legacyDup.id,{version:legacyDup.version});
  blocked(409,()=>sessionInput(db,old,'waiting',wait,{...same,legacyRecovery:true}));
  let recoverable=nativeTask(db,100,'w','unique-alt');
  recoverable=phase(db,recoverable,'finished');
  recoverable=db.applySessionProgress('w',recoverable.id,recoverable.version,{sessionId:recoverable.sessionId,baselineCursor:90,baselineAt:1000});
  const recovery=sessionInput(db,recoverable,'waiting',wait,{...same,legacyRecovery:true});
  assert.equal(recovery.status,'doing');assert.equal(recovery.execution.id,recoverable.execution.id);
  assert.equal(recovery.execution.turn,100);assert.deepEqual(recovery.execution.sessionProgress.questions,[q]);
});
test('legacy human reopening preserves old approval until real new native work or explicit feedback; old root cannot replay',t=>{
  const {db,dir}=setup(t);
  let done=nativeTask(db,100,'w','done-with-legacy-root');
  done=phase(db,done,'finished');
  done=db.update('w',done.id,{version:done.version,checklist:[{text:'Review final output',done:true}]});
  done=move(db,done,'done');
  const oldId=done.execution.id,original=done.execution;
  let todo=move(db,done,'todo');
  assert.equal(todo.checklist[0].done,true);
  assert.deepEqual(todo.execution,original);
  todo=db.applySessionProgress('w',todo.id,todo.version,{sessionId:todo.sessionId,baselineCursor:80,baselineAt:Date.now()});
  blocked(409,()=>sessionInput(db,todo,'running',sessionProgress('running',40,82,100,100,100),{reopen:true,accepted:true,rootTurn:100}));
  blocked(409,()=>sessionInput(db,todo,'waiting',sessionProgress('continued',40,82,100,null,100,[{callId:'prior-q',turn:100,state:'continued'}]),
    {reopen:true,legacyRecovery:true,accepted:true,rootTurn:100}));
  assert.equal(db.list('w')[0].status,'todo');
  assert.equal(db.list('w')[0].checklist[0].done,true);
  const resumed=sessionInput(db,todo,'running',sessionProgress('running',81,83,101,101,101),{reopen:true});
  assert.equal(resumed.status,'doing');assert.equal(resumed.checklist[0].done,false);
  assert.equal(resumed.execution.id,oldId);assert.equal(resumed.execution.turn,100);
  const review=sessionInput(db,resumed,'finished',sessionProgress('settled',81,84,101,null,101));
  const checked=db.update('w',review.id,{version:review.version,checklist:[{text:'Review final output',done:true}]});
  const approved=move(db,checked,'done'), reopened=move(db,approved,'todo');
  assert.deepEqual(sessionInput(db,reopened,'finished',sessionProgress('settled',81,84,101,null,101)),reopened);
  assert.equal(reopened.checklist[0].done,true);
  const rework=db.beginRework('w',reopened.id,{version:reopened.version,feedback:'New explicit feedback'});
  assert.equal(rework.checklist[0].done,false);assert.equal(rework.execution.prompt,'New explicit feedback');
  assert.notEqual(rework.execution.id,oldId);assert.equal(rework.sessionId,done.sessionId);
  assert.match(rework.history.at(-1).text,/上次验收已勾选第 1 项/);
  assert.ok(rework.history.some(x=>x.text.includes('人工验收通过')));
  // Earlier releases sometimes left status=doing with a finished execution
  // after reopening. Opening a new conversation turn must also clear those
  // old checks. Simulate that old persisted row, not a new status bypass.
  let old=nativeTask(db,100,'w','historic-doing');
  old=phase(db,old,'finished');
  old=db.update('w',old.id,{version:old.version,checklist:[{text:'Review final output',done:true}]});
  old=move(db,move(db,old,'done'),'todo');
  old=db.applySessionProgress('w',old.id,old.version,{sessionId:old.sessionId,baselineCursor:70});
  const raw=new DatabaseSync(join(dir,'board.sqlite'));
  try{
    const stored=JSON.parse(raw.prepare('SELECT body FROM board_cards WHERE id=?').get(old.id).body);
    stored.status='doing';raw.prepare('UPDATE board_cards SET body=? WHERE id=?').run(JSON.stringify(stored),old.id);
  }finally{raw.close();}
  old=db.list('w').find(c=>c.id===old.id);
  blocked(409,()=>sessionInput(db,old,'running',sessionProgress('running',65,75,100,100,100)));
  const newer=sessionInput(db,old,'running',sessionProgress('running',71,74,102,102,102));
  assert.equal(newer.checklist[0].done,false);assert.equal(newer.execution.id,old.execution.id);
  assert.ok(newer.history.some(x=>x.text.includes('人工验收通过')));
});
test('legacy shared session cards cannot change task status through manual PATCH or legacy agent review; passive edits and safe unlink/delete remain', t=>{
  const {db,dir}=setup(t);
  const primary=db.create('w',{title:'Primary',sessionId:'legacy-shared'});
  let doing=move(db,db.create('w',{title:'Legacy doing'}),'doing');
  let review=move(db,move(db,db.create('w',{title:'Legacy review'}),'doing'),'review');
  let done=move(db,move(db,move(db,db.create('w',{title:'Legacy done'}),'doing'),'review'),'done');
  doing=legacyLink(dir,doing,'legacy-shared');review=legacyLink(dir,review,'legacy-shared');
  done=legacyLink(dir,done,'legacy-shared');
  for(const [card,target] of [[primary,'doing'],[doing,'review'],[review,'done'],[done,'todo']]){
    assert.deepEqual(move(db,card,card.status),card);
    blocked(409,()=>move(db,card,target));
    assert.deepEqual(db.list('w').find(c=>c.id===card.id),card);
  }
  blocked(409,()=>db.submitForReview('w',doing.id,{version:doing.version}));
  blocked(409,()=>db.update('w',review.id,{version:review.version,sessionId:null,status:'done'}));
  const edit=db.update('w',review.id,{version:review.version,title:'Harmless edit'});
  assert.equal(edit.title,'Harmless edit');assert.equal(edit.status,'review');
  const detached=db.update('w',edit.id,{version:edit.version,sessionId:null});
  assert.equal(detached.sessionId,null);assert.equal(move(db,detached,'done').status,'done');
  assert.deepEqual(db.remove('w',done.id,{version:done.version}),{});
});
