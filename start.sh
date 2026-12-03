#!/bin/sh
cd "$(dirname "$0")"
command -v node >/dev/null 2>&1 || { echo "  [错误] 没找到 node，请先安装 Node.js 18 以上版本"; exit 1; }
echo ""
echo "  AGENT 战术大屏 · 实时服务"
echo "  ----------------------------------------"
exec node server.js
