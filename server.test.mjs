import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRelayServer, RELAY_VERSION } from './server.mjs';

// ★ 本地假上游验证鉴权边界和响应转发，不调用真实 API，也不消耗模型额度。
test('私人中转鉴权、CORS、固定上游与原始错误透传', async () => {
  const token = 'test-relay-token-12345678901234567890';
  const calls = [];
  let status = 200;
  const server = createRelayServer({ apiKey: 'test-zai-key', moonshotApiKey: 'test-moonshot-key', token,
    fetchUpstream: async (url, options) => {
      // ★ 此组覆盖列表不可用时的备用名单；动态发现与缓存恢复由后面的独立用例验证。
      if (options.method === 'GET') return new Response('', { status: 404 });
      calls.push({ url, options });
      return new Response(status === 200 ? '{"choices":[{"message":{"content":"Hello"}}]}' : '<html>405</html>',
        { status, headers: { 'content-type': status === 200 ? 'application/json' : 'text/html' } });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = (body, extra = {}) => fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extra },
    body: JSON.stringify(body)
  });
  try {
    // ★ 健康检查必须回带版本名，部署后靠它确认新代码已上线。
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).version, RELAY_VERSION);
    assert.equal((await fetch(`${base}/v1/models`)).status, 401);
    const preflight = await fetch(`${base}/v1/chat/completions`, { method: 'OPTIONS',
      headers: { Origin: 'https://www.795799.xyz' } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://www.795799.xyz');
    assert.equal((await send({}, { Origin: 'https://untrusted.example' })).status, 403);
    assert.equal((await send({ model: 'other', messages: [{}] })).status, 400);
    assert.equal(calls.length, 0);
    const body = { model: 'glm-5', messages: [{ role: 'user', content: 'Hello' }], stream: false };
    const response = await send(body);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).choices[0].message.content, 'Hello');
    assert.equal(calls[0].url, 'https://api.z.ai/api/paas/v4/chat/completions');
    assert.equal(calls[0].options.headers.Authorization, 'Bearer test-zai-key');
    assert.equal(calls[0].options.redirect, 'manual');
    assert.deepEqual(JSON.parse(calls[0].options.body), body);
    const listed = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${token}` } });
    assert.deepEqual((await listed.json()).data.map(m => m.id),
      ['glm-5', 'glm-5.1', 'glm-5.2', 'glm-5.3-flash', 'glm-5.3', 'glm-5.4', 'kimi-k3', 'kimi-k2.7-code', 'kimi-k2.6']);
    for (const model of ['glm-5.1', 'glm-5.2', 'glm-5.3-flash', 'glm-5.3', 'glm-5.4', 'glm-future',
      'kimi-k3', 'kimi-k2.7-code', 'kimi-k2.6', 'kimi-future', 'moonshot-v1-128k']) {
      const response = await send({ ...body, model });
      assert.equal(response.status, 200);
      await response.text();
      const call = calls.at(-1);
      const kimi = model.startsWith('kimi-') || model.startsWith('moonshot-');
      assert.equal(call.url, kimi ? 'https://api.moonshot.ai/v1/chat/completions' : 'https://api.z.ai/api/paas/v4/chat/completions');
      assert.equal(call.options.headers.Authorization, kimi ? 'Bearer test-moonshot-key' : 'Bearer test-zai-key');
      assert.equal(JSON.parse(call.options.body).model, model);
    }
    const before = calls.length;
    assert.equal((await send({ ...body, model: 'https://evil.example' })).status, 400);
    assert.equal(calls.length, before);
    status = 405;
    const failed = await send(body);
    assert.equal(failed.status, 405);
    assert.equal(await failed.text(), '<html>405</html>');
    status = 302;
    assert.equal((await send(body)).status, 502);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

// ★ 假时钟覆盖五分钟刷新、故障冷却和恢复，不必真实等待，也不访问厂商。
test('动态列表合并、并发合并、过期回退与恢复', async () => {
  const token = 'test-relay-token-12345678901234567890';
  let time = 1000;
  let mode = 'ok';
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const calls = [];
  const server = createRelayServer({ apiKey: 'zai-key', moonshotApiKey: 'moonshot-key', token, now: () => time,
    fetchUpstream: async (url, options) => {
      calls.push({ url, options });
      if (options.method === 'POST') return Response.json({ ok: true });
      await gate;
      if (mode === 'redirect') return new Response('', { status: 302 });
      if (mode === 'invalid') return Response.json({ data: [{ id: 'bad model' }] });
      const zai = url.startsWith('https://api.z.ai/');
      return Response.json({ data: mode === 'empty' ? [] :
        [{ id: zai ? 'glm-new' : 'kimi-new' }, { id: zai ? 'glm-new' : 'vendor-special' }] });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Bearer ${token}` };
  const list = async (path = '/v1/models') => (await fetch(base + path, { headers })).json();
  try {
    const pending = Promise.all([list(), list('/models'), list('/model')]);
    // ★ 等到两个平台都开始拉取再释放假响应，确保重叠查询共用同一个请求。
    while (calls.length < 2) await new Promise(resolve => setImmediate(resolve));
    release();
    const results = await pending;
    assert.equal(calls.length, 2);
    for (const result of results) {
      assert.deepEqual(result.data.map(model => model.id), ['glm-new', 'kimi-new', 'vendor-special']);
      assert.deepEqual(result.sources, { zai: 'upstream', moonshot: 'upstream' });
    }
    assert.equal(calls[0].url, 'https://api.z.ai/api/paas/v4/models');
    assert.equal(calls[1].url, 'https://api.moonshot.ai/v1/models');
    assert.equal(calls[0].options.headers.Authorization, 'Bearer zai-key');
    assert.equal(calls[1].options.headers.Authorization, 'Bearer moonshot-key');
    assert.ok(calls.every(call => call.options.redirect === 'manual'));
    await list();
    assert.equal(calls.length, 2);
    // ★ 动态发现的非标准前缀同样按所属平台分流，客户端不能指定其他上游。
    const response = await fetch(base + '/v1/chat/completions', { method: 'POST', headers,
      body: JSON.stringify({ model: 'vendor-special', messages: [{ role: 'user', content: 'Hi' }] }) });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(calls.at(-1).url, 'https://api.moonshot.ai/v1/chat/completions');
    assert.equal(calls.at(-1).options.headers.Authorization, 'Bearer moonshot-key');
    time += 300001;
    mode = 'redirect';
    const stale = await list();
    assert.deepEqual(stale.data, results[0].data);
    assert.deepEqual(stale.sources, { zai: 'cached', moonshot: 'cached' });
    const count = calls.length;
    await list();
    assert.equal(calls.length, count);
    time += 60001;
    mode = 'invalid';
    assert.deepEqual((await list()).data, stale.data);
    time += 60001;
    mode = 'empty';
    const recovered = await list();
    assert.deepEqual(recovered.data, []);
    assert.deepEqual(recovered.sources, { zai: 'upstream', moonshot: 'upstream' });
  } finally {
    release();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('单平台列表隔离、鉴权与未配置平台提示', async () => {
  const token = 'test-relay-token-12345678901234567890';
  const calls = [];
  const server = createRelayServer({ apiKey: 'zai-key', moonshotApiKey: '', token,
    fetchUpstream: async (url) => { calls.push(url); throw new Error('offline'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Bearer ${token}` };
  try {
    for (const path of ['/v1/models', '/models', '/model']) {
      assert.equal((await fetch(base + path)).status, 401);
    }
    assert.equal(calls.length, 0);
    const list = await (await fetch(base + '/model', { headers })).json();
    assert.deepEqual(list.sources, { zai: 'fallback' });
    assert.ok(list.data.every(model => model.owned_by === 'zai'));
    assert.ok(list.data.some(model => model.id === 'glm-5.4'));
    assert.deepEqual(calls, ['https://api.z.ai/api/paas/v4/models']);
    const missing = await fetch(base + '/v1/chat/completions', { method: 'POST', headers,
      body: JSON.stringify({ model: 'kimi-new', messages: [{}] }) });
    assert.equal(missing.status, 503);
    assert.equal((await missing.json()).error, 'provider_not_configured');
    assert.equal((await fetch(base + '/model', { method: 'POST', headers })).status, 405);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
