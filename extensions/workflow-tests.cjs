// Run: node ~/.pi/agent/extensions/workflow-tests.cjs
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createJiti } = require('../install/releases/1.4.0/node_modules/jiti/lib/jiti.cjs');
const jiti = createJiti(__filename);
const loop = jiti('./loop/index.ts');
const research = jiti('./diary/research.ts');

test('interval parsing validates units and bounds', () => {
  assert.equal(loop.parseInterval('1.5h'), 5400000);
  assert.equal(loop.parseInterval('10s'), 10000);
  assert.equal(loop.parseInterval('30d'), 2592000000);
  for (const value of ['0s', '9s', '31d', '-1m', 'Infinityh', '5', '5ms']) assert.throws(() => loop.parseInterval(value));
});

test('loop waits while busy, coalesces, reserves dispatch and cleans up', async () => {
  const oldSet = global.setInterval, oldClear = global.clearInterval, oldNow = Date.now;
  let tick, cleared = 0, now = 1000, idle = true, pending = false;
  global.setInterval = fn => { tick = fn; return { unref() {} }; };
  global.clearInterval = () => { cleared++; };
  Date.now = () => now;
  try {
    const handlers = {}, commands = {}, sent = [];
    const ctx = { ui: { notify() {}, setStatus() {} }, isIdle: () => idle, hasPendingMessages: () => pending };
    loop.default({ on: (name, fn) => { handlers[name] = fn; }, registerCommand: (name, spec) => { commands[name] = spec.handler; }, sendUserMessage: (...args) => sent.push(args) });
    await handlers.session_start({}, ctx);
    await commands.loop('10s check tests', ctx);
    now += 10000; idle = false; tick(); assert.equal(sent.length, 0);
    idle = true; pending = true; tick(); assert.equal(sent.length, 0);
    pending = false; tick(); tick(); assert.equal(sent.length, 1);
    assert.equal(sent[0][1].expandPromptTemplates, false);
    now += 90000; tick(); assert.equal(sent.length, 1);
    handlers.agent_settled({}, ctx); tick(); assert.equal(sent.length, 2);
    await commands.loop('stop all', ctx);
    handlers.agent_settled({}, ctx); now += 90000; tick(); assert.equal(sent.length, 2);
    assert.equal(cleared, 1);
    await commands.loop('10s again', ctx);
    handlers.session_shutdown(); now += 90000; tick(); assert.equal(sent.length, 2);
  } finally { global.setInterval = oldSet; global.clearInterval = oldClear; Date.now = oldNow; }
});

test('research streams time-filtered branches, excludes thinking/system, reports gaps', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-diary-test-'));
  try {
    const file = path.join(dir, 's.jsonl');
    const entry = (id, timestamp, role, content) => ({ type: 'message', id, parentId: null, timestamp: new Date(timestamp).toISOString(), message: { role, content } });
    await fs.writeFile(file, [
      JSON.stringify({ type: 'session', id: 'test', cwd: 'project' }),
      JSON.stringify(entry('old', 999, 'user', 'too old')),
      JSON.stringify(entry('a', 1000, 'user', 'task')),
      JSON.stringify(entry('b', 1500, 'assistant', [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text: 'done' }])),
      JSON.stringify(entry('sys', 1500, 'system', 'private system prompt')),
      JSON.stringify(entry('huge', 1700, 'toolResult', 'x'.repeat(16000))),
      '{broken',
      JSON.stringify(entry('future', 2001, 'user', 'future')),
    ].join('\n'));
    const chunks = [];
    const result = await research.scanSession(file, 1000, 2000, new AbortController().signal, async c => chunks.push(c));
    assert.equal(result.records, 3); assert.equal(result.malformed, 1); assert.equal(result.shortened, 1);
    assert.equal(result.session, 'test');
    const content = chunks.join('');
    assert.match(content, /entry=a/); assert.match(content, /entry=b/); assert.match(content, /middle omitted/);
    for (const secret of ['too old', 'secret', 'private system prompt', 'future']) assert.equal(content.includes(secret), false);
    assert.deepEqual(await research.sessionFiles(dir), [file]);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(research.scanSession(file, 0, 3000, controller.signal, async () => {}));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('diary loads through Pi and writes a report with mocked model research', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-diary-e2e-'));
  const oldAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const { loadExtensions, createExtensionRuntime } = await import('../install/releases/1.4.0/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js');
    const runtime = createExtensionRuntime();
    const persisted = [];
    runtime.appendEntry = (...args) => persisted.push(args);
    const loaded = await loadExtensions([path.join(__dirname, 'diary/index.ts')], dir, undefined, runtime);
    assert.deepEqual(loaded.errors, []);
    const sessions = path.join(dir, 'sessions');
    await fs.mkdir(sessions);
    await fs.writeFile(path.join(sessions, 'test.jsonl'), [
      JSON.stringify({ type: 'session', id: 'test', cwd: dir }),
      JSON.stringify({ type: 'message', id: 'e1', parentId: null, timestamp: new Date().toISOString(), message: { role: 'user', content: 'Implemented tests' } }),
    ].join('\n'));
    let calls = 0;
    const messages = [];
    const context = {
      model: { provider: 'mock', id: 'test' },
      sessionManager: { getSessionDir: () => sessions },
      ui: { notify: (msg, level) => messages.push([msg, level]), setStatus() {} },
      modelRegistry: { streamSimple: () => ({ result: async () => {
        calls++;
        return { stopReason: 'stop', content: [{ type: 'text', text: '## Work summary\nImplemented tests (unverified).' }] };
      } }) },
    };
    await loaded.extensions[0].commands.get('diary').handler('', context);
    assert.equal(calls, 2);
    assert.equal(persisted.length, 1);
    const reports = await fs.readdir(path.join(dir, 'diary'));
    assert.equal(reports.length, 1);
    const report = await fs.readFile(path.join(dir, 'diary', reports[0]), 'utf8');
    assert.match(report, /Work summary/);
    assert.match(report, /1 records/);
    assert.match(report, /Scanned 1 unique session files/);
    assert.equal(messages.some(([, level]) => level === 'error'), false);
  } finally {
    if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgent;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('note grouping keeps every note in order', () => {
  const notes = ['aaa', 'bbb', 'ccc'];
  assert.deepEqual(research.groupNotes(notes, 6), [['aaa', 'bbb'], ['ccc']]);
  assert.deepEqual(research.groupNotes([], 6), []);
});
