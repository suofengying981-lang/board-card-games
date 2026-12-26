#!/bin/bash
set -e

FNOS_IP="${FNOS_IP:-}"
CLUSTER_TOKEN="${CLUSTER_TOKEN:-}"
PORT="${PORT:-18080}"
REPO_URL="https://github.com/suofengying981-lang/board-card-games.git"
INSTALL_DIR="$HOME/board-card-games"

if [ -z "$FNOS_IP" ]; then
    echo "[-] 请先设置 FNOS_IP（例如: FNOS_IP=<NAS_IP> CLUSTER_TOKEN=<TOKEN> bash setup_fnos.sh）"
    exit 1
fi

if [ -z "$CLUSTER_TOKEN" ]; then
    TOKEN_FILE="$HOME/.cluster_token"
    if [ -f "$TOKEN_FILE" ]; then
        CLUSTER_TOKEN="$(cat "$TOKEN_FILE")"
    else
        CLUSTER_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))')"
        umask 077
        printf '%s' "$CLUSTER_TOKEN" > "$TOKEN_FILE"
        echo "[*] 已生成并保存访问令牌到: $TOKEN_FILE（权限 600）"
    fi
fi
export CLUSTER_TOKEN

echo "========================================================"
echo "  [飞牛 OS] 调度中央控制台一键安装部署"
echo "  绑定地址: $FNOS_IP:$PORT"
echo "========================================================"

# 1. 检查 Python 3
if ! command -v python3 &> /dev/null; then
    echo "[-] 未检测到 python3，请在飞牛系统终端执行: apt update && apt install -y python3"
    exit 1
fi

# 2. 拉取或更新仓库
if [ -d "$INSTALL_DIR" ]; then
    echo "[*] 更新现有仓库: $INSTALL_DIR"
    cd "$INSTALL_DIR"
    git pull origin main || true
else
    echo "[*] 克隆项目仓库到: $INSTALL_DIR"
    git clone "$REPO_URL" "$INSTALL_DIR"
    cd "$INSTALL_DIR"
fi

cd "$INSTALL_DIR/cluster"

# 3. 停止已有进程
pkill -f "cluster_manager.py" || true
pkill -f "agent_node.py.*fnOS-NAS" || true

# 4. 启动中央 Web 控制台（仅绑定指定网卡 IP，启用 Token 鉴权）
echo "[*] 启动中央调度控制台 ($FNOS_IP:$PORT)..."
nohup python3 cluster_manager.py --host "$FNOS_IP" --port "$PORT" > manager.log 2>&1 &

# 5. 启动飞牛 OS 自身算力 Agent（可挂机跑推演生数据）
echo "[*] 启动飞牛本地算力节点 Agent..."
nohup python3 agent_node.py --server "http://$FNOS_IP:$PORT" --name "fnOS-NAS" > agent.log 2>&1 &

sleep 2

# 6. 验证
if ps aux | grep -v grep | grep -q "cluster_manager.py"; then
    echo ""
    echo "========================================================"
    echo "  [✓] 飞牛 OS 控制台部署成功！"
    echo "  访问地址: http://$FNOS_IP:$PORT"
    echo "  提示: 请从 \$HOME/.cluster_token 获取访问令牌并在页面/Agent 中填入"
    echo "========================================================"
else
    echo "[-] 启动失败，请检查 cluster/manager.log 日志内容"
fi
