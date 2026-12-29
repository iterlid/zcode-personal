// 注入侧公共工具：宿主回调（rpc）、配置读取与缓存、DOM 小工具。
// boot 信息由宿主注入的引导头提供：window.__ZCODE_PERSONAL__ = {helperUrl, token, features, gen}

export function liveBoot() {
  // 每次实时读：宿主重启换 token 后重注入只更新全局变量，旧闭包实时读才能对上
  return window.__ZCODE_PERSONAL__ || null;
}

export function rpc(path, options = {}) {
  const boot = liveBoot();
  if (!boot?.helperUrl) return Promise.reject(new Error('缺少引导头，无法回调宿主服务'));
  const headers = { 'x-zcper-token': boot.token || '' };
  let body;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  return fetch(boot.helperUrl + path, { method: options.method || 'GET', headers, body })
    .then(async (res) => {
      if (!res.ok) throw new Error(`宿主接口 ${res.status}: ${path}`);
      return res.json();
    })
    .then((value) => {
      window.dispatchEvent(new CustomEvent('zcper:helper-up'));
      return value;
    })
    .catch((err) => {
      // 网络层失败说明后台服务没在跑（启动器退出了）。广播出去让界面标志变红提示；
      // 接口返回的错误码不属于这种情况
      if (err instanceof TypeError) window.dispatchEvent(new CustomEvent('zcper:helper-down'));
      throw err;
    });
}

// 配置读取：3 秒缓存 + 并发合并；保存方派发 zcper:config-changed 事件后用 force 重拉
let configCache = { value: null, at: 0 };
let configInflight = null;

export function getConfig(force = false) {
  const now = Date.now();
  if (!force && configCache.value && now - configCache.at < 3000) return Promise.resolve(configCache.value);
  if (!force && configInflight) return configInflight;
  configInflight = rpc('/config')
    .then((value) => {
      configCache = { value, at: Date.now() };
      return value;
    })
    .finally(() => {
      configInflight = null;
    });
  return configInflight;
}

// 保存一段配置（按顶层键合并），成功后同步本地缓存并广播变更事件
export function saveConfigPatch(segment) {
  return rpc('/config', { method: 'POST', body: segment }).then((value) => {
    configCache = { value, at: Date.now() };
    window.dispatchEvent(new CustomEvent('zcper:config-changed'));
    return value;
  });
}

export function onConfigChanged(fn) {
  window.addEventListener('zcper:config-changed', fn);
  return () => window.removeEventListener('zcper:config-changed', fn);
}

export function debounce(fn, ms) {
  let timer = 0;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
  wrapped.cancel = () => clearTimeout(timer);
  return wrapped;
}

// 页面变动后延迟执行，已有一次在等就不重设。与 debounce 的区别：页面持续变动时
// （模型输出中、别的功能在改节点）debounce 的定时器会被一直重设、永远轮不到执行。
export function scheduleOnce(fn, ms) {
  let timer = 0;
  const wrapped = (...args) => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = 0;
      fn(...args);
    }, ms);
  };
  wrapped.cancel = () => {
    clearTimeout(timer);
    timer = 0;
  };
  return wrapped;
}

// 建 DOM 元素的小工具：h('div', {class:'x', onclick: fn}, [children])
export function h(tag, attrs = {}, children = []) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, String(v));
  }
  for (const c of Array.isArray(children) ? children : [children]) {
    if (c === undefined || c === null) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}
