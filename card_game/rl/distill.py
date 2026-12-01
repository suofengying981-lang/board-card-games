"""把「困难」档（蒙特卡洛推演）的判断蒸馏进网络：监督学习，目标 = 推演给每个候选出法的胜率。

  1) node gen_teacher.js teacher/pN.bin 45 250 8      （并行多个，生成教师数据）
  2) python distill.py --init ckpt/last.pt --out ckpt_distill --epochs 20
  3) python export.py ckpt_distill/last.pt ../ddz_nn.bin
"""
import argparse
import glob
import os
import struct
import time

import numpy as np
import torch
import torch.nn.functional as F

from env import ADIM, SDIM, SDIM_V2
from model import QNet

CMAX = 12


def load_files(paths, sdim=SDIM):
    states, seats, ncs, acts, tgts = [], [], [], [], []
    for p in paths:
        b = open(p, "rb").read()
        i, nb = 0, len(b)
        while i + 2 + sdim <= nb:
            me, n = b[i], b[i + 1]
            end = i + 2 + sdim + n * (ADIM + 4)
            if end > nb:
                break                                   # 文件被截断（worker 被中途停止）
            i += 2
            states.append(np.frombuffer(b, np.uint8, sdim, i)); i += sdim
            a = np.zeros((CMAX, ADIM), np.uint8)
            t = np.zeros(CMAX, np.float32)
            for k in range(min(n, CMAX)):
                a[k] = np.frombuffer(b, np.uint8, ADIM, i)
                t[k] = struct.unpack_from("<f", b, i + ADIM)[0]
                i += ADIM + 4
            i += max(0, n - CMAX) * (ADIM + 4)
            seats.append(me); ncs.append(min(n, CMAX)); acts.append(a); tgts.append(t)
    if not states:
        return (
            np.zeros((0, sdim), np.uint8),
            np.zeros(0, np.int64),
            np.zeros(0, np.int64),
            np.zeros((0, CMAX, ADIM), np.uint8),
            np.zeros((0, CMAX), np.float32),
        )
    return (np.stack(states), np.array(seats, np.int64), np.array(ncs, np.int64), np.stack(acts), np.stack(tgts))


def forward(net, s, a):
    """s [B,SDIM] uint8，a [B,C,ADIM] uint8 → [B,C]"""
    B, C = a.shape[:2]
    sdim = s.shape[1]
    x = torch.cat([s.float().unsqueeze(1).expand(B, C, sdim), a.float()], dim=-1).reshape(B * C, sdim + ADIM)
    return net(x).reshape(B, C)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="teacher/p*.bin")
    ap.add_argument("--init", default="ckpt/last.pt")
    ap.add_argument("--out", default="ckpt_distill")
    ap.add_argument("--epochs", type=int, default=20)
    ap.add_argument("--batch", type=int, default=512)
    ap.add_argument("--lr", type=float, default=1e-4)
    ap.add_argument("--tau", type=float, default=0.2)
    ap.add_argument("--rank", type=float, default=0.5, help="列表排序损失的权重")
    ap.add_argument("--v2", action="store_true", help="使用 V2 状态特征维度 (1064) 与 tanh 校准")
    ap.add_argument("--tanh", action="store_true", help="输出经过 tanh 限制在 (-1,1)")
    ap.add_argument("--bad-cases", default="", help="可选：人工标注错题/偏好数据 (.bin，前两候选分别为 good 和 bad)")
    ap.add_argument("--margin", type=float, default=0.5, help="对比排序边际 Δ")
    ap.add_argument("--bad-weight", type=float, default=1.0, help="对比排序损失权重")
    ap.add_argument("--device", default="auto", help="计算设备: auto (自动优先 cuda -> mps -> cpu), 或显式指定")
    args = ap.parse_args()

    if args.device == "auto":
        if torch.cuda.is_available():
            dev_str = "cuda"
        elif hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            dev_str = "mps"
        else:
            dev_str = "cpu"
    else:
        dev_str = args.device

    dev = torch.device(dev_str)
    print(f"[*] 使用计算设备: {dev_str}", flush=True)

    seen_paths, paths = set(), []
    for raw_pat in args.data.split(","):
        pat = raw_pat.strip()
        if not pat:
            continue
        matched = sorted(glob.glob(pat))
        if not matched and not os.path.isabs(pat):
            alt = os.path.join(os.path.dirname(__file__), "..", pat)
            matched = sorted(glob.glob(os.path.normpath(alt)))
            if not matched:
                alt2 = os.path.join(os.path.dirname(__file__), pat)
                matched = sorted(glob.glob(os.path.normpath(alt2)))
        for p in matched:
            ap_p = os.path.abspath(p)
            if ap_p not in seen_paths and os.path.getsize(ap_p) > 0:
                seen_paths.add(ap_p)
                paths.append(p)

    if not paths:
        print(f"[-] 错误：在路径 '{args.data}' 下未找到任何非空数据文件！请先生成推演数据或指定正确路径。", flush=True)
        return

    init_path = args.init
    if not os.path.exists(init_path):
        alt_init = os.path.join(os.path.dirname(__file__), init_path)
        if os.path.exists(alt_init):
            init_path = alt_init

    ck = None
    if os.path.exists(init_path):
        print(f"[*] 从检查点加载初始权重: {init_path}", flush=True)
        ck = torch.load(init_path, map_location=dev)

    version = 2 if (args.v2 or (ck and ck.get("version", 1) >= 2)) else 1
    sdim = SDIM_V2 if version >= 2 else SDIM
    use_tanh = bool(args.tanh or version >= 2 or (ck and ck.get("tanh", False)))
    print(f"[*] 蒸馏配置: v={version} sdim={sdim} tanh={use_tanh}", flush=True)

    t0 = time.time()
    S, M, NC, A, T = load_files(paths, sdim=sdim)
    print(f"读入 {len(paths)} 个文件：{len(S)} 个决策，平均候选 {NC.mean():.2f}，耗时 {time.time() - t0:.1f}s", flush=True)

    rng = np.random.RandomState(0)
    perm = rng.permutation(len(S))
    nval = max(min(1000, len(S) // 5), 1)
    val_idx, tr_idx = perm[:nval], perm[nval:]
    tS, tA, tT = (torch.from_numpy(x).to(dev) for x in (S, A, T))
    tM = torch.from_numpy(M).to(dev)
    mask_all = (torch.arange(CMAX).unsqueeze(0) < torch.from_numpy(NC).unsqueeze(1)).to(dev)

    bad_data = None
    if args.bad_cases and os.path.exists(args.bad_cases):
        bS, bM, bNC, bA, bT = load_files([args.bad_cases], sdim=sdim)
        if len(bS) > 0:
            bad_data = (
                torch.from_numpy(bS).to(dev),
                bM,
                torch.from_numpy(bA).to(dev),
                torch.from_numpy(bT).to(dev),
                (torch.arange(CMAX).unsqueeze(0) < torch.from_numpy(bNC).unsqueeze(1)).to(dev),
            )
            print(f"[*] 加载人工纠错样本: {len(bS)} 条", flush=True)
        else:
            print(f"[*] 人工纠错文件 {args.bad_cases} 为空或无有效记录，已跳过", flush=True)

    nets = [QNet(sdim=sdim, use_tanh=use_tanh).to(dev) for _ in range(3)]
    step_val = 0
    if ck is not None:
        in0 = int(ck["models"][0]["layers.0.weight"].shape[1])
        if in0 == sdim + ADIM:
            for n, sd in zip(nets, ck["models"]):
                n.load_state_dict(sd)
            step_val = ck.get("step", 0)
        else:
            print(f"[!] 初始检查点输入维度 {in0} 与目标 {sdim + ADIM} 不匹配，从零初始化训练", flush=True)
    else:
        print(f"[*] 检查点 {init_path} 不存在，从零初始化权重进行监督训练", flush=True)

    opts = [torch.optim.Adam(n.parameters(), lr=args.lr) for n in nets]

    def evaluate(idx):
        res = []
        for seat in range(3):
            sel = torch.from_numpy(idx[M[idx] == seat]).to(dev)
            if len(sel) == 0:
                res.append((0, 0, 0)); continue
            with torch.no_grad():
                q = forward(nets[seat], tS[sel], tA[sel])
                mk = mask_all[sel]
                tg = tT[sel]
                mse = ((q - tg) ** 2)[mk].mean().item()
                qm = q.masked_fill(~mk, -1e9); tm = tg.masked_fill(~mk, -1e9)
                top1 = (qm.argmax(1) == tm.argmax(1)).float().mean().item()
                # 选中的出法在教师眼里比最优差多少（越小越好）
                regret = (tm.max(1).values - tg.gather(1, qm.argmax(1, keepdim=True)).squeeze(1)).mean().item()
            res.append((mse, top1, regret))
        return res

    def show(tag):
        r = evaluate(val_idx)
        print(tag, " | ".join(f"座位{s}: mse {m:.3f} 同教师 {t:.1%} 平均亏 {g:.3f}" for s, (m, t, g) in enumerate(r)), flush=True)

    os.makedirs(args.out, exist_ok=True)
    show("蒸馏前")
    for ep in range(args.epochs):
        t1 = time.time()
        for seat in range(3):
            idx = tr_idx[M[tr_idx] == seat]
            idx = torch.from_numpy(rng.permutation(idx)).to(dev)
            net, opt = nets[seat], opts[seat]
            bad_sel = None
            if bad_data is not None:
                bS, bM, bA, bT, bMask = bad_data
                bs_idx = np.where(bM == seat)[0]
                if len(bs_idx) > 0:
                    bad_sel = torch.from_numpy(bs_idx).to(dev)
            for i in range(0, len(idx), args.batch):
                b = idx[i:i + args.batch]
                q = forward(net, tS[b], tA[b])
                mk, tg = mask_all[b], tT[b]
                mse = ((q - tg) ** 2)[mk].mean()
                logp = F.log_softmax((q / args.tau).masked_fill(~mk, -1e9), dim=1)
                pt = F.softmax((tg / args.tau).masked_fill(~mk, -1e9), dim=1)
                kl = (pt * (torch.log(pt + 1e-9) - logp)).sum(1).mean()
                loss = mse + args.rank * kl
                if bad_sel is not None:
                    b_sub = bad_sel if len(bad_sel) <= 64 else bad_sel[torch.randint(0, len(bad_sel), (64,), device=dev)]
                    bq = forward(net, bS[b_sub], bA[b_sub])
                    # 约定错题集前两项：idx 0 = good, idx 1 = bad
                    margin_loss = F.relu(args.margin - (bq[:, 0] - bq[:, 1])).mean()
                    loss = loss + args.bad_weight * margin_loss
                opt.zero_grad(set_to_none=True)
                loss.backward()
                torch.nn.utils.clip_grad_norm_(net.parameters(), 10.0)
                opt.step()
        show(f"第 {ep + 1:2d} 轮 ({time.time() - t1:.0f}s)")
        torch.save(
            {
                "models": [n.state_dict() for n in nets],
                "opts": [o.state_dict() for o in opts],
                "step": step_val,
                "version": version,
                "sdim": sdim,
                "tanh": use_tanh,
            },
            os.path.join(args.out, "last.tmp"),
        )
        os.replace(os.path.join(args.out, "last.tmp"), os.path.join(args.out, "last.pt"))


if __name__ == "__main__":
    main()
