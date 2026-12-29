#!/usr/bin/env bash
# 安装/卸载「ZCode 个人版」桌面应用入口（应用菜单图标）
# 用法: setup-desktop.sh [uninstall]
set -euo pipefail

APP_DIR=$(cd "$(dirname "$0")/.." && pwd)
DESKTOP_FILE="$HOME/.local/share/applications/zcode-personal.desktop"
ICON_SRC="$APP_DIR/assets/icon.png"
ICON_DST="$HOME/.local/share/icons/zcode-personal.png"

if [ "${1:-}" = "uninstall" ]; then
  rm -f "$DESKTOP_FILE" "$ICON_DST"
  update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
  echo "已移除桌面入口与图标"
  exit 0
fi

[ -f "$ICON_SRC" ] || { echo "缺少图标: $ICON_SRC" >&2; exit 1; }
mkdir -p "$HOME/.local/share/applications" "$HOME/.local/share/icons"
cp "$ICON_SRC" "$ICON_DST"

cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Name=ZCode 个人版
Exec=$APP_DIR/bin/zcode-personal
Terminal=false
Type=Application
Icon=zcode-personal
StartupWMClass=ZCode
Comment=个人增强版：额度徽章、智能继续、仪表盘与上下文弹窗增强
Categories=Development;
EOF

update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
command -v desktop-file-validate >/dev/null 2>&1 && desktop-file-validate "$DESKTOP_FILE" || true
echo "已安装「ZCode 个人版」应用入口: $DESKTOP_FILE"
