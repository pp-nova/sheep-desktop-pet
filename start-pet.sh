#!/bin/bash
# ============================================================
# 小绵羊桌宠 - 伴随启动脚本（Windows Git Bash / macOS / Linux 通用）
# 用法：bash start-pet.sh            正常启动（显示窗口）
#       bash start-pet.sh --hidden   隐形预热
# 特性：用 HTTP 端口探活（不依赖 pgrep），幂等启动
# 诊断：日志写到系统临时目录 deskpet-launch.log
# ============================================================

PET_DIR="$(cd "$(dirname "$0")" && pwd)"
TMP_BASE="${TMPDIR:-/tmp}"
LOG_FILE="$TMP_BASE/deskpet.log"
DIAG_LOG="$TMP_BASE/deskpet-launch.log"

# 1. 探活：端口 18920 有响应说明桌宠已在运行
if curl -s -m 1 -X POST http://127.0.0.1:18920/state \
  -H "Content-Type: application/json" -d '{"state":"idle"}' > /dev/null 2>&1; then
  echo "[$(date '+%H:%M:%S')] 桌宠已在运行，跳过启动" >> "$DIAG_LOG"
  exit 0
fi

# 2. 找 electron 命令（项目本地优先，其次全局）
ELECTRON_CMD=""
if [ -x "$PET_DIR/node_modules/.bin/electron" ]; then
  ELECTRON_CMD="$PET_DIR/node_modules/.bin/electron"
elif command -v electron &> /dev/null; then
  ELECTRON_CMD="electron"
else
  echo "[$(date '+%H:%M:%S')] ✗ 找不到 electron，请先 npm install" >> "$DIAG_LOG"
  exit 1
fi

EXTRA_ARGS="--no-sandbox --disable-gpu"
if [ "$1" = "--hidden" ]; then
  EXTRA_ARGS="$EXTRA_ARGS --hidden"
fi

echo "[$(date '+%H:%M:%S')] 开始启动 | electron:$ELECTRON_CMD | 参数:[$EXTRA_ARGS]" >> "$DIAG_LOG"

# 3. 后台启动（清除继承的 Node 环境变量，避免 Electron 以 Node 模式运行）
cd "$PET_DIR" || exit 1
env -u NODE_OPTIONS -u ELECTRON_RUN_AS_NODE \
  "$ELECTRON_CMD" . $EXTRA_ARGS > "$LOG_FILE" 2>&1 &
PET_PID=$!
echo "[$(date '+%H:%M:%S')] 进程 PID: $PET_PID" >> "$DIAG_LOG"

# 4. 后台等待端口就绪（最多 6 秒）
(
  for i in $(seq 1 30); do
    if curl -s -m 1 -X POST http://127.0.0.1:18920/state \
      -H "Content-Type: application/json" -d '{"state":"idle"}' > /dev/null 2>&1; then
      echo "[$(date '+%H:%M:%S')] 桌宠就绪" >> "$DIAG_LOG"
      break
    fi
    sleep 0.2
  done
) &

exit 0
