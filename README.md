# zcode-personal

个人版 ZCode 桌面客户端增强。在 ZCode 界面里直接看订阅额度、签到、用重置卡；会话因额度用完停下时自动接着跑。不修改 ZCode 的任何客户端文件。

> 非官方项目，与 ZCode 以及智谱、Z.ai 没有关联。

## 功能

- 环状弹窗里看额度：悬停或点击输入框旁的环状图标，弹窗末尾多出当前订阅的剩余额度、签到入口和输出速率。
- MiniMax 签到与重置卡：在弹窗或个人面板里签到；有重置卡时点两下用掉一张，额度恢复满额。
- 智能继续：会话因额度用完停下时，等额度恢复后自动继续，可以按会话勾选切换候选模型、自动使用重置。
- 个人面板：所有功能的设置集中在一处，改动即时生效。
- 小功能：会话编号显示成任务名并可点击跳转；项目菜单里「打开文件夹」「复制路径」；添加模型时「获取供应商模型」；「增强提示词」一键改写提问。
- 插件面板与推荐列表：「打开」页里把插件面板加到「我的面板」；推荐列表可置顶或隐藏。

## 安装

需要 Linux、ZCode 桌面版（界面结构按 4.2.1 适配）和 Node.js 22 或更高版本。

```bash
git clone https://github.com/iterlid/zcode-personal.git
cd zcode-personal
npm install
npm run build
./bin/zcode-personal
```

## 使用

```bash
./bin/zcode-personal            # 启动带增强的 ZCode
./bin/zcode-personal --reload   # 重新构建后，让界面换用新构建
./bin/zcode-personal --restart  # 重启启动器
./bin/zcode-personal --stop     # 停掉启动器，ZCode 不受影响
```

各项功能在「个人面板」里开关：点侧栏的「个人面板」，或者 ZCode 设置页左侧导航末尾的「个人面板」。想用不带增强的原版，从原来的入口启动 ZCode 即可。启动器会让 ZCode 带调试端口运行，只适合在个人电脑上使用。

CDP 客户端复用自 [duanluan/zcode-pro](https://github.com/duanluan/zcode-pro)（Apache-2.0）。
