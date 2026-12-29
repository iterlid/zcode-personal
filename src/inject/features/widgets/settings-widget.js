// 仪表盘组件「设置」（过渡保留）：内容在 settings-view.js 共享，
// 日常入口是侧栏「个人面板」打开的紧凑对话框（personal-panel.js）。
import { registerWidget } from '../dashboard.js';
import { renderSettingsView } from '../settings-view.js';

registerWidget('设置', {
  title: '设置',
  w: 8,
  h: 8,
  render(body) {
    renderSettingsView(body);
  },
});
