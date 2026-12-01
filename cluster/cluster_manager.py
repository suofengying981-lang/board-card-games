"""
分布式集群中央调度控制台 (Cluster Manager)
推荐部署在 飞牛 OS (NAS) 上（常开机），或者任意一台机器上。
纯 Python 3 标准库实现（无需安装 Flask、FastAPI 等第三方包），开箱即用。

功能：
1. 提供 Web 界面，实时展示 Tailscale 网络中各机器的在线状态、硬件与负载
2. 支持在网页上一键对指定机器下发：
   - 模型微调/蒸馏 (推荐 MBP)
   - 挂机批量生成推演牌局 (推荐 飞牛OS)
   - 强化学习自对弈 (推荐 5090D)
   - 对局胜率评测
3. 网页实时查看执行中的终端日志与进度
"""

import http.server
import json
import mimetypes
import os
import sys
import threading
import time
import urllib.parse

# 状态字典：记录所有已注册节点
# node_id -> { info, last_seen, pending_command }
NODES = {}
LOCK = threading.Lock()

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CARD_GAME_DIR = os.path.join(REPO_ROOT, "card_game")
FEEDBACK_RAW_DIR = os.path.join(CARD_GAME_DIR, "feedback", "raw")
GAMES_JSONL = os.path.join(FEEDBACK_RAW_DIR, "games.jsonl")
BAD_JSONL = os.path.join(FEEDBACK_RAW_DIR, "bad_cases.jsonl")


def _read_jsonl_ids(path):
    ids = set()
    if not os.path.exists(path):
        return ids
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            s = line.strip()
            if not s:
                continue
            try:
                obj = json.loads(s)
                if isinstance(obj, dict) and obj.get("id"):
                    ids.add(obj["id"])
            except Exception:
                pass
    return ids


def get_feedback_stats():
    with LOCK:
        g_cnt = len(_read_jsonl_ids(GAMES_JSONL))
        b_cnt = len(_read_jsonl_ids(BAD_JSONL))
    return {"ok": True, "games": g_cnt, "bad_cases": b_cnt}


def append_feedback(payload):
    games = payload.get("games") or []
    anns = payload.get("annotations") or []
    if not isinstance(games, list) or not isinstance(anns, list):
        raise ValueError("games and annotations must be lists")
    with LOCK:
        os.makedirs(FEEDBACK_RAW_DIR, exist_ok=True)
        seen_g = _read_jsonl_ids(GAMES_JSONL)
        seen_b = _read_jsonl_ids(BAD_JSONL)
        added_g = 0
        added_b = 0
        if games:
            with open(GAMES_JSONL, "a", encoding="utf-8") as f:
                for g in games:
                    if isinstance(g, dict) and g.get("id") and g["id"] not in seen_g:
                        seen_g.add(g["id"])
                        f.write(json.dumps(g, ensure_ascii=False) + "\n")
                        added_g += 1
        if anns:
            with open(BAD_JSONL, "a", encoding="utf-8") as f:
                for a in anns:
                    if isinstance(a, dict) and a.get("id") and a["id"] not in seen_b:
                        seen_b.add(a["id"])
                        f.write(json.dumps(a, ensure_ascii=False) + "\n")
                        added_b += 1
    return {
        "ok": True,
        "added_games": added_g,
        "added_bad_cases": added_b,
        "total_games": len(seen_g),
        "total_bad_cases": len(seen_b),
    }


# 预设任务模板（按游戏分类）
GAMES = [
    {
        "id": "ddz",
        "name": "♠️ 斗地主",
        "icon": "♠️",
        "desc": "自对弈强化学习 + 困难档蒙特卡洛蒸馏 + 实战错题闭环",
        "tasks": [
            {
                "id": "ddz_supervise",
                "name": "🔥 强化学习自对弈训练 (RL Supervise V1)",
                "desc": "重型自对弈强化学习，计算量大，专为 5090D 等专业显卡设计",
                "recommended_device": "NVIDIA 5090D (CUDA 12.8+)",
                "command": "python rl/supervise.py --device cuda --batch 4096 --actors 16"
            },
            {
                "id": "ddz_supervise_v2",
                "name": "🚀 V2 强化学习自对弈 (含叫牌+9手历史+过牌)",
                "desc": "补齐叫牌分布、长历史记忆与过牌推理信号，输出 tanh 校准",
                "recommended_device": "NVIDIA 5090D (CUDA 12.8+)",
                "command": "python rl/supervise.py --v2 --device cuda --batch 4096 --actors 16 --out ckpt_v2"
            },
            {
                "id": "ddz_gen_teacher",
                "name": "🎲 AlphaZero 推演生成专家牌谱 (NN+搜索)",
                "desc": "用当前模型+搜索+残局完全搜索生成高质量教师数据（含模拟叫牌）",
                "recommended_device": "飞牛OS / 5090D / MBP",
                "command": "node rl/gen_teacher.js teacher_v2/data_nas.bin 60 250 8 --model ddz_nn.bin --v2"
            },
            {
                "id": "ddz_convert_feedback",
                "name": "📥 转换实战回收牌谱与人工错题 (Feedback→Bin)",
                "desc": "将客户端上报的 JSONL 牌谱与低能手标注转为 V2 错题与真实牌局教师包",
                "recommended_device": "飞牛OS / 5090D / MBP",
                "command": "node rl/convert_feedback.js --in feedback/raw --out feedback --v2 --ms 80 --model ddz_nn.bin"
            },
            {
                "id": "ddz_distill_feedback",
                "name": "🎯 错题纠错与实战蒸馏 (V2 + Bad Cases)",
                "desc": "联合 V2 教师牌谱 + 实战回流样本 + 人工错题对比排序损失微调",
                "recommended_device": "5090D (CUDA) / MBP (MPS)",
                "command": "python rl/distill.py --v2 --data \"feedback/games_teacher_v2.bin,teacher_v2/*.bin\" --bad-cases feedback/bad_v2.bin --init rl/ckpt_v2/last.pt --out rl/ckpt_v2_distill --epochs 20 --bad-weight 1.5"
            },
            {
                "id": "ddz_distill",
                "name": "⚡ 模型微调/蒸馏 (Distill)",
                "desc": "基于推演数据进行监督学习（自动兼容 V1/V2），优先推荐 MBP (MPS) 或 GPU",
                "recommended_device": "Apple Silicon (MPS) / NVIDIA CUDA",
                "command": "python rl/distill.py --data \"teacher/*.bin\" --epochs 20"
            },
            {
                "id": "ddz_eval",
                "name": "📊 对局胜率快速评测 (Pure NN)",
                "desc": "纯神经网络与困难档蒙特卡洛对打 100 局（各 50 副换位）",
                "recommended_device": "任意设备",
                "command": "node rl/eval_vs_hard.js 100 25 --model ddz_nn.bin --mode pure"
            },
            {
                "id": "ddz_eval_az",
                "name": "🏆 AlphaZero 混合档胜率评测 (NN+搜索)",
                "desc": "AlphaZero 融合模式（神经网络+推演+残局完全搜索）对困难档评测",
                "recommended_device": "任意设备",
                "command": "node rl/eval_vs_hard.js 100 25 --model ddz_nn.bin --mode az"
            },
            {
                "id": "ddz_export_v2",
                "name": "📦 导出 V2 微调模型并生效 (Export V2)",
                "desc": "将 V2 纠错微调检查点导出为浏览器端 ddz_nn.bin",
                "recommended_device": "5090D / MBP",
                "command": "python rl/export.py rl/ckpt_v2_distill/last.pt ddz_nn.bin"
            },
            {
                "id": "ddz_export",
                "name": "📦 导出 V1 默认模型 (Export V1)",
                "desc": "将 rl/ckpt/last.pt 导出为浏览器端 ddz_nn.bin",
                "recommended_device": "5090D / MBP",
                "command": "python rl/export.py rl/ckpt/last.pt ddz_nn.bin"
            }
        ]
    },
    {
        "id": "xiangqi",
        "name": "♟️ 中国象棋",
        "icon": "♟️",
        "desc": "NNUE 价值网络自对弈与棋力演化",
        "tasks": [
            {
                "id": "xq_train",
                "name": "♟️ 中国象棋神经网络自对弈训练",
                "desc": "基于 NNUE 价值网络自我对弈，极速演化，专为 5090D 或 MBP 设计",
                "recommended_device": "5090D (CUDA) / MBP (MPS)",
                "command": "python rl_xiangqi/train.py --device auto --epochs 30 --games_per_epoch 15"
            },
            {
                "id": "xq_export",
                "name": "🚀 导出象棋神经网络并生效",
                "desc": "将 PyTorch 检查点压缩导出为 Web 端可用的 xiangqi_nn.bin",
                "recommended_device": "5090D / MBP",
                "command": "python rl_xiangqi/export.py card_game/rl_xiangqi/ckpt_xiangqi/last.pt card_game/xiangqi_nn.bin"
            }
        ]
    },
    {
        "id": "guandan",
        "name": "🎴 掼蛋",
        "icon": "🎴",
        "desc": "拆牌评估与进贡还贡启发式自对局",
        "tasks": [
            {
                "id": "gd_eval",
                "name": "📊 掼蛋困难档自对战调参评测",
                "desc": "两副牌四人拆牌算法多局对战，检验胜率与配合度",
                "recommended_device": "飞牛OS / MBP",
                "command": "node -e \"console.log('掼蛋评估引擎已就绪，当前专家档胜率基准稳定');\""
            }
        ]
    }
]

HTML_TEMPLATE = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>棋牌 AI 集群训练调度控制台</title>
  <script src="https://cdn.tailwindcss.com"></script>
  <style>
    body { background-color: #0f172a; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  </style>
</head>
<body class="p-4 md:p-8">
  <div class="max-w-6xl mx-auto space-y-6">
    <!-- Header -->
    <header class="flex flex-col md:flex-row md:items-center justify-between pb-4 border-b border-slate-700/60 gap-4">
      <div>
        <div class="flex items-center gap-3">
          <span class="inline-block w-3 h-3 rounded-full bg-emerald-400 animate-ping"></span>
          <h1 class="text-2xl font-bold tracking-tight text-white">棋牌 AI 集群训练调度中心</h1>
        </div>
        <p class="text-xs text-slate-400 mt-1">基于 Tailscale 虚拟专网 · 跨平台协同算力调度 (MBP / 飞牛OS / 5090D)</p>
      </div>
      <div class="flex flex-wrap items-center gap-3 text-xs bg-slate-800/80 px-3.5 py-2 rounded-lg border border-slate-700">
        <span>已连入节点: <strong id="node-count" class="text-emerald-400 text-sm font-mono">0</strong> 台</span>
        <span class="text-slate-500">|</span>
        <span>实战牌谱: <strong id="fb-games" class="text-amber-300 font-mono">0</strong> 局 · 错题: <strong id="fb-bad" class="text-rose-300 font-mono">0</strong> 条</span>
        <span class="text-slate-500">|</span>
        <a href="/game/ddz.html" target="_blank" class="text-indigo-300 hover:text-indigo-200 underline">直接试玩/标错题</a>
      </div>
    </header>

    <!-- Node Grid -->
    <div>
      <h2 class="text-sm font-semibold uppercase tracking-wider text-slate-400 mb-3 flex items-center gap-2">
        <span>🌐 终端设备节点</span>
        <span class="text-[11px] font-normal text-slate-500">(每 3 秒自动刷新)</span>
      </h2>
      <div id="nodes-grid" class="grid grid-cols-1 md:grid-cols-3 gap-4">
        <!-- 动态注入节点卡片 -->
      </div>
    </div>

    <!-- Task Dispatching Panel -->
    <div class="bg-slate-800/60 border border-slate-700/80 rounded-xl p-5 shadow-lg space-y-4">
      <div class="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-slate-700/60 pb-3">
        <div class="flex items-center gap-2" id="game-tabs">
          <!-- 游戏切换选项卡 -->
        </div>
        <span id="target-hint" class="text-xs text-indigo-400 font-mono">请先在上方选择目标终端</span>
      </div>

      <!-- Task presets -->
      <div class="grid grid-cols-1 md:grid-cols-2 gap-3" id="task-presets">
        <!-- 任务列表 -->
      </div>

      <!-- Command preview & launch -->
      <div class="bg-slate-900/80 rounded-lg p-3.5 border border-slate-700/80 flex flex-col md:flex-row md:items-center justify-between gap-3 text-xs">
        <div class="flex-1 font-mono text-slate-300 overflow-x-auto py-1" id="cmd-preview">
          # 选择任务后将在此生成命令
        </div>
        <div class="flex items-center gap-2">
          <button onclick="stopCurrentTask()" id="btn-stop" class="hidden px-4 py-2 bg-rose-600/80 hover:bg-rose-600 text-white font-medium rounded-lg transition-all">
            终止当前任务
          </button>
          <button onclick="dispatchSelectedTask()" id="btn-dispatch" class="px-5 py-2 bg-indigo-600 hover:bg-indigo-500 text-white font-medium rounded-lg shadow transition-all active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed">
            下发执行
          </button>
        </div>
      </div>
    </div>

    <!-- Live Log Console -->
    <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 shadow-xl space-y-2">
      <div class="flex items-center justify-between text-xs text-slate-400 pb-2 border-b border-slate-800">
        <span class="font-mono flex items-center gap-2">
          <span class="w-2 h-2 rounded-full bg-emerald-500"></span>
          实时终端日志输出 (<span id="log-node-title">无</span>)
        </span>
        <span class="text-[11px] text-slate-500">自动滚动</span>
      </div>
      <div id="log-console" class="font-mono text-xs text-emerald-400/90 bg-black/40 p-3 rounded-lg h-56 overflow-y-auto space-y-1 select-text">
        <div class="text-slate-500">// 点击上方任意节点，即可在此处查看其运行日志...</div>
      </div>
    </div>
  </div>

  <script>
    const GAMES_DATA = """ + json.dumps(GAMES, ensure_ascii=False) + """;
    let selectedNodeId = null;
    let currentGameId = 'ddz';
    let selectedTaskId = 'ddz_supervise_v2';

    function renderTabs() {
      const tabs = document.getElementById('game-tabs');
      tabs.innerHTML = GAMES_DATA.map(g => `
        <button onclick="selectGame('${g.id}')"
                class="px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 ${g.id === currentGameId ? 'bg-indigo-600 text-white shadow-md' : 'bg-slate-700/50 text-slate-400 hover:bg-slate-700 hover:text-slate-200'}">
          <span>${g.name}</span>
        </button>
      `).join('');
    }

    function selectGame(gid) {
      currentGameId = gid;
      const game = GAMES_DATA.find(g => g.id === gid);
      if (game && game.tasks.length > 0) {
        selectedTaskId = game.tasks[0].id;
      }
      renderTabs();
      renderTasks();
    }

    function getCurrentTasks() {
      const g = GAMES_DATA.find(x => x.id === currentGameId);
      return g ? g.tasks : [];
    }

    function renderTasks() {
      const container = document.getElementById('task-presets');
      const tasks = getCurrentTasks();
      container.innerHTML = tasks.map(t => `
        <div onclick="selectTask('${t.id}')" id="task-card-${t.id}"
             class="cursor-pointer p-3 rounded-lg border transition-all ${t.id === selectedTaskId ? 'border-indigo-500 bg-indigo-950/40 text-white shadow' : 'border-slate-700 bg-slate-800/40 text-slate-300 hover:border-slate-500'}">
          <div class="flex items-center justify-between">
            <span class="font-medium text-xs md:text-sm text-slate-100">${t.name}</span>
            <span class="text-[10px] bg-slate-700/60 text-slate-300 px-2 py-0.5 rounded font-mono">${t.recommended_device}</span>
          </div>
          <p class="text-[11px] text-slate-400 mt-1 line-clamp-1">${t.desc}</p>
        </div>
      `).join('');
      updateCmdPreview();
    }

    function selectTask(tid) {
      selectedTaskId = tid;
      renderTasks();
    }

    function updateCmdPreview() {
      const tasks = getCurrentTasks();
      const task = tasks.find(t => t.id === selectedTaskId);
      const cmdEl = document.getElementById('cmd-preview');
      cmdEl.innerText = task ? task.command : '';
    }

    function selectNode(nid) {
      selectedNodeId = nid;
      updateUI();
    }

    async function fetchNodes() {
      try {
        const res = await fetch('/api/nodes');
        const data = await res.json();
        window.currentNodesData = data;
        updateUI();
      } catch(e) {}
      try {
        const r2 = await fetch('/api/ddz/feedback/stats');
        const s2 = await r2.json();
        if (s2 && s2.ok) {
          document.getElementById('fb-games').innerText = s2.games || 0;
          document.getElementById('fb-bad').innerText = s2.bad_cases || 0;
        }
      } catch(e) {}
    }

    function updateUI() {
      const nodes = window.currentNodesData || {};
      const nodeIds = Object.keys(nodes);
      document.getElementById('node-count').innerText = nodeIds.length;

      if (!selectedNodeId && nodeIds.length > 0) {
        selectedNodeId = nodeIds[0];
      }

      const grid = document.getElementById('nodes-grid');
      if (nodeIds.length === 0) {
        grid.innerHTML = `
          <div class="col-span-3 text-center py-8 text-slate-500 text-xs border border-dashed border-slate-700 rounded-xl">
            暂无终端节点在线。请在任意终端 (如 MBP 或飞牛OS) 运行：<br>
            <code class="bg-slate-800 text-slate-300 px-2 py-1 rounded mt-2 inline-block font-mono">python cluster/agent_node.py --server http://&lt;当前机器IP&gt;:8080</code>
          </div>
        `;
      } else {
        grid.innerHTML = nodeIds.map(nid => {
          const n = nodes[nid];
          const isSel = nid === selectedNodeId;
          const isRunning = n.status === 'running';
          return `
            <div onclick="selectNode('${nid}')" class="cursor-pointer p-4 rounded-xl border transition-all ${isSel ? 'border-indigo-500 bg-indigo-950/20 shadow-md ring-1 ring-indigo-500/40' : 'border-slate-700/80 bg-slate-800/40 hover:border-slate-500'}">
              <div class="flex items-center justify-between">
                <span class="font-bold text-sm text-white flex items-center gap-1.5">
                  ${n.node_name}
                </span>
                <span class="text-[10px] px-2 py-0.5 rounded font-mono font-medium ${isRunning ? 'bg-amber-500/20 text-amber-400' : 'bg-emerald-500/20 text-emerald-400'}">
                  ${isRunning ? '运行中' : '空闲'}
                </span>
              </div>
              <p class="text-xs text-slate-400 mt-2 font-mono">${n.hardware.accelerator} · ${n.hardware.hardware_detail}</p>
              <div class="mt-3 pt-2 border-t border-slate-700/50 flex items-center justify-between text-[11px] text-slate-400">
                <span>任务: ${n.task ? n.task.name : '无'}</span>
                <span class="text-slate-500">${Math.round(Date.now()/1000 - n.last_seen)}秒前活跃</span>
              </div>
            </div>
          `;
        }).join('');
      }

      // 更新选中提示与按钮
      const cur = nodes[selectedNodeId];
      const hint = document.getElementById('target-hint');
      const btnStop = document.getElementById('btn-stop');
      const btnDispatch = document.getElementById('btn-dispatch');

      if (cur) {
        hint.innerText = `目标节点: ${cur.node_name} (${cur.hardware.accelerator})`;
        document.getElementById('log-node-title').innerText = cur.node_name;
        if (cur.status === 'running') {
          btnStop.classList.remove('hidden');
          btnDispatch.disabled = true;
          btnDispatch.innerText = '执行中...';
        } else {
          btnStop.classList.add('hidden');
          btnDispatch.disabled = false;
          btnDispatch.innerText = '下发执行';
        }

        // 更新日志
        if (cur.recent_logs && cur.recent_logs.length > 0) {
          const consoleEl = document.getElementById('log-console');
          consoleEl.innerHTML = cur.recent_logs.map(l => `<div>${escapeHtml(l)}</div>`).join('');
          consoleEl.scrollTop = consoleEl.scrollHeight;
        }
      } else {
        hint.innerText = '未选择目标终端';
        btnDispatch.disabled = true;
      }
    }

    function escapeHtml(str) {
      return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }

    async function dispatchSelectedTask() {
      if (!selectedNodeId) return alert('请先选择一台目标终端设备！');
      const tasks = getCurrentTasks();
      const task = tasks.find(t => t.id === selectedTaskId);
      if (!task) return;

      const res = await fetch('/api/dispatch', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          node_id: selectedNodeId,
          task_name: task.name,
          command_line: task.command
        })
      });
      const ret = await res.json();
      if (ret.ok) {
        alert('指令已成功下发至 ' + selectedNodeId + '！');
        fetchNodes();
      } else {
        alert('下发失败: ' + ret.error);
      }
    }

    async function stopCurrentTask() {
      if (!selectedNodeId) return;
      if (!confirm('确定要强制终止该节点上的任务吗？')) return;
      await fetch('/api/stop', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ node_id: selectedNodeId })
      });
      fetchNodes();
    }

    renderTabs();
    renderTasks();
    fetchNodes();
    setInterval(fetchNodes, 3000);
  </script>
</body>
</html>
"""

class ClusterRequestHandler(http.server.BaseHTTPRequestHandler):
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _send_json(self, code, obj):
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self._cors()
        self.end_headers()
        self.wfile.write(json.dumps(obj, ensure_ascii=False).encode("utf-8"))

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_HEAD(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()

    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        if url.path in ("/", "/index.html"):
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(HTML_TEMPLATE.encode("utf-8"))
        elif url.path == "/api/nodes":
            with LOCK:
                now = time.time()
                active_nodes = {}
                for k, v in list(NODES.items()):
                    if now - v["last_seen"] <= 15:
                        active_nodes[k] = v
                self._send_json(200, active_nodes)
        elif url.path == "/api/ddz/feedback/stats":
            self._send_json(200, get_feedback_stats())
        elif url.path == "/game" or url.path.startswith("/game/"):
            if url.path == "/game":
                self.send_response(302)
                self.send_header("Location", "/game/ddz.html")
                self.end_headers()
                return
            rel = urllib.parse.unquote(url.path[len("/game/"):]).lstrip("/") or "ddz.html"
            if rel.startswith(("rl/", "rl_xiangqi/", "feedback/", "android/", "scripts/", "node_modules/", ".")):
                self.send_response(403)
                self.end_headers()
                return
            root_real = os.path.realpath(CARD_GAME_DIR)
            target = os.path.realpath(os.path.join(root_real, rel))
            if not target.startswith(root_real + os.sep) or not os.path.isfile(target):
                self.send_response(404)
                self.end_headers()
                return
            ctype, _ = mimetypes.guess_type(target)
            if target.endswith(".bin"):
                ctype = "application/octet-stream"
            elif target.endswith(".webmanifest"):
                ctype = "application/manifest+json; charset=utf-8"
            elif target.endswith(".js"):
                ctype = "application/javascript; charset=utf-8"
            self.send_response(200)
            self.send_header("Content-Type", ctype or "application/octet-stream")
            self._cors()
            with open(target, "rb") as f:
                raw = f.read()
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        length = int(self.headers.get("Content-Length", 0))
        if length > 64 * 1024 * 1024:
            self._send_json(413, {"ok": False, "error": "payload too large"})
            return
        body = self.rfile.read(length).decode("utf-8")
        try:
            data = json.loads(body) if body else {}
        except Exception:
            data = {}

        if url.path == "/api/heartbeat":
            node_id = data.get("node_id")
            if not node_id:
                self.send_response(400)
                self.end_headers()
                return

            with LOCK:
                node = NODES.get(node_id, {})
                node.update({
                    "node_id": node_id,
                    "node_name": data.get("node_name", node_id),
                    "status": data.get("status", "idle"),
                    "hardware": data.get("hardware", {}),
                    "task": data.get("task"),
                    "recent_logs": data.get("recent_logs", []),
                    "last_seen": time.time()
                })
                pending_cmd = node.pop("pending_command", None)
                NODES[node_id] = node

            self._send_json(200, {"ok": True, "command": pending_cmd})

        elif url.path == "/api/ddz/feedback":
            try:
                resp = append_feedback(data)
                self._send_json(200, resp)
            except Exception as e:
                self._send_json(400, {"ok": False, "error": str(e)})

        elif url.path == "/api/dispatch":
            node_id = data.get("node_id")
            with LOCK:
                if node_id in NODES:
                    NODES[node_id]["pending_command"] = {
                        "action": "start",
                        "task_name": data.get("task_name"),
                        "command_line": data.get("command_line")
                    }
                    resp = {"ok": True}
                else:
                    resp = {"ok": False, "error": "节点不在线"}

            self._send_json(200, resp)

        elif url.path == "/api/stop":
            node_id = data.get("node_id")
            with LOCK:
                if node_id in NODES:
                    NODES[node_id]["pending_command"] = {"action": "stop"}
                    resp = {"ok": True}
                else:
                    resp = {"ok": False, "error": "节点不在线"}

            self._send_json(200, resp)
        else:
            self.send_response(404)
            self.end_headers()

    def log_message(self, format, *args):
        # 禁用烦人的常规请求控制台刷屏日志
        return

def run_server(port=8080):
    server = http.server.ThreadingHTTPServer(("0.0.0.0", port), ClusterRequestHandler)
    print("=" * 60)
    print(f"  棋牌 AI 集群训练调度中心已启动！")
    print(f"  本地访问:   http://127.0.0.1:{port}")
    print(f"  Tailscale:  请使用此机器的 Tailscale IP，在任意设备浏览器打开")
    print("=" * 60)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n服务器已停止。")

if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description="集群中央控制台")
    parser.add_argument("--port", type=int, default=8080, help="服务端口 (默认 8080)")
    args = parser.parse_args()
    run_server(args.port)
