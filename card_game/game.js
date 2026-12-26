/* 斗地主：界面与对局流程 */
(function () {
  'use strict';
  const { classify, canBeat, hints, aiPlay, aiBid, mcGen, bidGen, newDeck, shuffle, sortHand, turnsEstimate, LABEL, SUITS } = window.DDZ;

  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const NAMES = ['我', '电脑·右', '电脑·左']; // 出牌顺序 0 → 1 → 2 → 0

  // ---------- 存档 ----------
  const STORE_KEY = 'ddz-stats-v1';
  let stats = { score: 0, games: 0, wins: 0 };
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
    if (saved && typeof saved === 'object') stats = Object.assign(stats, saved);
  } catch (e) { /* 隐私模式等情况下忽略 */ }
  function saveStats() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(stats)); } catch (e) { /* ignore */ }
  }

  // 电脑难度：0 简单（基础启发式）· 1 普通（记牌 + 农民配合）· 2 困难（蒙特卡洛推演 + 残局完全搜索）· 3 神经网络（AlphaZero：神经网络+推演搜索+残局完全搜索，叫牌沿用困难档）
  const LEVEL_KEY = 'ddz-level-v1';
  const LEVEL_NAMES = ['简单', '普通', '困难', '神经网络'];
  let level = 2;
  try {
    const lv = parseInt(localStorage.getItem(LEVEL_KEY), 10);
    if (lv >= 0 && lv <= 3) level = lv;
  } catch (e) { /* ignore */ }
  // 神经网络权重：选到「神经网络」档时才下载（约 4.4 MB），失败则自动退回困难档
  let nnModel = null, nnLoading = null;
  function loadNN() {
    if (nnModel || !window.DDZNN) return Promise.resolve(nnModel);
    if (!nnLoading) {
      nnLoading = window.DDZNN.load('ddz_nn.bin').then((m) => { nnModel = m; return m; })
        .catch(() => { nnLoading = null; return null; });
    }
    return nnLoading;
  }
  function setLevel(v) {
    level = v;
    if (v === 3) loadNN().then((m) => { if (!m) toast('神经网络权重加载失败，本档暂用「困难」', 2200); });
    try { localStorage.setItem(LEVEL_KEY, String(v)); } catch (e) { /* ignore */ }
  }


  // ---------- 对局记录（可复制/下载，用来让 Claude 评估电脑出牌水平） ----------
  const LOG_KEY = 'ddz-logs-v1', LOG_MAX = 30;
  const TYPE_CN = { single: '单张', pair: '对子', triple: '三张', triple1: '三带一', triple2: '三带二', straight: '顺子', pairs: '连对',
    plane: '飞机', plane1: '飞机带单', plane2: '飞机带对', four2: '四带二', four22: '四带两对', bomb: '炸弹', rocket: '火箭' };
  const handStr = (cards) => sortHand(cards).map((c) => LABEL[c.rank]).join(' ');
  const effLevel = () => (level === 3 && nnModel ? '神经网络' : level >= 3 ? '困难' : LEVEL_NAMES[level]);
  let logs = [];
  try { const sv = JSON.parse(localStorage.getItem(LOG_KEY) || '[]'); if (Array.isArray(sv)) logs = sv; } catch (e) { /* ignore */ }
  function saveLogs() {
    try { localStorage.setItem(LOG_KEY, JSON.stringify(logs.slice(-LOG_MAX))); } catch (e) { /* ignore */ }
  }
  function roleOf(lg, p) { return lg.landlord < 0 ? '' : (p === lg.landlord ? '地主' : '农民'); }
  function logToText(lg, idx) {
    const seat = (p) => ['我', '右', '左'][p];
    const who = (p, by) => seat(p) + (lg.landlord >= 0 ? '(' + roleOf(lg, p) + ')' : '') + '[' + by + ']';
    const L = [];
    L.push('=== 斗地主对局记录' + (idx ? ' #' + idx : '') + ' ===');
    L.push('时间 ' + lg.t + ' | 电脑档位 ' + lg.level + ' | 座位：我=玩家（出牌顺序 我→右→左→我），右/左=电脑');
    L.push('牌面里 小=小王 大=大王，2 是最大的普通牌；每行“手”是出牌前该玩家的手牌');
    L.push('叫分：' + lg.bids.map((b) => seat(b.p) + (b.v ? '叫' + b.v + '分' : '不叫') + '[' + b.by + ']').join('，') + (lg.landlord >= 0 ? ' → 地主：' + seat(lg.landlord) + ' 底分' + lg.base : ' → 无人叫分'));
    L.push('开局手牌（17 张）：我 ' + lg.hands0[0] + ' ｜ 右 ' + lg.hands0[1] + ' ｜ 左 ' + lg.hands0[2]);
    L.push('底牌：' + lg.bottom);
    L.push('--- 出牌过程（“自由出牌”= 上一轮无人压，需领出）---');
    lg.plays.forEach((x, i) => {
      let line = (i + 1) + '. ' + who(x.p, x.by) + ' ' + (x.cards ? '出 ' + TYPE_CN[x.type] + ' ' + x.cards : '不要') + ' ｜' + (x.free ? '自由出牌' : '跟 ' + x.last) + ' ｜手：' + x.hand;
      if (x.hint) line += ' ｜用了提示';
      if (x.top) line += ' ｜网络评分：' + x.top;
      L.push(line);
    });
    if (lg.result) {
      const r = lg.result;
      L.push('--- 结果 ---');
      L.push((r.landlordWon ? '地主' : '农民') + '获胜（赢家 ' + seat(r.winner) + '）；炸弹/火箭 ' + r.bombs + ' 个' + (r.spring ? '；春天' : '') + (r.antiSpring ? '；反春天' : '') + '；玩家' + (r.iWon ? '赢' : '输') + ' ' + Math.abs(r.delta) + ' 分');
      L.push('结束时剩牌：我 ' + (r.left[0] || '-') + ' ｜ 右 ' + (r.left[1] || '-') + ' ｜ 左 ' + (r.left[2] || '-'));
    } else {
      L.push('--- 本局未结束 ---');
    }
    return L.join('\n');
  }
  function allLogsText() {
    const all = logs.slice();
    if (S.log && !all.includes(S.log) && S.log.plays.length) all.push(S.log);
    const head = '以下是斗地主人机对局记录，请从“电脑出牌/叫牌是否合理、是否有明显失误、农民之间是否配合、整体智能水平如何”几方面评估，并指出最值得改进的 3 个问题。\n';
    return head + '\n' + all.map((lg, i) => logToText(lg, i + 1)).join('\n\n');
  }
  function copyText(text) {
    const fallback = () => {
      showPanel('<h2>对局记录</h2><p>请长按全选并复制</p><textarea id="logBox" readonly style="width:100%;height:46vh;font-size:12px;border-radius:8px;padding:8px;box-sizing:border-box"></textarea>' +
        '<div class="btns"><button class="btn primary" type="button" data-act="resume">关闭</button></div>');
      const ta = $('logBox'); ta.value = text;
    };
    try {
      if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(() => toast('已复制，可直接粘贴给 Claude', 1800), fallback);
      else fallback();
    } catch (e) { fallback(); }
  }
  function downloadText(text, name) {
    // 安卓 APK（WebView）里 blob 下载不会真正保存文件：改用系统分享（可存到文件/发给微信等），不行再退回复制
    if (window.Capacitor) {
      try {
        const f = new File([text], name, { type: 'text/plain' });
        if (navigator.canShare && navigator.canShare({ files: [f] })) {
          navigator.share({ files: [f], title: name }).catch(() => copyText(text));
          return;
        }
      } catch (e) { /* 退回复制 */ }
      copyText(text);
      return;
    }
    try {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
      a.download = name; document.body.appendChild(a); a.click(); a.remove();
      toast('已下载 ' + name, 1800);
    } catch (e) { copyText(text); }
  }
  function downloadBytes(u8, name) {
    if (window.Capacitor) {
      try {
        const f = new File([u8], name, { type: 'application/octet-stream' });
        if (navigator.canShare && navigator.canShare({ files: [f] })) {
          navigator.share({ files: [f], title: name }).catch(() => toast('取消分享', 1400));
          return;
        }
      } catch (e) { /* ignore */ }
      toast('当前环境不支持分享二进制文件，请用浏览器导出或直接上传服务器', 2600);
      return;
    }
    try {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([u8], { type: 'application/octet-stream' }));
      a.download = name; document.body.appendChild(a); a.click(); a.remove();
      toast('已导出 ' + name, 1800);
    } catch (e) { toast('导出失败：' + e.message, 2200); }
  }

  // ---------- 状态 ----------
  const S = {
    gen: 0, phase: 'menu', paused: false,
    hands: [[], [], []], bottom: [], landlord: -1, turn: 0,
    bidMax: 0, bidder: -1, bids: [null, null, null],
    last: null, lastBy: -1, passes: 0, plays: [0, 0, 0], bombs: 0, base: 1,
    selected: new Set(), hintList: null, hintIdx: 0, humanTurn: false, resolve: null,
    played: new Array(18).fill(0), playedBy: [new Array(18).fill(0), new Array(18).fill(0), new Array(18).fill(0)],
  };
  let layout = { left0: 0, step: 0, cw: 56, n: 0 };

  async function tick(ms) {
    await sleep(ms);
    while (S.paused) await sleep(150);
  }

  // 驱动生成器：每个切片之间让出线程，局被取消时中止
  async function drive(it, gen) {
    let r = it.next();
    while (!r.done) {
      await sleep(0);
      if (S.gen !== gen) return null;
      r = it.next();
    }
    return r.value;
  }

  // ---------- 渲染：牌 ----------
  function cardEl(c) {
    const el = document.createElement('div');
    el.className = 'card';
    el.dataset.id = c.id;
    if (c.rank >= 16) {
      el.classList.add('joker', c.rank === 17 ? 'red' : 'black');
      el.innerHTML = '<span class="corner"><b>' + (c.rank === 17 ? '大' : '小') + '</b><i>王</i></span><span class="jk">JOKER</span>';
    } else {
      el.classList.add(c.suit === 1 || c.suit === 3 ? 'red' : 'black');
      el.innerHTML = '<span class="corner"><b>' + LABEL[c.rank] + '</b><i>' + SUITS[c.suit] + '</i></span><span class="pip">' + SUITS[c.suit] + '</span>';
    }
    return el;
  }
  function backEl() {
    const el = document.createElement('div');
    el.className = 'card back';
    return el;
  }

  function renderHand(animate) {
    const box = $('hand');
    box.textContent = '';
    const hand = S.hands[0];
    const n = hand.length;
    layout.n = n;
    if (!n) return;
    const W = box.clientWidth || 360;
    const cw = n > 17 ? 50 : n > 13 ? 54 : 58;
    box.style.setProperty('--cw', cw + 'px');
    const step = n > 1 ? Math.min(cw * 0.72, (W - cw) / (n - 1)) : 0;
    const left0 = (W - (step * (n - 1) + cw)) / 2;
    layout = { left0, step, cw, n };
    hand.forEach((c, i) => {
      const el = cardEl(c);
      el.style.left = left0 + i * step + 'px';
      el.style.zIndex = String(i);
      if (S.selected.has(c.id)) el.classList.add('sel');
      if (animate) {
        el.style.animation = 'deal .28s ease-out backwards';
        el.style.animationDelay = i * 22 + 'ms';
      }
      box.appendChild(el);
    });
  }

  function clearPlayed(p) { $('played' + p).textContent = ''; $('played' + p).classList.remove('reveal'); }
  function clearAllPlayed() { for (let p = 0; p < 3; p++) clearPlayed(p); }

  function showTag(p, text, cls) {
    const box = $('played' + p);
    box.textContent = '';
    const t = document.createElement('span');
    t.className = 'tag' + (cls ? ' ' + cls : '');
    t.textContent = text;
    box.appendChild(t);
  }

  function showCards(p, cards, reveal) {
    const box = $('played' + p);
    box.textContent = '';
    box.classList.toggle('reveal', !!reveal);
    for (const c of cards) {
      const el = cardEl(c);
      el.style.animation = 'drop .18s ease-out';
      box.appendChild(el);
    }
  }

  function renderBottom() {
    const box = $('bottomCards');
    box.textContent = '';
    if (S.phase === 'menu') return;
    if (S.landlord >= 0) for (const c of sortHand(S.bottom)) box.appendChild(cardEl(c));
    else for (let i = 0; i < 3; i++) box.appendChild(backEl());
  }

  function renderSeats() {
    for (let p = 0; p < 3; p++) {
      const el = $('seat' + p);
      const active = (S.phase === 'playing' || S.phase === 'bidding') && S.turn === p;
      el.classList.toggle('turn', active);
      const badge = el.querySelector('.badge');
      if (S.landlord < 0) { badge.className = 'badge'; badge.textContent = ''; }
      else if (p === S.landlord) { badge.className = 'badge landlord'; badge.textContent = '地主'; }
      else { badge.className = 'badge farmer'; badge.textContent = '农民'; }
      const n = S.hands[p].length;
      el.querySelector('.cnt b').textContent = String(n);
      el.querySelector('.cnt').classList.toggle('warn', S.phase === 'playing' && n > 0 && n <= 2);
    }
  }

  function renderTop() {
    const playing = S.phase === 'playing' || S.phase === 'over';
    $('baseInfo').textContent = playing ? '底分 ' + S.base : S.bidMax ? '当前叫分 ' + S.bidMax : '底分 —';
    $('multInfo').textContent = '倍数 ×' + Math.pow(2, S.bombs);
    $('totalScore').textContent = '积分 ' + stats.score;
  }

  function renderAll(animateHand) {
    renderTop(); renderBottom(); renderSeats(); renderHand(animateHand); renderActions();
  }

  // ---------- 操作按钮 ----------
  function renderActions() {
    const box = $('actions');
    box.textContent = '';
    const add = (label, cls, act, disabled) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn ' + cls;
      b.textContent = label;
      b.dataset.act = act;
      b.disabled = !!disabled;
      box.appendChild(b);
    };
    if (S.phase === 'bidding' && S.humanTurn) {
      add('不叫', 'ghost small', 'bid0');
      for (const v of [1, 2, 3]) add(v + '分', v === 3 ? 'primary small' : 'small', 'bid' + v, v <= S.bidMax);
    } else if (S.phase === 'playing' && S.humanTurn) {
      add('不要', 'ghost', 'pass', !S.last);
      add('提示', '', 'hint');
      add('退回', 'ghost', 'unselect', !S.selected.size);
      add('出牌', 'primary', 'play', true);
      updatePlayBtn();
    } else if (S.phase === 'over' && $('overlay').classList.contains('hidden')) {
      add('再来一局', 'primary', 'again');
    }
  }

  function selectedCards() {
    return S.hands[0].filter((c) => S.selected.has(c.id));
  }
  function updatePlayBtn() {
    const btn = $('actions').querySelector('[data-act="play"]');
    if (!btn) return;
    const info = classify(selectedCards());
    btn.disabled = !(info && canBeat(info, S.last && S.last.info));
    const back = $('actions').querySelector('[data-act="unselect"]');
    if (back) back.disabled = !S.selected.size;
  }

  function setSel(i, on) {
    const c = S.hands[0][i];
    if (!c) return;
    if (on) S.selected.add(c.id); else S.selected.delete(c.id);
    const el = $('hand').children[i];
    if (el) el.classList.toggle('sel', on);
  }

  // 点选 + 滑动选牌
  function bindHand() {
    const box = $('hand');
    let dragging = false, target = true, lastIdx = -1;
    const idxAt = (x) => {
      if (!layout.n) return null;
      const r = box.getBoundingClientRect();
      const px = x - r.left - layout.left0;
      const total = layout.step * (layout.n - 1) + layout.cw;
      if (px < -6 || px > total + 6) return null;
      if (layout.n === 1) return 0;
      return Math.max(0, Math.min(layout.n - 1, Math.floor(px / layout.step)));
    };
    box.addEventListener('pointerdown', (e) => {
      if (S.phase !== 'playing') return;
      e.preventDefault();
      const i = idxAt(e.clientX);
      if (i === null) return;
      try { box.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      dragging = true;
      target = !S.selected.has(S.hands[0][i].id);
      setSel(i, target);
      lastIdx = i;
      updatePlayBtn();
    });
    box.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const i = idxAt(e.clientX);
      if (i === null || i === lastIdx) return;
      const a = Math.min(lastIdx, i), b = Math.max(lastIdx, i);
      for (let k = a; k <= b; k++) setSel(k, target);
      lastIdx = i;
      updatePlayBtn();
    });
    const end = () => { dragging = false; lastIdx = -1; updatePlayBtn(); };
    box.addEventListener('pointerup', end);
    box.addEventListener('pointercancel', end);
    box.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  function humanAct() {
    return new Promise((resolve) => {
      S.resolve = resolve;
      S.humanTurn = true;
      renderActions();
    });
  }
  function submit(action) {
    if (!S.resolve) return;
    const r = S.resolve;
    S.resolve = null;
    S.humanTurn = false;
    renderActions();
    r(action);
  }

  // ---------- 智能建议（蒙特卡洛推演：给出前 3 手的胜率估计与理由）与赛后复盘 ----------
  const without = (hand, cards) => { const ids = new Set(cards.map((c) => c.id)); return hand.filter((c) => !ids.has(c.id)); };
  const isBombMove = (m) => m && (m.type === 'bomb' || m.type === 'rocket');
  const moveText = (m) => (m ? TYPE_CN[m.type] + ' ' + handStr(m.cards) : '不要');
  const pct = (x) => Math.round(x * 100) + '%';
  function sameCardSet(a, b) {
    if (a.length !== b.length) return false;
    const ids = new Set(a.map((c) => c.id));
    return b.every((c) => ids.has(c.id));
  }

  function snapCtx(p) {
    return {
      hand: S.hands[p].slice(), last: S.last && S.last.info, lastBy: S.lastBy, me: p, landlord: S.landlord,
      counts: S.hands.map((h) => h.length), played: S.played.slice(), playedBy: S.playedBy.map((a) => a.slice()),
      bottom: S.bottom, passes: S.passes, level: 2, history: S.history.slice(), bombs: S.bombs, bid: S.base || 2,
    };
  }

  /** 推演评估：返回 {list:[{m, rate}] 按胜率降序, n:模拟局数}；唯一/强制的出法返回 null */
  async function advise(ctx, gen, ms, extra) {
    const out = {};
    const opt = nnModel && window.DDZNN ? { ms, out, extra, nn: nnModel, nnLib: window.DDZNN } : { ms, out, extra };
    await drive(mcGen(ctx, Math.random, opt), gen);
    if (!out.cands || !out.n) return null;
    const list = out.cands.map((m, i) => ({ m, rate: out.wins[i] / out.n }));
    list.sort((a, b) => b.rate - a.rate);
    return { list, n: out.n };
  }

  /** 给一手牌写一两句理由（只用公开信息：手牌、场上的牌、各家张数）。gap 为领先第二名的胜率差（可省略） */
  function explain(m, ctx, gap) {
    const me = ctx.me, L = ctx.landlord;
    const mate = me === L ? -1 : [0, 1, 2].find((x) => x !== me && x !== L);
    const oppMin = Math.min.apply(null, [0, 1, 2].filter((x) => x !== me && x !== mate).map((x) => ctx.counts[x]));
    const bits = [];
    if (!m) {
      bits.push(ctx.last && ctx.lastBy === mate ? '队友在领先，不压，把大牌留给更需要的时候' : '先不压，保留大牌/炸弹等更好的时机');
    } else {
      const rest = without(ctx.hand, m.cards);
      if (!rest.length) return ['出完这手牌就赢了'];
      if (ctx.last && ctx.lastBy === mate) bits.push('注意：这是压队友的牌，通常不划算');
      if (isBombMove(m)) bits.push(oppMin <= 3 ? '对手只剩 ' + oppMin + ' 张，用炸弹抢回控制权' : '炸弹要留到关键时刻，现在用要谨慎');
      else if (ctx.last && oppMin <= 2) bits.push('对手只剩 ' + oppMin + ' 张，必须压住他');
      else if (!ctx.last && m.type === 'single' && m.main <= 8) bits.push('先打出小单张，保留大牌控场');
      else if (!ctx.last && m.n >= 5) bits.push('一次出多张，减少剩余手数');
      if (m.cards.some((c) => c.rank >= 15) && !isBombMove(m)) bits.push('消耗了大牌，后面控场更难');
      bits.push('出完后剩 ' + rest.length + ' 张，约 ' + turnsEstimate(rest) + ' 手可走完');
    }
    if (gap !== undefined && gap >= 0.06) bits.push('比第二选择高约 ' + Math.round(gap * 100) + ' 个百分点');
    return bits.slice(0, 3);
  }

  function showAdvice(html) {
    const el = $('advice');
    if (!el) return;
    el.innerHTML = html || '';
    el.classList.toggle('hidden', !html);
  }

  async function doHint() {
    if (S.hinting) return;
    S.hintUsed = true;
    const key = S.history.length + ':' + S.lastBy;
    if (!S.smart || S.smart.key !== key) {
      S.hinting = true;
      toast('正在帮你推演…', 1500);
      const gen = S.gen;
      const ctx = snapCtx(0);
      let res = null;
      try { res = await advise(ctx, gen, 900); } catch (e) { res = null; }
      S.hinting = false;
      if (S.gen !== gen || !S.humanTurn) return;
      if (res && res.list.length) {
        S.smart = { key, ctx, res, idx: 0, top: res.list.slice(0, 3) };
      } else {
        // 强制出牌/只有一种选择：退回基础提示
        S.smart = null;
        if (!S.hintList) { S.hintList = hints(S.hands[0], S.last && S.last.info, { me: 0, landlord: S.landlord, counts: S.hands.map((h) => h.length) }); S.hintIdx = 0; }
        if (!S.hintList.length) { toast('没有能大过的牌'); return; }
        const m = S.hintList[S.hintIdx % S.hintList.length]; S.hintIdx++;
        S.selected = new Set(m.cards.map((c) => c.id));
        renderHand(); updatePlayBtn();
        showAdvice('<b>只有这类选择</b>：' + moveText(m));
        return;
      }
    }
    const sm = S.smart;
    const rank = sm.idx % sm.top.length;
    const e = sm.top[rank];
    sm.idx++;
    S.selected = new Set(e.m ? e.m.cards.map((c) => c.id) : []);
    renderHand(); updatePlayBtn();
    const gap = rank === 0 && sm.res.list.length > 1 ? e.rate - sm.res.list[1].rate : undefined;
    const reasons = explain(e.m, sm.ctx, gap);
    const others = sm.top.filter((x) => x !== e).map((x) => moveText(x.m) + ' ' + pct(x.rate)).join(' · ');
    showAdvice('<b>建议' + ['①', '②', '③'][rank] + '：' + moveText(e.m) + '</b> · 估计胜率 ' + pct(e.rate) +
      '<br>' + reasons.join('；') + (others ? '<br><span class="dim">其他：' + others + '（再点「提示」看下一个）</span>' : ''));
  }

  // 赛后复盘：用同样的推演重新评估你每一手，找出与最佳差距最大的几步
  async function runRecap() {
    const gen = S.gen;
    const ds = S.decisions.filter((d) => d.ctx.hand.length > 0);
    showPanel('<h2>赛后复盘</h2><p id="recapProg">正在分析你的每一步… 0 / ' + ds.length + '</p>');
    const rows = [];
    let same = 0, judged = 0;
    for (let i = 0; i < ds.length; i++) {
      const d = ds[i];
      const chosen = d.cards ? Object.assign({ cards: d.cards }, classify(d.cards)) : null;
      let res = null;
      try { res = await advise(d.ctx, gen, 350, [chosen]); } catch (e) { res = null; }
      if (S.gen !== gen) return;
      const pg = $('recapProg');
      if (pg) pg.textContent = '正在分析你的每一步… ' + (i + 1) + ' / ' + ds.length;
      if (!res || res.n < 40) continue;
      const mine = res.list.find((x) => (x.m === null && chosen === null) || (x.m && chosen && sameCardSet(x.m.cards, chosen.cards)));
      if (!mine) continue;
      judged++;
      const best = res.list[0];
      if (best === mine || best.rate - mine.rate < 0.02) { same++; continue; }
      rows.push({ i: d.k, loss: best.rate - mine.rate, mine, best, ctx: d.ctx });
    }
    rows.sort((a, b) => b.loss - a.loss);
    const bad = rows.filter((r) => r.loss >= 0.08).slice(0, 3);
    let html = '<h2>赛后复盘</h2><p>分析了你的 ' + judged + ' 步，其中 ' + same + ' 步与推荐基本一致。</p>';
    if (!bad.length) html += '<p class="win">没有发现明显失误，这局你打得不错。</p>';
    else {
      html += '<p>差距最大的 ' + bad.length + ' 步（胜率为推演估计，约 ±3% 误差）：</p><ul class="recap">';
      for (const r of bad) {
        html += '<li><b>你的第 ' + r.i + ' 步</b>：你出「' + moveText(r.mine.m) + '」（' + pct(r.mine.rate) + '），推荐「' + moveText(r.best.m) +
          '」（' + pct(r.best.rate) + '），差 ' + Math.round(r.loss * 100) + ' 个百分点。<br><span class="dim">' + explain(r.best.m, r.ctx).join('；') + '</span></li>';
      }
      html += '</ul>';
    }
    html += '<div class="btns"><button class="btn primary" type="button" data-act="again">再来一局</button><button class="btn ghost" type="button" data-act="review">查看牌桌</button></div>';
    showPanel(html);
  }

  function doPlay() {
    const cards = selectedCards();
    const info = classify(cards);
    if (!info) { toast('这不是有效的牌型'); return; }
    if (!canBeat(info, S.last && S.last.info)) { toast('压不过上家的牌'); return; }
    submit({ play: cards });
  }

  $('actions').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b || b.disabled) return;
    const act = b.dataset.act;
    if (act.startsWith('bid')) submit({ bid: Number(act.slice(3)) });
    else if (act === 'pass') submit({ pass: true });
    else if (act === 'hint') doHint();
    else if (act === 'unselect') { S.selected.clear(); S.hintList = null; S.hintIdx = 0; renderHand(); updatePlayBtn(); }
    else if (act === 'play') doPlay();
    else if (act === 'again') newRound();
  });

  // ---------- 提示 ----------
  let toastTimer = 0;
  function toast(msg, ms) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms || 1300);
  }

  // ---------- 弹层与牌谱/错题标注界面 ----------
  const BAD_REASONS = ['残局未出最大牌', '瞎出大牌浪费', '该压没压', '误拆顺子/炸弹', '队友配合失误', '其他'];
  let archCounts = { totalGames: 0, unsyncedGames: 0, totalBad: 0, unsyncedBad: 0 };
  let lastArchiveId = null;
  let archFilterBadOnly = false;
  const INS = {
    game: null, stepIdx: 0, anns: [], editing: false,
    selIds: new Set(), selPass: false, reason: BAD_REASONS[0], note: '', advTop: null, openGen: 0,
  };

  function archBtnLabel() {
    return '牌谱库与错题训练（' + archCounts.totalGames + ' 局 · ' + archCounts.totalBad + ' 标注）';
  }
  function refreshArchCounts() {
    if (!window.DDZArchive) return Promise.resolve(archCounts);
    return window.DDZArchive.getCounts().then((c) => {
      archCounts = c;
      const btn = $('menuArchBtn');
      if (btn) btn.textContent = archBtnLabel();
      return c;
    }).catch(() => archCounts);
  }
  function escHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function miniCardsHtml(cards, opts) {
    if (!cards || !cards.length) return '<span class="dim-txt">（无牌）</span>';
    const o = opts || {};
    return cards.map((c) => {
      const isRed = c.rank === 17 || (c.rank < 16 && (c.suit === 1 || c.suit === 3));
      const lbl = c.rank === 17 ? '大王' : c.rank === 16 ? '小王' : SUITS[c.suit] + LABEL[c.rank];
      const cls = 'mc' + (isRed ? ' red' : '') + (o.pickable ? ' pickable' : '') + (o.selIds && o.selIds.has(c.id) ? ' sel' : '');
      const attr = o.pickable ? ' data-cid="' + c.id + '"' : '';
      return '<span class="' + cls + '"' + attr + '>' + lbl + '</span>';
    }).join('');
  }
  function idsMoveLabel(ids) {
    if (!ids || !ids.length) return '不要';
    const cards = window.DDZArchive.idsToCards(ids, window.DDZ);
    const info = classify(cards);
    return (info ? TYPE_CN[info.type] + ' ' : '') + handStr(cards);
  }
  function sameRankSet(idsA, idsB) {
    if (!window.DDZNN || !window.DDZArchive) return window.DDZArchive && window.DDZArchive.sameCardsById(idsA, idsB);
    const a = idsA && idsA.length ? window.DDZNN.cardsTo15(window.DDZArchive.idsToCards(idsA, window.DDZ)) : null;
    const b = idsB && idsB.length ? window.DDZNN.cardsTo15(window.DDZArchive.idsToCards(idsB, window.DDZ)) : null;
    if (!a && !b) return true;
    if (!a || !b) return false;
    for (let i = 0; i < 15; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function showPanel(html, wide) {
    const o = $('overlay');
    o.innerHTML = '<div class="panel' + (wide ? ' wide' : '') + '">' + html + '</div>';
    o.classList.remove('hidden');
  }
  function hideOverlay() {
    $('overlay').classList.add('hidden');
    S.paused = false;
    renderActions();
  }
  function closeOverlaySmart() {
    if (S.phase === 'menu') showStartMenu();
    else hideOverlay();
  }

  const RULES = '<details><summary>玩法说明</summary><ul>' +
    '<li>三人对战：一个地主对两个农民。地主多拿 3 张底牌并先出。</li>' +
    '<li>叫分：叫分最高者当地主，叫 3 分直接成为地主；无人叫分则重新发牌。</li>' +
    '<li>牌型：单张、对子、三张、三带一/二、顺子(5张起)、连对(3对起)、飞机、四带二、炸弹、火箭(双王)。</li>' +
    '<li>炸弹可压任何非炸弹牌，火箭最大。每出一个炸弹倍数翻倍，春天再翻倍。</li>' +
    '<li>操作：点牌，或在手牌上滑动来选牌，再点「出牌」。「提示」可连续点击切换方案。</li>' +
    '<li>结算：地主赢得 2×(底分×倍数)，农民赢各得 1×；输则相反。</li></ul></details>';

  function statsLine() {
    const rate = stats.games ? Math.round((100 * stats.wins) / stats.games) : 0;
    return '累计积分 ' + stats.score + ' · ' + stats.games + ' 局 · 胜率 ' + rate + '%';
  }

  function levelSeg() {
    return '<div class="seg-wrap"><span>电脑水平</span><div class="seg" id="levelSeg">' +
      LEVEL_NAMES.map((n, i) => '<button type="button" data-act="lv' + i + '" class="' + (i === level ? 'on' : '') + '">' + n + '</button>').join('') +
      '</div></div>';
  }

  function showStartMenu() {
    showPanel('<h1>斗地主</h1><p>人机对战 · 叫分抢地主</p><div class="stats">' + statsLine() + '</div>' + levelSeg() +
      '<div class="btns"><button class="btn primary" type="button" data-act="start">开始游戏</button>' +
      '<button class="btn" type="button" id="menuArchBtn" data-act="archive">' + archBtnLabel() + '</button>' +
      '<a class="btn ghost" href="index.html">返回游戏大厅</a></div>' + RULES);
    refreshArchCounts();
  }
  function showGameMenu() {
    S.paused = true;
    showPanel('<h2>菜单</h2><div class="stats">' + statsLine() + '</div>' + levelSeg() + '<div class="btns">' +
      '<button class="btn primary" type="button" data-act="resume">继续游戏</button>' +
      '<button class="btn" type="button" data-act="restart">放弃本局，重新发牌</button>' +
      '<button class="btn" type="button" id="menuArchBtn" data-act="archive">' + archBtnLabel() + '</button>' +
      '<button class="btn ghost" type="button" data-act="copyall">复制全部对局记录（' + logCount() + ' 局）</button>' +
      '<button class="btn ghost" type="button" data-act="dlall">下载对局记录文件</button>' +
      '<button class="btn ghost" type="button" data-act="resetScore">清空积分</button>' +
      '<a class="btn ghost" href="index.html">返回游戏大厅</a></div>' + RULES);
    refreshArchCounts();
  }
  function logCount() { return logs.length + (S.log && S.log.plays.length && !logs.includes(S.log) ? 1 : 0); }

  async function openArchiveHub() {
    if (!window.DDZArchive) { toast('牌谱存储模块未加载'); return; }
    const [games, bads, counts] = await Promise.all([
      window.DDZArchive.listGames(),
      window.DDZArchive.listBadCases(),
      refreshArchCounts(),
    ]);
    const badByGame = new Map();
    for (const b of bads) badByGame.set(b.gameId, (badByGame.get(b.gameId) || 0) + 1);
    const cfg = window.DDZArchive.loadSyncCfg();
    const list = archFilterBadOnly ? games.filter((g) => badByGame.get(g.id)) : games;

    let html = '<div class="arch-head"><h2>牌谱库与错题训练</h2><button class="btn xs ghost" type="button" data-act="archClose">关闭</button></div>';
    html += '<div class="arch-summary"><span>本地已存 <b>' + counts.totalGames + '</b> 局 · 错题标注 <b>' + counts.totalBad + '</b> 条</span>' +
      '<span>待上传：' + counts.unsyncedGames + ' 局 / ' + counts.unsyncedBad + ' 错题</span></div>';

    html += '<details class="arch-box"' + (!cfg.serverUrl ? ' open' : '') + '><summary>☁️ 集群/NAS 服务器同步（Tailscale / 局域网）</summary>' +
      '<div class="arch-row"><input class="arch-input" id="syncServerUrl" type="url" placeholder="如 http://<NAS_IP>:18080" value="' + escHtml(cfg.serverUrl) + '">' +
      '<button class="btn xs" type="button" data-act="saveSyncCfg">保存</button>' +
      '<button class="btn xs ghost" type="button" data-act="testSync">测试</button></div>' +
      '<div class="arch-row"><input class="arch-input" id="syncToken" type="password" placeholder="访问令牌（CLUSTER_TOKEN，可选）" value="' + escHtml(cfg.token || '') + '"></div>' +
      '<label class="arch-chk"><input id="syncAutoChk" type="checkbox"' + (cfg.autoUpload ? ' checked' : '') + '> 每局结束后自动静默上传牌谱</label>' +
      '<div class="arch-row"><button class="btn xs primary" type="button" data-act="uploadFeedback">一键上传未同步牌谱与错题</button></div>' +
      '<div class="dim-txt" style="margin-top:6px">提示：若使用 HTTPS 网页访问 HTTP NAS，部分浏览器会拦截跨协议上传；可直接用 Tailscale 访问 <code>http://&lt;NAS_IP&gt;:18080/game/ddz.html</code>、安卓 APK，或使用下方本地导出。</div></details>';

    html += '<div class="arch-box"><b>本地导出训练包</b><div class="arch-row">' +
      '<button class="btn xs" type="button" data-act="exportJsonl">导出全量 JSONL</button>' +
      '<button class="btn xs primary" type="button" data-act="exportBinV2">导出 V2 错题 .bin</button>' +
      '<button class="btn xs ghost" type="button" data-act="exportBinV1">导出 V1 .bin</button>' +
      (counts.totalGames ? '<button class="btn xs ghost" type="button" data-act="clearArchive">清空</button>' : '') +
      '</div></div>';

    html += '<div class="arch-row" style="justify-content:space-between;margin:6px 0 8px">' +
      '<div class="chip-list" style="margin:0">' +
      '<button type="button" class="chip-btn' + (!archFilterBadOnly ? ' on' : '') + '" data-act="archFilterAll">全部对局 (' + games.length + ')</button>' +
      '<button type="button" class="chip-btn' + (archFilterBadOnly ? ' on' : '') + '" data-act="archFilterBad">只看含错题 (' + games.filter((g) => badByGame.get(g.id)).length + ')</button>' +
      '</div></div>';

    if (!list.length) {
      html += '<p class="dim-txt" style="text-align:center;padding:18px 0">' + (archFilterBadOnly ? '暂无已标注错题的对局' : '暂无已保存的完整对局，打完一局后会自动存入 IndexedDB') + '</p>';
    } else {
      html += '<div class="arch-list">';
      for (const g of list.slice(0, 60)) {
        const res = g.result || {};
        const meRole = g.landlord === 0 ? '地主' : '农民';
        const badN = badByGame.get(g.id) || 0;
        const tm = g.createdAt ? new Date(g.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : (g.t || '');
        html += '<div class="arch-item"><div class="arch-item-main">' +
          '<div><b>' + escHtml(tm) + '</b> · ' + meRole + ' <span class="pill ' + (res.iWon ? 'win' : 'lose') + '">' + (res.iWon ? '赢 ' : '输 ') + (res.delta || 0) + '</span> ' +
          (badN ? '<span class="pill bad">错题 ' + badN + '</span> ' : '') +
          (g.synced ? '<span class="pill sync">已上传</span>' : '') + '</div>' +
          '<div class="dim-txt">档位 ' + escHtml(g.effLevel || LEVEL_NAMES[g.level] || '') + ' · 共 ' + (g.plays ? g.plays.length : 0) + ' 手 · 底分 ' + (g.base || 1) + '</div>' +
          '</div><div class="arch-item-acts">' +
          '<button class="btn xs primary" type="button" data-act="openIns" data-gid="' + escHtml(g.id) + '">明牌/标错</button>' +
          '<button class="btn xs ghost" type="button" data-act="delGame" data-gid="' + escHtml(g.id) + '">删</button>' +
          '</div></div>';
      }
      html += '</div>';
    }
    showPanel(html, true);
  }

  async function openInspector(gameId, preferStep) {
    if (!window.DDZArchive) return;
    const game = await window.DDZArchive.getGame(gameId);
    if (!game) { toast('未找到该对局记录'); return; }
    const anns = await window.DDZArchive.listBadCases(gameId);
    INS.game = game;
    INS.anns = anns;
    INS.editing = false;
    INS.selIds = new Set();
    INS.selPass = false;
    INS.advTop = null;
    INS.openGen = S.gen;
    const plays = game.plays || [];
    if (typeof preferStep === 'number' && preferStep >= 0 && preferStep < plays.length) {
      INS.stepIdx = preferStep;
    } else if (anns.length) {
      INS.stepIdx = anns[0].stepIdx;
    } else {
      let lastAi = -1;
      for (let i = plays.length - 1; i >= 0; i--) if (plays[i].p !== 0) { lastAi = i; break; }
      INS.stepIdx = lastAi >= 0 ? lastAi : 0;
    }
    renderInspector();
  }

  function renderInspector() {
    const game = INS.game;
    const plays = game.plays || [];
    if (!plays.length) { toast('该局无出牌步骤'); openArchiveHub(); return; }
    INS.stepIdx = Math.max(0, Math.min(plays.length - 1, INS.stepIdx));
    const st = window.DDZArchive.replayTo(game, INS.stepIdx, window.DDZ);
    const play = plays[INS.stepIdx];
    const seatName = (p) => ['我', '电脑·右', '电脑·左'][p];
    const roleName = (p) => (p === game.landlord ? '地主' : '农民');
    const annMap = new Map(INS.anns.map((a) => [a.stepIdx, a]));
    const curAnn = annMap.get(INS.stepIdx);

    let html = '<div class="arch-head">' +
      '<button class="btn xs ghost" type="button" data-act="backArchive">← 牌谱库</button>' +
      '<h2>明牌复盘 · 第 ' + (INS.stepIdx + 1) + '/' + plays.length + ' 手</h2>' +
      '<button class="btn xs ghost" type="button" data-act="archClose">关闭</button></div>';

    html += '<div class="rep-nav">' +
      '<button class="btn xs ghost" type="button" data-act="insFirst">|&lt;</button>' +
      '<button class="btn xs ghost" type="button" data-act="insPrev">上一步</button>' +
      '<button class="btn xs ghost" type="button" data-act="insNext">下一步</button>' +
      '<button class="btn xs" type="button" data-act="insNextAi">⚡ 下一电脑</button>' +
      '<button class="btn xs ghost" type="button" data-act="insLast">&gt;|</button></div>';

    html += '<div class="rep-steps">';
    for (let i = 0; i < plays.length; i++) {
      const isAi = plays[i].p !== 0;
      const cls = 'st-chip' + (isAi ? ' ai' : '') + (annMap.has(i) ? ' has-bad' : '') + (i === INS.stepIdx ? ' cur' : '');
      html += '<button type="button" class="' + cls + '" data-step="' + i + '">' + (i + 1) + '</button>';
    }
    html += '</div>';

    // 三家明牌（按 电脑·左 -> 电脑·右 -> 我 顺序展示）
    html += '<div class="rep-seats">';
    for (const p of [2, 1, 0]) {
      const isAct = p === play.p;
      const pickable = INS.editing && isAct;
      html += '<div class="rep-seat' + (isAct ? ' active' : '') + '">' +
        '<div class="rep-seat-top"><span>' + seatName(p) + ' <span class="pill' + (p === game.landlord ? ' win' : '') + '">' + roleName(p) + '</span>' +
        (isAct ? ' ◀ 当前出手' : '') + '</span><span class="dim-txt">剩 ' + st.hands[p].length + ' 张</span></div>' +
        '<div class="rep-cards">' + miniCardsHtml(st.hands[p], { pickable, selIds: pickable ? INS.selIds : null }) + '</div></div>';
    }
    html += '</div>';

    html += '<div class="rep-table">' +
      '<div><b>桌面：</b>' + (st.last ? '跟 ' + seatName(st.lastBy) + ' 的 <b>' + TYPE_CN[st.last.info.type] + ' ' + handStr(st.last.cards) + '</b>' : '自由领出（无压牌限制）') + '</div>' +
      '<div><b>本步实际：</b>' + seatName(play.p) + '[' + escHtml(play.by || '') + '] → <b style="color:#0e6a44">' + idsMoveLabel(play.cards) + '</b></div>';
    if (play.top && play.top.length) {
      html += '<div class="dim-txt">AI 评估参考：' + play.top.map((t, idx) => ['①', '②', '③'][idx] + ' ' + idsMoveLabel(t.cards) + ' (' + t.q.toFixed(2) + ')').join(' · ') + '</div>';
    }
    html += '</div>';

    if (curAnn && !INS.editing) {
      html += '<div class="rep-ann-card">' +
        '<div><b>👎 已标低能手</b>' + (curAnn.reason ? ' · <span class="pill bad">' + escHtml(curAnn.reason) + '</span>' : '') + '</div>' +
        '<div>实际：' + idsMoveLabel(curAnn.badCards) + ' → <b>应出：' + idsMoveLabel(curAnn.goodCards) + '</b></div>' +
        (curAnn.note ? '<div class="dim-txt">备注：' + escHtml(curAnn.note) + '</div>' : '') +
        '<div class="arch-row"><button class="btn xs" type="button" data-act="insEdit">修改标注</button>' +
        '<button class="btn xs ghost" type="button" data-act="insDelAnn">删除标注</button></div></div>';
    }

    if (INS.editing) {
      // 枚举可切换的其他合法出法作为快捷标签
      let cands = window.DDZ.genMoves(st.ctx.hand);
      if (st.last) cands = cands.filter((m) => window.DDZ.canBeat(m, st.last.info));
      const seen15 = new Set();
      const candChoices = [];
      for (const m of cands) {
        const ids = m.cards.map((c) => c.id);
        if (sameRankSet(ids, play.cards)) continue;
        const sig = window.DDZNN ? window.DDZNN.cardsTo15(m.cards).join(',') : ids.join(',');
        if (seen15.has(sig)) continue;
        seen15.add(sig);
        candChoices.push(m);
      }
      candChoices.sort((a, b) => a.n - b.n || b.main - a.main);
      const quickList = candChoices.slice(0, 12);
      INS._quickCands = quickList;

      let pickStatus = '';
      if (INS.selPass) {
        pickStatus = st.last ? '<span style="color:#0e6a44;font-weight:700">✅ 已选：不出（不要）</span>' : '<span style="color:#b9321b">自由领出不能选“不要”</span>';
      } else if (INS.selIds.size) {
        const chosenCards = window.DDZArchive.idsToCards(Array.from(INS.selIds), window.DDZ);
        const cInfo = classify(chosenCards);
        if (!cInfo) pickStatus = '<span style="color:#b9321b">所选牌不构成合法牌型：' + handStr(chosenCards) + '</span>';
        else if (st.last && !canBeat(cInfo, st.last.info)) pickStatus = '<span style="color:#b9321b">管不上桌面的牌：' + TYPE_CN[cInfo.type] + ' ' + handStr(chosenCards) + '</span>';
        else if (sameRankSet(Array.from(INS.selIds), play.cards)) pickStatus = '<span style="color:#b9321b">与实际出牌点数相同，请换一手更合理的出法</span>';
        else pickStatus = '<span style="color:#0e6a44;font-weight:700">✅ 合法应出：' + TYPE_CN[cInfo.type] + ' ' + handStr(chosenCards) + '</span>';
      } else {
        pickStatus = '<span class="dim-txt">请直接点击上方' + seatName(play.p) + '手牌选出正确出牌，或点下方候选：</span>';
      }

      html += '<div class="rep-editor">' +
        '<div><b>指正「' + seatName(play.p) + '」这一步应该怎么出</b></div>' +
        '<div style="margin:5px 0">' + pickStatus + '</div>' +
        '<div class="chip-list">' +
        (st.last && !sameRankSet(null, play.cards) ? '<button type="button" class="chip-btn' + (INS.selPass ? ' on' : '') + '" data-act="insPass">不出 / 不要</button>' : '') +
        quickList.map((m, idx) => '<button type="button" class="chip-btn" data-cand="' + idx + '">' + TYPE_CN[m.type] + ' ' + handStr(m.cards) + '</button>').join('') +
        '<button type="button" class="chip-btn" data-act="insAskAi">🤖 让推演帮你算</button></div>';

      if (INS.advTop && INS.advTop.length) {
        html += '<div class="dim-txt" style="margin:4px 0">推演建议：' +
          INS.advTop.map((x, idx) => '<button type="button" class="chip-btn" data-adv="' + idx + '">' + moveText(x.m) + ' ' + pct(x.rate) + '</button>').join(' ') + '</div>';
      }

      html += '<div style="margin-top:6px"><b>原因标签：</b><div class="chip-list">' +
        BAD_REASONS.map((r) => '<button type="button" class="chip-btn' + (INS.reason === r ? ' on' : '') + '" data-reason="' + escHtml(r) + '">' + escHtml(r) + '</button>').join('') +
        '</div><input class="arch-input" id="annNote" style="width:100%" placeholder="可选备注（如：最后剩大王和3，应当先出大王）" value="' + escHtml(INS.note) + '"></div>' +
        '<div class="arch-row" style="margin-top:8px"><button class="btn xs primary" type="button" data-act="insSaveAnn">✅ 保存错题标注</button>' +
        '<button class="btn xs ghost" type="button" data-act="insCancelEdit">取消</button></div></div>';
    } else {
      html += '<div class="arch-row">' +
        (!curAnn ? '<button class="btn xs primary" type="button" data-act="insEdit">👎 电脑这步很 low · 标为错题</button>' : '') +
        '<button class="btn xs ghost" type="button" data-act="backArchive">返回列表</button></div>';
    }

    showPanel(html, true);
  }

  function readNoteInput() {
    const inp = $('annNote');
    if (inp) INS.note = inp.value;
  }

  function readSyncFromDom() {
    const inp = $('syncServerUrl');
    const tok = $('syncToken');
    const chk = $('syncAutoChk');
    const cfg = window.DDZArchive.loadSyncCfg();
    if (inp) cfg.serverUrl = inp.value.trim();
    if (tok) cfg.token = tok.value.trim();
    if (chk) cfg.autoUpload = !!chk.checked;
    window.DDZArchive.saveSyncCfg(cfg);
    return cfg;
  }

  $('overlay').addEventListener('click', async (e) => {
    const stepEl = e.target.closest('[data-step]');
    if (stepEl && INS.game) {
      INS.stepIdx = Number(stepEl.dataset.step);
      INS.editing = false; INS.selIds = new Set(); INS.selPass = false; INS.advTop = null;
      renderInspector();
      return;
    }
    const cardElHit = e.target.closest('[data-cid]');
    if (cardElHit && INS.editing) {
      readNoteInput();
      const cid = Number(cardElHit.dataset.cid);
      INS.selPass = false;
      if (INS.selIds.has(cid)) INS.selIds.delete(cid); else INS.selIds.add(cid);
      renderInspector();
      return;
    }
    const candEl = e.target.closest('[data-cand]');
    if (candEl && INS.editing && INS._quickCands) {
      readNoteInput();
      const m = INS._quickCands[Number(candEl.dataset.cand)];
      if (m) { INS.selPass = false; INS.selIds = new Set(m.cards.map((c) => c.id)); }
      renderInspector();
      return;
    }
    const advEl = e.target.closest('[data-adv]');
    if (advEl && INS.editing && INS.advTop) {
      readNoteInput();
      const item = INS.advTop[Number(advEl.dataset.adv)];
      if (item) {
        if (!item.m) { INS.selPass = true; INS.selIds = new Set(); }
        else { INS.selPass = false; INS.selIds = new Set(item.m.cards.map((c) => c.id)); }
      }
      renderInspector();
      return;
    }
    const reasonEl = e.target.closest('[data-reason]');
    if (reasonEl && INS.editing) {
      readNoteInput();
      INS.reason = reasonEl.dataset.reason;
      renderInspector();
      return;
    }

    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'start' || act === 'restart' || act === 'again') { hideOverlay(); newRound(); }
    else if (act === 'recap') runRecap();
    else if (act === 'resume' || act === 'review') hideOverlay();
    else if (act === 'archClose') closeOverlaySmart();
    else if (act === 'archive' || act === 'backArchive') { INS.editing = false; openArchiveHub(); }
    else if (act === 'inspectLast' && lastArchiveId) openInspector(lastArchiveId);
    else if (act === 'openIns') openInspector(b.dataset.gid);
    else if (act === 'delGame') {
      if (!confirm('确认删除该局存档及关联标注吗？')) return;
      await window.DDZArchive.deleteGame(b.dataset.gid);
      await refreshArchCounts();
      openArchiveHub();
    }
    else if (act === 'archFilterAll') { archFilterBadOnly = false; openArchiveHub(); }
    else if (act === 'archFilterBad') { archFilterBadOnly = true; openArchiveHub(); }
    else if (act === 'saveSyncCfg') { readSyncFromDom(); toast('服务器同步配置已保存', 1500); }
    else if (act === 'testSync') {
      const cfg = readSyncFromDom();
      if (!cfg.serverUrl) { toast('请先输入服务器地址'); return; }
      try {
        const headers = {};
        if (cfg.token) headers['Authorization'] = 'Bearer ' + cfg.token;
        const res = await fetch(cfg.serverUrl.replace(/\/+$/, '') + '/api/ddz/feedback/stats', { headers });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const st = await res.json();
        toast('连接成功：服务器已有 ' + (st.games || 0) + ' 局 / ' + (st.bad_cases || 0) + ' 错题', 2400);
      } catch (err) {
        toast('连接失败：' + (err.message || err), 2600);
      }
    }
    else if (act === 'uploadFeedback') {
      const cfg = readSyncFromDom();
      if (!cfg.serverUrl) { toast('请先填写服务器地址'); return; }
      try {
        const ret = await window.DDZArchive.uploadFeedback(cfg.serverUrl, { onlyUnsynced: true });
        await refreshArchCounts();
        toast('上传完成：新增 ' + ret.added_games + ' 局，' + ret.added_bad_cases + ' 条错题', 2400);
        openArchiveHub();
      } catch (err) {
        toast('上传失败：' + (err.message || err), 2600);
      }
    }
    else if (act === 'exportJsonl') {
      const [gs, bs] = await Promise.all([window.DDZArchive.listGames(), window.DDZArchive.listBadCases()]);
      if (!gs.length && !bs.length) { toast('暂无数据可导出'); return; }
      downloadText(window.DDZArchive.toJsonlBundle(gs, bs), 'ddz-feedback-' + new Date().toISOString().slice(0, 10) + '.jsonl');
    }
    else if (act === 'exportBinV2' || act === 'exportBinV1') {
      const ver = act === 'exportBinV2' ? 2 : 1;
      const [gs, bs] = await Promise.all([window.DDZArchive.listGames(), window.DDZArchive.listBadCases()]);
      if (!bs.length) { toast('暂无错题标注，请先进入某局「明牌/标错」'); return; }
      const gMap = new Map(gs.map((g) => [g.id, g]));
      const out = window.DDZArchive.encodeBadCasesBin(gMap, bs, window.DDZ, window.DDZNN, ver);
      if (!out.count) { toast('没有可编码的有效错题（共跳过 ' + out.skipped + ' 条）', 2200); return; }
      downloadBytes(out.buffer, 'ddz-bad-v' + ver + '-' + new Date().toISOString().slice(0, 10) + '.bin');
      toast('已导出 V' + ver + ' 错题包：' + out.count + ' 条', 2200);
    }
    else if (act === 'clearArchive') {
      if (!confirm('确认清空本地所有牌谱存档与错题标注吗？（不可恢复）')) return;
      await window.DDZArchive.clearAll();
      await refreshArchCounts();
      openArchiveHub();
    }
    else if (act === 'insFirst') { INS.stepIdx = 0; INS.editing = false; INS.advTop = null; renderInspector(); }
    else if (act === 'insLast') { INS.stepIdx = INS.game.plays.length - 1; INS.editing = false; INS.advTop = null; renderInspector(); }
    else if (act === 'insPrev') { INS.stepIdx = Math.max(0, INS.stepIdx - 1); INS.editing = false; INS.advTop = null; renderInspector(); }
    else if (act === 'insNext') { INS.stepIdx = Math.min(INS.game.plays.length - 1, INS.stepIdx + 1); INS.editing = false; INS.advTop = null; renderInspector(); }
    else if (act === 'insNextAi') {
      const ps = INS.game.plays;
      let nxt = -1;
      for (let i = INS.stepIdx + 1; i < ps.length; i++) if (ps[i].p !== 0) { nxt = i; break; }
      if (nxt < 0) { for (let i = 0; i <= INS.stepIdx; i++) if (ps[i].p !== 0) { nxt = i; break; } }
      if (nxt >= 0) { INS.stepIdx = nxt; INS.editing = false; INS.advTop = null; renderInspector(); }
    }
    else if (act === 'insEdit') {
      const cur = INS.anns.find((a) => a.stepIdx === INS.stepIdx);
      INS.editing = true;
      INS.advTop = null;
      if (cur) {
        INS.selPass = !cur.goodCards;
        INS.selIds = new Set(cur.goodCards || []);
        INS.reason = cur.reason || BAD_REASONS[0];
        INS.note = cur.note || '';
      } else {
        INS.selPass = false;
        INS.selIds = new Set();
        INS.reason = BAD_REASONS[0];
        INS.note = '';
      }
      renderInspector();
    }
    else if (act === 'insCancelEdit') { INS.editing = false; INS.advTop = null; renderInspector(); }
    else if (act === 'insPass') { readNoteInput(); INS.selPass = true; INS.selIds = new Set(); renderInspector(); }
    else if (act === 'insAskAi') {
      readNoteInput();
      const st = window.DDZArchive.replayTo(INS.game, INS.stepIdx, window.DDZ);
      toast('正在用推演分析这一步…', 1200);
      try {
        const res = await advise(st.ctx, INS.openGen, 400);
        if (INS.game && INS.editing && res && res.list) {
          INS.advTop = res.list.slice(0, 3);
          renderInspector();
        }
      } catch (err) { /* ignore */ }
    }
    else if (act === 'insDelAnn') {
      const cur = INS.anns.find((a) => a.stepIdx === INS.stepIdx);
      if (cur) {
        await window.DDZArchive.deleteBadCase(cur.id);
        INS.anns = await window.DDZArchive.listBadCases(INS.game.id);
        await refreshArchCounts();
        toast('已删除该条标注', 1500);
        renderInspector();
      }
    }
    else if (act === 'insSaveAnn') {
      readNoteInput();
      const game = INS.game;
      const play = game.plays[INS.stepIdx];
      const st = window.DDZArchive.replayTo(game, INS.stepIdx, window.DDZ);
      let goodIds = null;
      if (INS.selPass) {
        if (!st.last) { toast('自由领出回合不能选“不要”'); return; }
        goodIds = null;
      } else {
        if (!INS.selIds.size) { toast('请先点击手牌或候选选择正确的出牌'); return; }
        const chosenCards = window.DDZArchive.idsToCards(Array.from(INS.selIds), window.DDZ);
        const cInfo = classify(chosenCards);
        if (!cInfo) { toast('所选牌不构成合法牌型'); return; }
        if (st.last && !canBeat(cInfo, st.last.info)) { toast('管不上桌面的牌'); return; }
        goodIds = sortHand(chosenCards).map((c) => c.id);
      }
      if (sameRankSet(goodIds, play.cards)) {
        toast('所选出牌与实际出牌点数相同，请选择不同的出牌');
        return;
      }
      const existing = INS.anns.find((a) => a.stepIdx === INS.stepIdx);
      const ann = {
        id: existing ? existing.id : ('bad-' + game.id + '-' + INS.stepIdx + '-' + Date.now()),
        gameId: game.id,
        stepIdx: INS.stepIdx,
        seat: play.p,
        badCards: play.cards || null,
        goodCards: goodIds,
        reason: INS.reason || '其他',
        note: (INS.note || '').trim(),
        createdAt: Date.now(),
        synced: false,
      };
      await window.DDZArchive.saveBadCase(ann);
      INS.anns = await window.DDZArchive.listBadCases(game.id);
      INS.editing = false;
      await refreshArchCounts();
      toast('已保存错题标注（共 ' + INS.anns.length + ' 条/本局）', 1800);
      renderInspector();
    }
    else if (act === 'copylog') copyText('以下是斗地主人机对局记录，请评估电脑的出牌/叫牌水平，指出明显失误和最值得改进的问题。\n\n' + logToText(logs[logs.length - 1], logs.length));
    else if (act === 'copyall') copyText(allLogsText());
    else if (act === 'dlall') downloadText(allLogsText(), 'ddz-log-' + new Date().toISOString().slice(0, 10) + '.txt');
    else if (/^lv[0-3]$/.test(act)) {
      setLevel(+act[2]);
      document.querySelectorAll('#levelSeg button').forEach((x) => x.classList.toggle('on', x.dataset.act === act));
    }
    else if (act === 'resetScore') {
      stats = { score: 0, games: 0, wins: 0 };
      saveStats(); renderTop(); toast('积分已清空');
      hideOverlay();
    }
  });
  $('menuBtn').addEventListener('click', () => {
    if (S.phase === 'menu') return;
    showGameMenu();
  });

  // ---------- 对局流程 ----------
  async function newRound() {
    const gen = ++S.gen;
    if (level === 3) loadNN();
    const deck = shuffle(newDeck());
    Object.assign(S, {
      phase: 'bidding', paused: false, landlord: -1, bidMax: 0, bidder: -1, bids: [null, null, null],
      last: null, lastBy: -1, passes: 0, plays: [0, 0, 0], bombs: 0, base: 1,
      selected: new Set(), hintList: null, hintIdx: 0, humanTurn: false, resolve: null,
      played: new Array(18).fill(0), playedBy: [new Array(18).fill(0), new Array(18).fill(0), new Array(18).fill(0)], history: [],
      decisions: [], pending: null, smart: null, hinting: false,
    });
    S.hands = [deck.slice(0, 17), deck.slice(17, 34), deck.slice(34, 51)].map(sortHand);
    S.bottom = deck.slice(51);
    S.turn = Math.floor(Math.random() * 3);
    S.log = { t: new Date().toLocaleString('zh-CN', { hour12: false }), level: LEVEL_NAMES[level], bids: [], landlord: -1, base: 0, hands0: S.hands.map(handStr), bottom: handStr(S.bottom), plays: [], result: null };
    S.archive = {
      id: 'ddz-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      t: new Date().toISOString(),
      createdAt: Date.now(),
      level,
      effLevel: effLevel(),
      modelVersion: nnModel ? nnModel.version : 0,
      modelStep: nnModel ? nnModel.step : 0,
      startTurn: S.turn,
      hands0: S.hands.map((h) => h.map((c) => c.id)),
      bottom: S.bottom.map((c) => c.id),
      bids: [],
      landlord: -1,
      base: 1,
      plays: [],
      result: null,
    };
    clearAllPlayed();
    renderAll(true);
    await tick(650);
    if (S.gen !== gen) return;

    const start = S.turn;
    for (let i = 0; i < 3; i++) {
      const p = (start + i) % 3;
      S.turn = p;
      renderSeats();
      let v;
      if (p === 0) {
        const a = await humanAct();
        if (S.gen !== gen) return;
        v = a.bid;
      } else {
        const t0 = Date.now();
        if (level >= 1) {
          v = await drive(bidGen(S.hands[p], S.bidMax, Math.random, { n: 40 }), gen);
          if (S.gen !== gen) return;
        } else {
          v = aiBid(S.hands[p], S.bidMax);
        }
        await tick(Math.max(150, 700 - (Date.now() - t0)));
        if (S.gen !== gen) return;
      }
      S.bids[p] = v;
      const bidBy = p === 0 ? '玩家' : (level >= 1 ? '电脑·模拟叫牌' : '电脑·手牌估值');
      S.log.bids.push({ p, v, by: bidBy });
      if (S.archive) S.archive.bids.push({ p, v, by: bidBy });
      if (v > S.bidMax) { S.bidMax = v; S.bidder = p; }
      showTag(p, v ? '叫' + v + '分' : '不叫', v ? 'bid' : '');
      renderTop();
      if (v === 3) break;
      await tick(350);
      if (S.gen !== gen) return;
    }

    if (S.bidMax === 0) {
      toast('无人叫分，重新发牌', 1500);
      await tick(1600);
      if (S.gen === gen) newRound();
      return;
    }

    S.landlord = S.bidder;
    S.base = S.bidMax;
    S.log.landlord = S.landlord; S.log.base = S.base;
    if (S.archive) {
      S.archive.landlord = S.landlord;
      S.archive.base = S.base;
      S.archive.effLevel = effLevel();
      S.archive.modelVersion = nnModel ? nnModel.version : 0;
      S.archive.modelStep = nnModel ? nnModel.step : 0;
    }
    S.hands[S.landlord] = sortHand(S.hands[S.landlord].concat(S.bottom));
    S.phase = 'playing';
    S.turn = S.landlord;
    clearAllPlayed();
    renderAll(S.landlord === 0);
    toast(NAMES[S.landlord] + '是地主', 1400);
    await tick(1200);
    if (S.gen === gen) playLoop(gen);
  }

  function applyPlay(p, cards) {
    const info = classify(cards);
    const ids = new Set(cards.map((c) => c.id));
    S.hands[p] = S.hands[p].filter((c) => !ids.has(c.id));
    S.last = { info, cards: sortHand(cards) };
    S.lastBy = p;
    S.passes = 0;
    S.history.push({ cards });
    S.plays[p]++;
    for (const c of cards) { S.played[c.rank]++; S.playedBy[p][c.rank]++; }
    if (info.type === 'bomb' || info.type === 'rocket') {
      S.bombs++;
      toast(info.type === 'rocket' ? '火箭！倍数翻倍' : '炸弹！倍数翻倍', 1200);
    }
    showCards(p, S.last.cards);
    if (p === 0) { S.selected.clear(); renderHand(); }
    renderTop(); renderSeats();
  }

  async function playLoop(gen) {
    while (S.gen === gen && S.phase === 'playing') {
      const p = S.turn;
      clearPlayed(p);
      renderSeats();
      let act, by = '玩家', nnInfo = null;
      if (p === 0) {
        S.hintList = null; S.hintIdx = 0; S.hintUsed = false; S.smart = null; showAdvice('');
        S.pending = snapCtx(0);
        if (S.last && !hints(S.hands[0], S.last.info).length) {
          toast('没有能大过的牌', 1000);
          await tick(1100);
          act = { pass: true };
        } else {
          act = await humanAct();
        }
        if (S.pending && S.gen === gen) {
          S.decisions.push({ ctx: S.pending, cards: act.play || null, hint: !!S.hintUsed, k: S.decisions.length + 1 });
          S.pending = null; showAdvice('');
        }
      } else {
        const t0 = Date.now();
        const ctx = {
          hand: S.hands[p], last: S.last && S.last.info, lastBy: S.lastBy,
          me: p, landlord: S.landlord, counts: S.hands.map((h) => h.length),
          played: S.played, playedBy: S.playedBy, bottom: S.bottom, passes: S.passes, level,
          history: S.history, bombs: S.bombs, bid: S.base || 2,
        };
        let mv;
        nnInfo = {};
        by = '电脑·' + effLevel();
        if (level === 3 && nnModel && window.DDZNN) {
          const mcOut = {};
          mv = await drive(mcGen(ctx, Math.random, { ms: 550, nn: nnModel, nnLib: window.DDZNN, out: mcOut }), gen);
          if (S.gen !== gen) return;
          if (mcOut.cands && mcOut.n) {
            nnInfo.n = mcOut.cands.length;
            const scored = mcOut.cands.map((m, i) => ({
              m,
              q: (mcOut.wins[i] / mcOut.n) + 0.06 * (mcOut.priors ? mcOut.priors[i] : 0.5),
            }));
            scored.sort((a, b) => b.q - a.q);
            nnInfo.top = scored.slice(0, 3);
          }
        } else if (level >= 2) {
          // 推演在后台分片进行，最长约 0.5 秒，界面不卡
          const mcOut = {};
          mv = await drive(mcGen(ctx, Math.random, { ms: 500, out: mcOut }), gen);
          if (S.gen !== gen) return;
          if (mcOut.cands && mcOut.n) {
            nnInfo.n = mcOut.cands.length;
            const scored = mcOut.cands.map((m, i) => ({ m, q: mcOut.wins[i] / mcOut.n }));
            scored.sort((a, b) => b.q - a.q);
            nnInfo.top = scored.slice(0, 3);
          }
        } else {
          mv = aiPlay(ctx);
        }
        await tick(Math.max(150, 700 + Math.random() * 500 - (Date.now() - t0)));
        if (S.gen !== gen) return;
        act = mv ? { play: mv.cards } : { pass: true };
      }
      if (S.gen !== gen) return;

      {
        const info = act.play ? classify(act.play) : null;
        const e = { p, by, hand: handStr(S.hands[p]), free: !S.last, last: S.last ? TYPE_CN[S.last.info.type] + ' ' + handStr(S.last.cards) : '',
          cards: act.play ? handStr(act.play) : null, type: info ? info.type : null };
        if (p === 0 && S.hintUsed) e.hint = true;
        if (nnInfo && nnInfo.top) e.top = nnInfo.top.map((x) => (x.m ? TYPE_CN[x.m.type] + ' ' + handStr(x.m.cards) : '不要') + ' ' + x.q.toFixed(2)).join('；') + '（共 ' + nnInfo.n + ' 种出法）';
        S.log.plays.push(e);
        if (S.archive) {
          S.archive.plays.push({
            p, by,
            cards: act.play ? sortHand(act.play).map((c) => c.id) : null,
            type: info ? info.type : null,
            free: !S.last,
            hint: p === 0 && !!S.hintUsed,
            top: nnInfo && nnInfo.top ? nnInfo.top.map((x) => ({
              cards: x.m ? sortHand(x.m.cards).map((c) => c.id) : null,
              q: Number(x.q.toFixed(4)),
            })) : null,
          });
        }
      }
      if (act.play) {
        applyPlay(p, act.play);
        if (S.hands[p].length === 0) {
          await tick(700);
          if (S.gen === gen) endGame(p);
          return;
        }
      } else {
        showTag(p, '不要');
        S.history.push({ cards: null });
        S.passes++;
      }

      if (S.passes === 2) {
        await tick(700);
        if (S.gen !== gen) return;
        clearAllPlayed();
        S.last = null;
        S.passes = 0;
        S.turn = S.lastBy;
      } else {
        S.turn = (p + 1) % 3;
      }
    }
  }

  function endGame(winner) {
    S.phase = 'over';
    S.humanTurn = false;
    const L = S.landlord;
    const landlordWon = winner === L;
    const farmerPlays = S.plays[(L + 1) % 3] + S.plays[(L + 2) % 3];
    const spring = landlordWon && farmerPlays === 0;
    const antiSpring = !landlordWon && S.plays[L] === 1;
    const bombMult = Math.pow(2, S.bombs);
    const unit = S.base * bombMult * (spring || antiSpring ? 2 : 1);
    const iAmLandlord = L === 0;
    const iWon = iAmLandlord ? landlordWon : !landlordWon;
    const delta = (iAmLandlord ? 2 : 1) * unit * (iWon ? 1 : -1);

    stats.score += delta;
    stats.games += 1;
    if (iWon) stats.wins += 1;
    saveStats();
    S.log.result = { winner, landlordWon, bombs: S.bombs, spring, antiSpring, iWon, delta: Math.abs(delta), left: S.hands.map((h) => (h.length ? handStr(h) : '')) };
    logs.push(S.log); saveLogs();

    if (S.archive && window.DDZArchive) {
      S.archive.result = S.log.result;
      const doneGame = S.archive;
      lastArchiveId = doneGame.id;
      window.DDZArchive.saveGame(doneGame).then(() => {
        refreshArchCounts();
        const cfg = window.DDZArchive.loadSyncCfg();
        if (cfg.autoUpload && cfg.serverUrl) {
          window.DDZArchive.uploadFeedback(cfg.serverUrl, { onlyUnsynced: true, gameIds: [doneGame.id] })
            .then(() => refreshArchCounts())
            .catch(() => {});
        }
      }).catch(() => {});
    }

    // 亮出对手剩余的牌
    for (let p = 1; p < 3; p++) if (S.hands[p].length) showCards(p, S.hands[p], true);
    renderTop(); renderSeats();

    const parts = ['底分 ' + S.base];
    if (S.bombs) parts.push('炸弹 ×' + bombMult);
    if (spring) parts.push('春天 ×2');
    if (antiSpring) parts.push('反春天 ×2');
    const role = iAmLandlord ? '地主' : '农民';
    showPanel(
      '<h2 class="' + (iWon ? 'win' : 'lose') + '">' + (iWon ? '你赢了！' : '你输了') + '</h2>' +
      '<p>你是' + role + '，' + (landlordWon ? '地主' : '农民') + '获胜</p>' +
      '<p>' + parts.join(' · ') + '</p>' +
      '<div class="delta ' + (delta >= 0 ? 'pos' : 'neg') + '">' + (delta >= 0 ? '+' : '') + delta + '</div>' +
      '<div class="stats">' + statsLine() + '</div>' +
      '<div class="btns"><button class="btn primary" type="button" data-act="again">再来一局</button>' +
      (lastArchiveId ? '<button class="btn" type="button" data-act="inspectLast">明牌复盘 / 标低能手</button>' : '') +
      '<button class="btn" type="button" data-act="recap">赛后复盘（算法体检）</button>' +
      '<button class="btn ghost" type="button" data-act="copylog">复制本局记录</button>' +
      '<button class="btn ghost" type="button" data-act="review">查看牌桌</button></div>'
    );
  }

  // ---------- 初始化 ----------
  function buildSeats() {
    const chars = ['我', '右', '左'];
    for (let p = 0; p < 3; p++) {
      $('seat' + p).innerHTML =
        '<div class="avatar"><span>' + chars[p] + '</span><em class="badge"></em></div>' +
        '<div class="meta"><span class="nm">' + NAMES[p] + '</span><span class="cnt"><i class="mb"></i><b>0</b></span></div>';
    }
  }

  buildSeats();
  bindHand();
  renderTop();
  renderSeats();
  showStartMenu();
  window.addEventListener('resize', () => renderHand());

  // 供自动化测试使用
  window.__ddz = { S, runRecap, toggleCard: (i) => { setSel(i, !S.selected.has(S.hands[0][i].id)); updatePlayBtn(); } };

  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol) && !window.Capacitor) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }
})();
