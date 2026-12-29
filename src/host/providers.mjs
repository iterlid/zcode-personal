// v2 provider 注册表的脱敏读取：给注入侧提供「模型 → provider → baseURL」的解析依据。
// 只输出 name/baseURL/models/kind，绝不输出 apiKey（密钥留在宿主，页面永远拿不到）。
import fs from 'node:fs';
import path from 'node:path';

export function loadProviderRegistry(dataRoot) {
  const file = path.join(dataRoot, 'v2', 'config.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const out = [];
    for (const [id, prov] of Object.entries(raw.provider || {})) {
      if (!prov || typeof prov !== 'object') continue;
      out.push({
        id,
        name: prov.name || id,
        kind: prov.kind || '',
        source: prov.source || '',
        baseURL: prov.options?.baseURL || '',
        models: Object.keys(prov.models || {}),
      });
    }
    return { providers: out, updatedAt: Date.now() };
  } catch {
    return { providers: [], updatedAt: Date.now() };
  }
}
