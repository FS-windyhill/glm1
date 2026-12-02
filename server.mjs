import { createServer } from 'node:http';
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

// ★★★★★ 多模型私人中转 START ★★★★★
// 固定上游地址，调用者只能提交聊天参数；各平台真实模型 Key 留在 Render 环境变量里。
// ★ 版本名：每次改模型名单或逻辑就换一个新号，部署后在日志和 /healthz 里核对是否生效。
// 1.2.0：动态拉取模型列表、按模型前缀分流，备用名单增加 GLM 5.3 / 5.4。
export const RELAY_VERSION = '1.2.0';
const PROVIDERS = {
  // ★ models 仅作首次拉取失败时的备用名单；新模型不再需要逐个改代码才能转发。
  zai: { url: 'https://api.z.ai/api/paas/v4/chat/completions',
    modelsUrl: 'https://api.z.ai/api/paas/v4/models', prefixes: ['glm-'],
    models: ['glm-5', 'glm-5.1', 'glm-5.2', 'glm-5.3-flash', 'glm-5.3', 'glm-5.4'] },
  moonshot: { url: 'https://api.moonshot.ai/v1/chat/completions',
    modelsUrl: 'https://api.moonshot.ai/v1/models', prefixes: ['kimi-', 'moonshot-v1'],
    models: ['kimi-k3', 'kimi-k2.7-code', 'kimi-k2.6'] }
};
const MAX_BODY_BYTES = 20 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 180000;
const MODEL_CACHE_MS = 5 * 60 * 1000;
const MODEL_RETRY_MS = 60 * 1000;
const MODEL_TIMEOUT_MS = 10000;
const MODEL_PATHS = new Set(['/v1/models', '/models', '/model']);

export function createRelayServer({
  apiKey = process.env.ZAI_API_KEY,
  moonshotApiKey = process.env.MOONSHOT_API_KEY,
  token = process.env.RELAY_TOKEN,
  origins = process.env.ALLOWED_ORIGINS || 'https://795799.xyz,https://www.795799.xyz',
  fetchUpstream = fetch,
  // ★ 注入时钟便于验证缓存到期与故障恢复，生产环境沿用系统时间。
  now = Date.now
} = {}) {
  if ((!apiKey && !moonshotApiKey) || !token || token.length < 32) {
    throw new Error('请设置至少一个平台 API Key，以及至少 32 字符的 RELAY_TOKEN');
  }
  const allowedOrigins = new Set(origins.split(',').map(s => s.trim()).filter(Boolean));
  const digest = value => createHash('sha256').update(value).digest();
  const expectedToken = digest(`Bearer ${token}`);
  const keys = { zai: apiKey, moonshot: moonshotApiKey };
  const catalogs = Object.fromEntries(Object.entries(PROVIDERS).map(([provider, config]) => [provider, {
    models: config.models.map(id => ({ id, object: 'model', owned_by: provider })),
    source: 'fallback', nextRefresh: 0, pending: null
  }]));
  const validModelId = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(id);
  const providerFor = model => {
    // ★ 已知前缀优先，避免另一平台返回同名条目后误用 Key；URL 始终由固定配置决定。
    const entries = Object.entries(PROVIDERS);
    return entries.find(([, config]) => config.prefixes.some(prefix => model.startsWith(prefix))) ||
      entries.find(([provider]) => keys[provider] && catalogs[provider].models.some(item => item.id === model));
  };
  const refreshModels = provider => {
    const catalog = catalogs[provider];
    if (catalog.pending) return catalog.pending;
    if (now() < catalog.nextRefresh) return Promise.resolve();
    // ★ 同平台并发查询共用一次拉取；失败保留上次成功结果，并冷却一分钟，防止反复打上游。
    catalog.pending = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), MODEL_TIMEOUT_MS);
      try {
        const upstream = await fetchUpstream(PROVIDERS[provider].modelsUrl, {
          method: 'GET', redirect: 'manual', signal: controller.signal,
          headers: { Authorization: `Bearer ${keys[provider]}`, Accept: 'application/json' }
        });
        if (!upstream.ok) {
          await upstream.body?.cancel();
          throw new Error('model_list_unavailable');
        }
        const body = await upstream.json();
        if (!Array.isArray(body?.data) || body.data.some(item => !validModelId(item?.id))) {
          throw new Error('invalid_model_list');
        }
        // ★ 只输出必要元数据，不把上游任意字段透给客户端；按 ID 去重，成功的空列表也生效。
        catalog.models = [...new Set(body.data.map(item => item.id))]
          .map(id => ({ id, object: 'model', owned_by: provider }));
        catalog.source = 'upstream';
        catalog.nextRefresh = now() + MODEL_CACHE_MS;
      } catch {
        if (catalog.source === 'upstream') catalog.source = 'cached';
        catalog.nextRefresh = now() + MODEL_RETRY_MS;
        console.warn(JSON.stringify({ event: 'model_list_unavailable', provider, source: catalog.source }));
      } finally {
        clearTimeout(timer);
        catalog.pending = null;
      }
    })();
    return catalog.pending;
  };
  let activeRequests = 0;

  const server = createServer(async (req, res) => {
    const reply = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(value));
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Origin');
    const path = new URL(req.url, 'http://relay.local').pathname;
    // ★ 健康检查仅确认进程可用，不调用 GLM，不消耗模型额度。
    if (path === '/healthz' && req.method === 'GET') return reply(200, { ok: true, version: RELAY_VERSION });
    const origin = req.headers.origin;
    if (origin && !allowedOrigins.has(origin)) return reply(403, { error: 'origin_not_allowed' });
    if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
    if (path !== '/v1/chat/completions' && !MODEL_PATHS.has(path)) return reply(404, { error: 'not_found' });
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.writeHead(204);
      return res.end();
    }
    // ★ CORS 不是鉴权；Worker 没有 Origin，也必须通过独立中转密码检查。
    if (!timingSafeEqual(digest(req.headers.authorization || ''), expectedToken)) {
      return reply(401, { error: 'relay_unauthorized' });
    }
    if (MODEL_PATHS.has(path) && req.method === 'GET') {
      const configured = Object.keys(PROVIDERS).filter(provider => keys[provider]);
      await Promise.all(configured.map(refreshModels));
      // ★ sources 区分真实上游、历史缓存和本地备用名单；列表存在不等于账户一定有调用权限。
      const sources = Object.fromEntries(configured.map(provider => [provider, catalogs[provider].source]));
      const data = configured.flatMap(provider => catalogs[provider].models)
        .filter((model, index, all) => all.findIndex(item => item.id === model.id) === index);
      return reply(200, { object: 'list', data, sources });
    }
    if (path !== '/v1/chat/completions' || req.method !== 'POST') {
      res.setHeader('Allow', MODEL_PATHS.has(path) ? 'GET' : 'POST');
      return reply(405, { error: 'method_not_allowed' });
    }
    // ★ 私人聊天最多同时转发四个请求，避免误触发大量并行任务。
    if (activeRequests >= 4) return reply(429, { error: 'relay_busy' });
    activeRequests++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    const onClose = () => { if (!res.writableFinished) controller.abort(); };
    res.on('close', onClose);
    const id = randomUUID();
    try {
      let bytes = 0;
      const chunks = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) return reply(413, { error: 'request_too_large' });
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return reply(400, { error: 'invalid_json' }); }
      if (!body || typeof body.model !== 'string' || !Array.isArray(body.messages) || !body.messages.length) {
        return reply(400, { error: 'expected_model_and_messages' });
      }
      // ★ 聊天不依赖列表接口在线：GLM / Kimi 新型号按前缀直接转发，由厂商校验权限和型号。
      const entry = validModelId(body.model) && providerFor(body.model);
      if (!entry) return reply(400, { error: 'unsupported_model' });
      const [provider, config] = entry;
      if (!keys[provider]) return reply(503, { error: 'provider_not_configured', provider });
      const upstream = await fetchUpstream(config.url, {
        method: 'POST', redirect: 'manual', signal: controller.signal,
        headers: {
          Authorization: `Bearer ${keys[provider]}`,
          'Content-Type': 'application/json', Accept: 'application/json',
          'Accept-Language': 'en-US,en', 'User-Agent': `TeleWindy-Relay/${RELAY_VERSION}`
        },
        body: JSON.stringify(body)
      });
      // ★ 日志仅保留状态与定位编号；聊天正文、请求头和真实 Key 均不打印。
      console.log(JSON.stringify({ event: 'upstream_response', provider, model: body.model, id, status: upstream.status,
        contentType: upstream.headers.get('content-type'), cfRay: upstream.headers.get('cf-ray') }));
      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel();
        return reply(502, { error: 'upstream_redirect', status: upstream.status, id });
      }
      // ★ 按流转发成功及错误响应，不缓存整段回复；原始 405 可继续用于定位。
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
        'X-Relay-Request-Id': id
      });
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
      else res.end();
    } catch {
      const error = controller.signal.aborted ? 'relay_timeout_or_disconnected' : 'relay_network_error';
      console.warn(JSON.stringify({ event: error, id }));
      if (!res.headersSent && !res.destroyed) reply(controller.signal.aborted ? 504 : 502, { error, id });
      else res.destroy();
    } finally {
      clearTimeout(timer);
      res.off('close', onClose);
      activeRequests--;
    }
  });
  // ★ 启动日志只展示备用名单；真实动态列表以鉴权后的 /v1/models 为准。
  server.relayInfo = { version: RELAY_VERSION, fallbackModels: Object.keys(PROVIDERS)
    .filter(provider => keys[provider]).flatMap(provider => PROVIDERS[provider].models) };
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createRelayServer();
  server.listen(Number(process.env.PORT || 10000), '0.0.0.0', () => console.log(JSON.stringify({
    event: 'multi_model_relay_ready', ...server.relayInfo
  })));
}
// ★★★★★ 多模型私人中转 END ★★★★★
