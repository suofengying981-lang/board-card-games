"""斗地主自对弈环境（只含出牌阶段；叫牌由现有的 JS 蒙特卡洛叫牌负责）。
座位：0=地主，1=地主的下家，2=地主的上家；出牌顺序 0→1→2→0。
"""
import random
from typing import List, Optional

import numpy as np

from rules import NR, Info, can_beat, classify, gen_moves

FULL = [4] * 13 + [1, 1]          # 3..2 各 4 张，小王大王各 1 张
SEATS = 3
SDIM = 611                         # V1 状态特征维度
SDIM_V2 = 1064                     # V2 状态特征维度（9手历史 + 主动过牌追踪 + 叫分强度）
ADIM = 60                          # 动作特征维度
XDIM = SDIM + ADIM
XDIM_V2 = SDIM_V2 + ADIM


def hand_strength(cnt) -> int:
    """手牌叫分强度估值（与 engine.js handStrength 一致）。"""
    s = 0
    if cnt[14]:
        s += 3
    if cnt[13]:
        s += 2
    if cnt[13] and cnt[14]:
        s += 2
    s += 2 * cnt[12]
    s += cnt[11]
    for r in range(13):
        if cnt[r] == 4:
            s += 3
    return s


def deal(rng: random.Random):
    deck = []
    for i in range(13):
        deck += [i] * 4
    deck += [13, 14]
    rng.shuffle(deck)
    hands = [[0] * NR for _ in range(3)]
    for c in deck[:17]:
        hands[1][c] += 1
    for c in deck[17:34]:
        hands[2][c] += 1
    for c in deck[34:51]:
        hands[0][c] += 1
    bottom = [0] * NR
    for c in deck[51:]:
        hands[0][c] += 1
        bottom[c] += 1
    # 注意：发牌顺序无所谓，这里 0 号拿 17+3 张
    return hands, bottom


def deal_with_bid(rng: random.Random):
    """带模拟叫牌的发牌：由叫分最高者当 0 号位（地主），贴近真实实战分布。"""
    best_hands, best_bottom, best_bidder, best_bid = None, None, 0, 0
    for _ in range(6):
        deck = []
        for i in range(13):
            deck += [i] * 4
        deck += [13, 14]
        rng.shuffle(deck)
        hands = [[0] * NR for _ in range(3)]
        for p in range(3):
            for c in deck[p * 17:(p + 1) * 17]:
                hands[p][c] += 1
        bottom = [0] * NR
        for c in deck[51:]:
            bottom[c] += 1
        start = rng.randrange(3)
        bid_max, bidder = 0, -1
        for i in range(3):
            p = (start + i) % 3
            sc = hand_strength(hands[p]) + (rng.random() - 0.5) * 1.4
            lv = 3 if sc >= 9.5 else 2 if sc >= 7.5 else 1 if sc >= 5.5 else 0
            if lv > bid_max:
                bid_max, bidder = lv, p
                if lv == 3:
                    break
        best_hands, best_bottom = hands, bottom
        if bid_max > 0:
            best_bidder, best_bid = bidder, bid_max
            break
    if best_bid == 0:
        best_bidder = max(range(3), key=lambda p: hand_strength(best_hands[p]))
        best_bid = 1
    rot = [best_hands[best_bidder][:], best_hands[(best_bidder + 1) % 3][:], best_hands[(best_bidder + 2) % 3][:]]
    for c, k in enumerate(best_bottom):
        rot[0][c] += k
    return rot, best_bottom, best_bid


def onehot_counts(cnt) -> np.ndarray:
    """牌数向量 → 15×4 的累计 one-hot（count>=1..4），展平成 60 维 uint8。"""
    a = np.zeros((NR, 4), dtype=np.uint8)
    for i, c in enumerate(cnt):
        if c:
            a[i, :c] = 1
    return a.reshape(-1)


class Game:
    def __init__(self, rng: Optional[random.Random] = None, bid: bool = False, version: int = 1):
        self.rng = rng or random.Random()
        self.bid = bid
        self.version = version
        self.reset()

    def reset(self):
        if self.bid:
            self.hands, self.bottom, self.bid_level = deal_with_bid(self.rng)
        else:
            self.hands, self.bottom = deal(self.rng)
            self.bid_level = 2
        self.played = [[0] * NR for _ in range(3)]
        self.passed_single = [[0] * NR for _ in range(3)]
        self.passed_pair = [[0] * NR for _ in range(3)]
        self.turn = 0
        self.last: Optional[Info] = None
        self.last_by = -1
        self.passes = 0
        self.acts = []              # 最近动作（牌数向量或 None=不出）
        self.bombs = 0
        self.winner = -1            # 赢的座位（0 地主赢 / 地主方赢）
        self.steps = 0

    # ---- 合法动作 ----
    def legal(self):
        h = self.hands[self.turn]
        free = self.last is None or self.passes >= 2 or self.last_by == self.turn
        last = None if free else self.last
        ms = [(c, i) for c, i in gen_moves(h) if can_beat(i, last)]
        if not free:
            ms.append((None, None))   # 不出
        return ms

    def step(self, move):
        """move: (cnt_tuple, Info) 或 (None, None) 表示不出。"""
        s = self.turn
        cnt, info = move
        self.steps += 1
        if cnt is None:
            if self.last is not None and self.passes < 2:
                if self.last.type == "single":
                    self.passed_single[s][self.last.main - 3] = 1
                elif self.last.type == "pair":
                    self.passed_pair[s][self.last.main - 3] = 1
            self.passes += 1
            self.acts.append((s, None))
        else:
            h = self.hands[s]
            for i in range(NR):
                h[i] -= cnt[i]
                self.played[s][i] += cnt[i]
            self.last, self.last_by, self.passes = info, s, 0
            if info.type in ("bomb", "rocket"):
                self.bombs += 1
            self.acts.append((s, cnt))
            if sum(h) == 0:
                self.winner = s
                return True
        self.turn = (s + 1) % 3
        return False

    def team_won(self, seat):
        """seat 所在方是否获胜。"""
        landlord_win = self.winner == 0
        return landlord_win if seat == 0 else not landlord_win

    # ---- 特征 ----
    def state_features(self, seat=None, version=None) -> np.ndarray:
        ver = self.version if version is None else version
        s = self.turn if seat is None else seat
        nxt, prv = (s + 1) % 3, (s + 2) % 3
        unseen = [FULL[i] - self.hands[s][i] - sum(self.played[k][i] for k in range(3)) for i in range(NR)]
        f = [onehot_counts(self.hands[s]), onehot_counts(unseen),
             onehot_counts(self.played[s]), onehot_counts(self.played[nxt]), onehot_counts(self.played[prv])]
        # 最近三个动作：[上家的, 下家的, 自己的]（按时间倒序取）
        slots = [np.zeros(60, dtype=np.uint8) for _ in range(3)]
        for k in range(3):
            if len(self.acts) > k:
                who, cnt = self.acts[-1 - k]
                if cnt is not None:
                    slots[k] = onehot_counts(cnt)
        f += slots
        left = np.zeros(63, dtype=np.uint8)
        for k, p in enumerate((s, nxt, prv)):
            left[k * 21 + sum(self.hands[p])] = 1
        f.append(left)
        b = np.zeros(8, dtype=np.uint8)
        b[min(self.bombs, 7)] = 1
        f.append(b)
        f.append(onehot_counts(self.bottom))
        if ver >= 2:
            # 额外 6 手历史（覆盖最近 3 整轮 = 9 手）
            slots2 = [np.zeros(60, dtype=np.uint8) for _ in range(6)]
            for k in range(6):
                idx = 3 + k
                if len(self.acts) > idx:
                    who, cnt = self.acts[-1 - idx]
                    if cnt is not None:
                        slots2[k] = onehot_counts(cnt)
            f += slots2
            # 主动过牌记录（单张/对子）
            for p in (s, nxt, prv):
                f.append(np.array(self.passed_single[p], dtype=np.uint8))
                f.append(np.array(self.passed_pair[p], dtype=np.uint8))
            bid_oh = np.zeros(3, dtype=np.uint8)
            bid_oh[max(0, min(2, self.bid_level - 1))] = 1
            f.append(bid_oh)
        out = np.concatenate(f)
        expected = SDIM_V2 if ver >= 2 else SDIM
        assert out.shape[0] == expected, out.shape
        return out

    @staticmethod
    def action_features(move) -> np.ndarray:
        cnt = move[0]
        if cnt is None:
            return np.zeros(ADIM, dtype=np.uint8)
        return onehot_counts(cnt)
