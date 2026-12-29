// 只查未定义标识符：构建工具不做这种语义检查，引用了不存在的变量要到运行时才炸
const browser = ['window','document','location','sessionStorage','localStorage','fetch','MutationObserver','CSS','CustomEvent','Event','InputEvent','KeyboardEvent','MouseEvent','Element','Node','setTimeout','clearTimeout','setInterval','clearInterval','requestAnimationFrame','cancelAnimationFrame','getComputedStyle','crypto','console','navigator','URL','URLSearchParams','HTMLElement','HTMLTextAreaElement','HTMLInputElement','DOMException','ResizeObserver','IntersectionObserver','Image','Blob','File','FileReader','Response','Request','Headers','AbortController','structuredClone','queueMicrotask','performance','history','JSON','Math','Date','Promise','Map','Set','WeakMap','WeakSet','Object','Array','String','Number','Boolean','Error','TypeError','RegExp','Symbol','parseInt','parseFloat','isFinite','NaN','undefined','Reflect','Proxy','BigInt','Intl'];
const node = ['process','Buffer','console','setTimeout','clearTimeout','setInterval','clearInterval','fetch','URL','URLSearchParams','WebSocket','AbortController','AbortSignal','structuredClone','TextDecoder','TextEncoder','globalThis','queueMicrotask','Intl'];
const readonly = (list) => Object.fromEntries(list.map((k) => [k, 'readonly']));
export default [
  { files: ['src/inject/**/*.js'], languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: readonly(browser) }, rules: { 'no-undef': 'error' } },
  { files: ['src/host/**/*.mjs'], languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: readonly([...node, ...browser]) }, rules: { 'no-undef': 'error' } },
];
