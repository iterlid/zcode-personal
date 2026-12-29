// 注入入口。宿主注入的完整脚本 = file:// 护栏 + 引导头 + 本 bundle（esbuild 打成 IIFE）。
// 幂等守卫：同一启动器、同一代次（token 与 gen 都相同）重复注入直接跳过；
// 启动器换了或重新加载了构建（token 或 gen 不同）刷新页面让新脚本接管，30 秒内最多刷 2 次防循环。
import { startBadge } from './features/badge.js';
import { startEnhanceMarks } from './features/enhance-marks.js';
import { startDashboard } from './features/dashboard.js';
import { startPersonalPanel } from './features/personal-panel.js';
import { startContextPop } from './features/context-pop.js';
import { startSessionFailover } from './features/session-failover.js';
import { startPanelEntry } from './features/panel-entry.js';
import { startSettingsPage } from './features/settings-page.js';
import { startSettingsNavFold } from './features/settings-nav-fold.js';
import { startPluginPanelsEntry } from './features/plugin-panels-entry.js';
import { startPluginCuration } from './features/plugin-curation.js';
import { startSessionLinks } from './features/session-links.js';
import { startProjectMenu } from './features/project-menu.js';
import { startProviderModels } from './features/provider-models.js';
import { startPromptEnhance } from './features/prompt-enhance.js';
// 组件模块只做注册（副作用导入），要在仪表盘启动前生效
// （打开面板/快捷操作/插件编排已搬回原生界面原地，仪表盘只留便签/订阅额度/插件面板/设置）
import './features/widgets/quota.js';
import './features/widgets/plugin-panel.js';
import './features/widgets/settings-widget.js';

(() => {
  const boot = () => window.__ZCODE_PERSONAL__;
  if (!boot()) return; // 没有引导头，不是我们的注入

  if (window.__zcperInjected) {
    if (window.__zcperBootedToken === boot().token && window.__zcperBootedGen === (boot().gen || 0)) return;
    try {
      const key = 'zcper-reload-guard';
      const now = Date.now();
      const hist = JSON.parse(sessionStorage.getItem(key) || '[]').filter((t) => now - t < 30000);
      if (hist.length >= 2) return;
      hist.push(now);
      sessionStorage.setItem(key, JSON.stringify(hist));
    } catch {
      return;
    }
    location.reload();
    return;
  }
  window.__zcperInjected = true;
  window.__zcperBootedAt = performance.now(); // 距页面打开过了多久才注入：接近 0 说明赶在新文档创建之初就生效了
  window.__zcperBootedToken = boot().token;
  window.__zcperBootedGen = boot().gen || 0;

  const start = () => {
    // 每个功能独立容错：单个失败不影响其他功能
    const run = (name, fn) => {
      try {
        fn();
      } catch (err) {
        console.warn('[zcper] 功能启动失败:', name, err);
      }
    };
    run('badge', startBadge);
    run('enhanceMarks', startEnhanceMarks);
    run('dashboard', startDashboard);
    run('personalPanel', startPersonalPanel);
    run('contextPop', startContextPop);
    run('panelEntry', startPanelEntry);
    run('settingsPage', startSettingsPage);
    run('settingsNavFold', startSettingsNavFold);
    run('pluginPanelsEntry', startPluginPanelsEntry);
    run('pluginCuration', startPluginCuration);
    run('sessionFailover', startSessionFailover);
    run('sessionLinks', startSessionLinks);
    run('projectMenu', startProjectMenu);
    run('providerModels', startProviderModels);
    run('promptEnhance', startPromptEnhance);
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
