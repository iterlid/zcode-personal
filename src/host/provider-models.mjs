// 向供应商拉取模型列表：「模型设置」里添加模型时的「获取供应商模型」按钮用。
// 接口地址和密钥由页面从设置页上正在填的内容读出来传过来（可能是还没保存的新供应商），
// 只用于这一次请求：不落盘、不写日志；报错信息里出现密钥时替换成 ***。
// 接口格式与应用的取值一致：anthropic-messages、openai-chat-completions、openai-responses、
// google-interactions、google-generative-ai，都是在接口地址后面接 /models（Anthropic 格式的地址先规范到
// 以 /v1 结尾）。界面读不准格式时传 auto：先按 OpenAI 的写法试，再按 Anthropic 的写法试。
const FORMATS = ['anthropic-messages', 'openai-chat-completions', 'openai-responses', 'google-interactions', 'google-generative-ai'];
const TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 3; // 只跟随同一域名下的跳转：跨域跳转会把密钥带给别的服务器
const MAX_PAGES = 5; // Anthropic 与 Google 的列表接口分页

function mask(text, secret) {
  const s = String(text ?? '');
  return secret && s.includes(secret) ? s.split(secret).join('***') : s;
}

// 校验接口地址，去掉末尾的斜杠和查询串
function parseBaseUrl(baseUrl) {
  let u;
  try {
    u = new URL(String(baseUrl ?? '').trim());
  } catch {
    throw new Error('接口地址不是完整的网址');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('接口地址只支持 http 和 https');
  if (u.username || u.password) throw new Error('接口地址里不能带账号密码');
  return u;
}

const withPath = (u0, p) => {
  const u = new URL(u0);
  u.pathname = p;
  u.search = '';
  u.hash = '';
  return u;
};

// 这次要请求的地址（可能有好几个候选，依次去试）和请求头
export function buildRequests(baseUrl, apiFormat) {
  const u0 = parseBaseUrl(baseUrl);
  const base = u0.pathname.replace(/\/+$/, '');
  const google = apiFormat === 'google-interactions' || apiFormat === 'google-generative-ai';
  const anthropic = apiFormat === 'anthropic-messages';
  const headers = { accept: 'application/json' };
  let urls;
  if (google) {
    urls = [withPath(u0, `${base}/models`)];
  } else if (anthropic) {
    urls = [withPath(u0, `${/\/v1$/.test(base) ? base : `${base}/v1`}/models`)];
  } else if (apiFormat === 'auto') {
    urls = [withPath(u0, `${base}/models`)];
    if (!/\/v1$/.test(base)) urls.push(withPath(u0, `${base}/v1/models`));
    // 两种写法的请求头一起带上：OpenAI 一类看 authorization，Anthropic 一类看 x-api-key，多带的无害
    headers['anthropic-version'] = '2023-06-01';
  } else {
    urls = [withPath(u0, `${base}/models`)];
  }
  return { urls, headers };
}

const headersFor = (headers, apiFormat, key) => {
  const google = apiFormat === 'google-interactions' || apiFormat === 'google-generative-ai';
  const h = { ...headers };
  if (google) h['x-goog-api-key'] = key;
  else {
    h.authorization = `Bearer ${key}`;
    if (apiFormat === 'anthropic-messages' || apiFormat === 'auto') h['x-api-key'] = key;
  }
  return h;
};

const sameOrigin = (a, b) => a.protocol === b.protocol && a.host === b.host;

// 只跟随同一域名下的跳转，带原来的请求头。返回 null 表示这个地址不存在（404、405），可以换下一个候选
async function getFollowing(url, init, secret) {
  let current = url;
  for (let hop = 0; ; hop += 1) {
    const res = await fetch(current, { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.body?.cancel?.();
      if (!location) throw new Error(`接口返回了跳转（${res.status}）但没有目标地址`);
      const next = new URL(location, current);
      if (!sameOrigin(next, url)) throw new Error(`接口跳转到了别的域名（${next.host}），已停止，免得把密钥发给别的服务器`);
      if (hop >= MAX_REDIRECTS) throw new Error('接口跳转次数太多');
      current = next;
      continue;
    }
    if (res.status === 404 || res.status === 405) {
      await res.body?.cancel?.();
      return null;
    }
    if (!res.ok) {
      const snippet = mask((await res.text().catch(() => '')), secret).replace(/\s+/g, ' ').slice(0, 200);
      throw new Error(`接口返回 ${res.status}${snippet ? `：${snippet}` : ''}`);
    }
    return res;
  }
}

// 认 data（OpenAI、Anthropic）、models（Google）两种写法，也认直接给数组的；
// 每项可以是字符串，或带 id / model / model_name / name 的对象，显示名认 display_name 或 displayName
export function parseModels(payload, apiFormat) {
  const google = apiFormat === 'google-interactions' || apiFormat === 'google-generative-ai';
  const list = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
      ? payload.models
      : Array.isArray(payload)
        ? payload
        : null;
  if (!list) throw new Error('接口返回里没有模型列表（没找到 data 或 models 字段）');
  const out = new Map();
  for (const item of list) {
    if (typeof item === 'string') {
      if (item.trim()) out.set(item.trim(), '');
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    let id = item.id ?? item.model ?? item.model_name ?? item.name;
    if (typeof id !== 'string' || !id.trim()) continue;
    id = id.trim();
    if (google && id.startsWith('models/')) id = id.slice('models/'.length); // Google 的 name 形如 models/gemini-…
    const rawLabel = item.display_name ?? item.displayName ?? item.name;
    const label = typeof rawLabel === 'string' && rawLabel.trim() && rawLabel.trim() !== id ? rawLabel.trim() : '';
    if (!out.has(id)) out.set(id, label);
  }
  return [...out].map(([id, name]) => ({ id, name }));
}

export async function fetchProviderModels({ baseUrl, apiKey, apiFormat }) {
  const key = String(apiKey ?? '').trim();
  const format = FORMATS.includes(apiFormat) ? apiFormat : 'auto';
  if (!key) throw new Error('密钥是空的');
  const { urls, headers } = buildRequests(baseUrl, format);
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let models = null;
  let truncated = false;
  try {
    for (const first of urls) {
      const got = await listAll(first, headersFor(headers, format, key), signal, key, format);
      if (got) {
        ({ models, truncated } = got);
        break;
      }
    }
  } catch (err) {
    const text = err?.name === 'TimeoutError' ? `接口在 ${TIMEOUT_MS / 1000} 秒内没有返回` : err?.message || String(err);
    throw new Error(mask(text, key));
  }
  if (!models) throw new Error(`模型列表接口不存在（试过 ${urls.map((u) => u.pathname).join(' 和 ')}），请核对接口地址和接口格式`);
  const seen = new Set();
  const unique = models.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
  unique.sort((a, b) => a.id.localeCompare(b.id, 'en', { sensitivity: 'base' }));
  return { models: unique, truncated };
}

// 取一个地址上的全部分页。地址不存在（404、405）时返回 null
async function listAll(first, headers, signal, secret, format) {
  let models = [];
  let truncated = false;
  let url = first;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const res = await getFollowing(url, { headers, signal }, secret);
    if (!res) return null;
    const payload = await res.json().catch(() => null);
    if (!payload || typeof payload !== 'object') throw new Error('接口返回的不是 JSON');
    models = models.concat(parseModels(payload, format));
    // Anthropic：has_more 为真时用最后一条的编号取下一页；Google：nextPageToken
    const last = payload?.data?.[payload.data.length - 1]?.id;
    if (payload?.has_more && last) {
      url = new URL(first);
      url.searchParams.set('after_id', String(last));
      if (page === MAX_PAGES - 1) truncated = true;
      continue;
    }
    if (payload?.nextPageToken) {
      url = new URL(first);
      url.searchParams.set('pageToken', String(payload.nextPageToken));
      if (page === MAX_PAGES - 1) truncated = true;
      continue;
    }
    break;
  }
  return { models, truncated };
}
