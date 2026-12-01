# 斗地主神经网络训练（DouZero 思路精简版）

环境：Windows/Linux + NVIDIA GPU（如 5090D），Python 3.10+。
5090 需要支持 Blackwell 的 PyTorch（CUDA 12.8+ 的版本），例如：

    pip install torch --index-url https://download.pytorch.org/whl/cu128
    pip install numpy

训练（先停掉 Ollama 等占 GPU 的任务）：

    cd rl
    # V2 完整训练（含叫牌分布 + 9手历史 + 过牌追踪 + tanh 校准）：
    python train.py --v2 --actors 16 --device cuda --batch 4096 --out ckpt_v2
    # Ctrl+C 随时停止，下次加 --resume 继续

    # AlphaZero 自举蒸馏（用当前模型 + 搜索 + 残局完全搜索生成更强教师数据）：
    node gen_teacher.js teacher_v2/p1.bin 60 250 8 --model ../ddz_nn.bin --v2
    # （可选）将前端收集的实战牌谱与人工错题标注转为训练包：
    node convert_feedback.js --in ../feedback/raw --out ../feedback --v2 --ms 80 --model ../ddz_nn.bin
    python distill.py --v2 --data "teacher_v2/*.bin,../feedback/games_teacher_v2.bin" --bad-cases ../feedback/bad_v2.bin --init ckpt_v2/last.pt --out ckpt_v2_distill --epochs 20 --bad-weight 1.5

导出给浏览器用：

    python export.py ckpt_v2_distill/last.pt ../ddz_nn.bin

评测：

    node eval_vs_hard.js 300 50 --model ../ddz_nn.bin --mode pure   # 纯网络直出
    node eval_vs_hard.js 300 50 --model ../ddz_nn.bin --mode az     # AlphaZero 搜索+网络

- `rules.py` 与 `engine.js` 的出法枚举逐手一致（4000 手随机牌核对过）。
- `nn.js` 是浏览器端推理，支持 V1(611维) 与 V2(1064维)，并与 Python `env.py` 特征逐位一致。
- actor 数建议 = CPU 核数 − 2；日志里的“局/s”是自对弈速度，瓶颈在 CPU 不在 GPU。
