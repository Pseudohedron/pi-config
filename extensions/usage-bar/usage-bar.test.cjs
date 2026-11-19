// Run: node --test ~/.pi/agent/extensions/usage-bar/usage-bar.test.cjs
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createJiti } = require('../../install/releases/1.5.0/node_modules/jiti/lib/jiti.cjs');
const mod = createJiti(__filename)('./index.ts');
const payload = (total = '12.3456', available = true) => ({
  is_available: available,
  balance_infos: [{ currency: 'USD', total_balance: total, granted_balance: '2.0000', topped_up_balance: '10.3456' }],
});

test('DeepSeek parser preserves decimals, multiple currencies, negative and zero balances', () => {
  const json = payload('0.000001');
  json.balance_infos.push({ currency: 'CNY', total_balance: '-0.01' });
  assert.deepEqual(mod.parseDeepSeek(json), { isAvailable: true, balances: [
    { currency: 'USD', total: '0.000001', granted: '2.0000', toppedUp: '10.3456' },
    { currency: 'CNY', total: '-0.01', granted: undefined, toppedUp: undefined },
  ] });
  assert.equal(mod.parseDeepSeek(payload('0', false)).isAvailable, false);
  assert.deepEqual(mod.parseDeepSeek({ is_available: false, balance_infos: [] }), { isAvailable: false, balances: [] });
});

test('DeepSeek parser rejects malformed data without manufacturing a zero balance', () => {
  for (const json of [null, {}, [], { ...payload(), is_available: 'false' }, { ...payload(), balance_infos: null }]) {
    assert.equal(mod.parseDeepSeek(json), undefined);
  }
  for (const value of ['', ' ', 'NaN', 'Infinity', '1e999', '12\u001b[31m', null, false, 12]) {
    assert.equal(mod.parseDeepSeek(payload(value)), undefined);
  }
  assert.equal(mod.parseDeepSeek({ is_available: true, balance_infos: [null, { currency: 'USD' }] }), undefined);
});

// All HTTP is mocked; no credentials are read by this test registry.
test('DeepSeek integration: detection, details, post-message polling, stale errors and backoff', async () => {
  const oldFetch = global.fetch, oldNow = Date.now;
  let now = 100000, status = 200, body = payload(), key = 'test-only-not-a-real-key', calls = 0;
  Date.now = () => now;
  global.fetch = async (url, options) => {
    if (url !== 'https://api.deepseek.com/user/balance') return new Response(null, { status: 401 });
    calls++;
    assert.equal(options.headers.authorization, 'Bearer test-only-not-a-real-key');
    assert.ok(options.signal);
    return new Response(JSON.stringify(body), { status, headers: { 'retry-after': '120' } });
  };
  const handlers = {}, commands = {}, statuses = [], notices = [];
  const ctx = {
    hasUI: true, model: { provider: 'anthropic' },
    modelRegistry: { isUsingOAuth: () => false, getApiKeyForProvider: async p => p === 'deepseek' ? key : undefined },
    ui: { theme: { fg: (_color, text) => text }, setStatus: (_key, value) => statuses.push(value), notify: text => notices.push(text) },
  };
  mod.default({ on: (name, fn) => { handlers[name] = fn; }, registerCommand: (name, spec) => { commands[name] = spec.handler; } });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  try {
    await commands.usage('', ctx);
    assert.equal(calls, 1);
    assert.match(statuses.at(-1), /DeepSeek USD 12\.3456 left/);
    assert.match(notices.at(-1), /granted: 2\.0000, topped-up: 10\.3456/);
    assert.match(notices.at(-1), /sufficient for API calls: yes/);
    assert.doesNotMatch(statuses.at(-1).split('DeepSeek')[1], /%|resets/);
    await commands.usage('resets', ctx);
    assert.match(statuses.at(-1), /USD 12\.3456 left/);
    await handlers.message_end({ message: { role: 'assistant', provider: 'deepseek' } }, ctx);
    await flush();
    assert.equal(calls, 1, 'throttles post-message refresh');
    now += 31000;
    body = payload('0.00', false);
    await handlers.message_end({ message: { role: 'assistant', provider: 'deepseek' } }, ctx);
    await flush();
    assert.equal(calls, 2, 'uses message provider, not selected model');
    assert.match(statuses.at(-1), /USD 0\.00 left · insufficient balance/);
    now += 31000;
    status = 429;
    await commands.usage('', ctx);
    assert.equal(calls, 3);
    assert.match(statuses.at(-1), /\(stale\)/);
    assert.match(notices.at(-1), /rate-limited/);
    await commands.usage('', ctx);
    assert.equal(calls, 3, 'manual refresh respects backoff');
    now += 121000;
    status = 200; body = payload('8.0000');
    await commands.usage('', ctx);
    assert.equal(calls, 4);
    assert.match(statuses.at(-1), /USD 8\.0000 left/);
    assert.doesNotMatch(statuses.at(-1), /stale/);
    status = 401;
    await commands.usage('', ctx);
    assert.match(notices.at(-1), /login needed: HTTP 401/);
    assert.match(statuses.at(-1), /stale/);
    key = undefined;
    await commands.usage('', ctx);
    assert.doesNotMatch(statuses.at(-1) ?? '', /DeepSeek/);
  } finally {
    await handlers.session_shutdown();
    global.fetch = oldFetch; Date.now = oldNow;
  }
});

test('existing Claude and GPT parsers still work', () => {
  assert.equal(mod.parseAnthropic({ five_hour: { utilization: 42 } })[0].percent, 42);
  assert.equal(mod.parseOpenAI({ rate_limit: { primary_window: { used_percent: 23, limit_window_seconds: 18000 } } }).windows[0].label, '5h');
});
