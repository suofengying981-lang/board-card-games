/* 斗地主对局全量存档（IndexedDB）、确定性明牌回放与人工错题二进制编码
   纯函数 + IndexedDB 异步封装，浏览器与 Node.js 通用 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DDZArchive = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DB_NAME = 'ddz-archive-v1';
  const DB_VER = 1;
  const MAX_GAMES = 2000;
  const SYNC_KEY = 'ddz-sync-cfg-v1';

  let _deckCache = null;
  function getDeck(DDZ) {
    if (_deckCache) return _deckCache;
    const lib = DDZ || (typeof window !== 'undefined' && window.DDZ) || null;
    if (lib && lib.newDeck) {
      _deckCache = lib.newDeck();
      return _deckCache;
    }
    const d = [];
    let id = 0;
    for (let r = 3; r <= 15; r++) for (let s = 0; s < 4; s++) d.push({ id: id++, rank: r, suit: s });
    d.push({ id: id++, rank: 16, suit: -1 });
    d.push({ id: id++, rank: 17, suit: -1 });
    _deckCache = d;
    return d;
  }

  function idsToCards(ids, DDZ) {
    if (!ids || !ids.length) return [];
    const deck = getDeck(DDZ);
    const lib = DDZ || (typeof window !== 'undefined' && window.DDZ) || null;
    const cards = ids.map((id) => deck[id]).filter(Boolean);
    return lib && lib.sortHand ? lib.sortHand(cards) : cards;
  }

  function sameCardsById(a, b) {
    const la = a ? a.length : 0, lb = b ? b.length : 0;
    if (la !== lb) return false;
    if (la === 0) return true;
    const sa = a.slice().sort((x, y) => x - y);
    const sb = b.slice().sort((x, y) => x - y);
    for (let i = 0; i < la; i++) if (sa[i] !== sb[i]) return false;
    return true;
  }

  function cloneSyncArr(a) { return a.slice(); }

  /**
   * 确定性回放到第 stepIdx 手出牌之前（0 <= stepIdx <= game.plays.length）。
   * 返回 { hands, bottom, landlord, turn, last, lastBy, passes, bombs, history, played, playedBy, ctx }
   */
  function replayTo(game, stepIdx, DDZ) {
    const lib = DDZ || (typeof window !== 'undefined' && window.DDZ);
    if (!lib || !lib.classify) throw new Error('DDZ engine required for replay');
    const L = game.landlord;
    if (L < 0 || L > 2) throw new Error('invalid landlord in game');
    const bottom = idsToCards(game.bottom, lib);
    const hands = [0, 1, 2].map((p) => idsToCards(game.hands0[p], lib));
    hands[L] = lib.sortHand(hands[L].concat(bottom));

    const played = new Array(18).fill(0);
    const playedBy = [new Array(18).fill(0), new Array(18).fill(0), new Array(18).fill(0)];
    const history = [];
    let last = null, lastBy = -1, passes = 0, bombs = 0, turn = L;

    const plays = game.plays || [];
    const limit = Math.max(0, Math.min(stepIdx, plays.length));
    for (let k = 0; k < limit; k++) {
      const e = plays[k];
      const p = e.p;
      if (p !== turn) {
        throw new Error('replay turn mismatch at step ' + k + ': expected ' + turn + ', got ' + p);
      }
      if (e.cards && e.cards.length) {
        const cards = idsToCards(e.cards, lib);
        const info = lib.classify(cards);
        if (!info) throw new Error('invalid cards in replay at step ' + k);
        const idSet = new Set(cards.map((c) => c.id));
        const beforeLen = hands[p].length;
        hands[p] = hands[p].filter((c) => !idSet.has(c.id));
        if (hands[p].length !== beforeLen - cards.length) {
          throw new Error('card ownership mismatch at step ' + k);
        }
        last = { info, cards };
        lastBy = p;
        passes = 0;
        for (const c of cards) {
          played[c.rank]++;
          playedBy[p][c.rank]++;
        }
        if (info.type === 'bomb' || info.type === 'rocket') bombs++;
        history.push({ cards });
      } else {
        history.push({ cards: null });
        passes++;
      }
      if (passes === 2) {
        last = null;
        passes = 0;
        turn = lastBy;
      } else {
        turn = (p + 1) % 3;
      }
    }

    const ctx = {
      hand: hands[turn].slice(),
      last: last && last.info,
      lastBy,
      me: turn,
      landlord: L,
      counts: hands.map((h) => h.length),
      played: cloneSyncArr(played),
      playedBy: playedBy.map(cloneSyncArr),
      bottom: bottom.slice(),
      passes,
      level: 2,
      history: history.slice(),
      bombs,
      bid: game.base || 2,
    };
    return { hands, bottom, landlord: L, turn, last, lastBy, passes, bombs, history, played, playedBy, ctx };
  }

  function actFeat(cardsOrNull, NN) {
    const out = new Uint8Array(60);
    if (cardsOrNull && cardsOrNull.length) {
      const c15 = NN.cardsTo15(cardsOrNull);
      for (let i = 0; i < 15; i++) for (let j = 0; j < c15[i]; j++) out[i * 4 + j] = 1;
    }
    return out;
  }

  function writeFloat32LE(buf, off, val) {
    new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setFloat32(off, val, true);
  }

  /**
   * 将单条人工错题标注编码为 distill.py --bad-cases 兼容的二进制记录：
   * [me(u8), n=2(u8), state(u8[sdim]), goodAct(u8[60]), +1.0(f32le), badAct(u8[60]), -1.0(f32le)]
   */
  function encodeBadCaseRecord(game, ann, DDZ, NN, version) {
    const ver = version >= 2 ? 2 : 1;
    const sdim = ver >= 2 ? (NN.SDIM_V2 || 1064) : (NN.SDIM || 611);
    const play = game && game.plays && game.plays[ann.stepIdx];
    if (!play) throw new Error('missing play at stepIdx ' + ann.stepIdx);

    const badIds = ann.badCards !== undefined ? ann.badCards : play.cards;
    const goodIds = ann.goodCards;
    if (sameCardsById(goodIds, badIds)) {
      throw new Error('goodCards identical to badCards');
    }

    const st = replayTo(game, ann.stepIdx, DDZ);
    if (st.turn !== play.p) throw new Error('seat mismatch at replay step');
    if (ann.seat !== undefined && ann.seat !== play.p) throw new Error('annotation seat mismatch');

    const goodCards = goodIds && goodIds.length ? idsToCards(goodIds, DDZ) : null;
    const badCards = badIds && badIds.length ? idsToCards(badIds, DDZ) : null;

    const gFeat = actFeat(goodCards, NN);
    const bFeat = actFeat(badCards, NN);
    let sameFeat = true;
    for (let i = 0; i < 60; i++) if (gFeat[i] !== bFeat[i]) { sameFeat = false; break; }
    if (sameFeat) {
      throw new Error('goodCards and badCards have identical card ranks');
    }

    // 校验建议的正确出牌确实合法且可管上当前牌桌面
    if (goodCards) {
      const gInfo = DDZ.classify(goodCards);
      if (!gInfo) throw new Error('goodCards is not a valid card type');
      if (st.last && !DDZ.canBeat(gInfo, st.last.info)) {
        throw new Error('goodCards cannot beat table cards');
      }
      const handSet = new Set(st.ctx.hand.map((c) => c.id));
      if (!goodCards.every((c) => handSet.has(c.id))) {
        throw new Error('goodCards not in acting player hand');
      }
    } else if (!st.last) {
      throw new Error('cannot pass on free lead turn');
    }

    const { s, me } = NN.buildState({ version: ver, sdim }, st.ctx, DDZ);
    if (s.length !== sdim) throw new Error('unexpected state length ' + s.length);

    const rec = new Uint8Array(2 + sdim + 2 * 64);
    rec[0] = me;
    rec[1] = 2;
    rec.set(s, 2);

    const gOff = 2 + sdim;
    rec.set(actFeat(goodCards, NN), gOff);
    writeFloat32LE(rec, gOff + 60, 1.0);

    const bOff = gOff + 64;
    rec.set(actFeat(badCards, NN), bOff);
    writeFloat32LE(rec, bOff + 60, -1.0);

    return rec;
  }

  function encodeBadCasesBin(gamesById, annotations, DDZ, NN, version) {
    const chunks = [];
    let totalBytes = 0;
    const errors = [];
    for (const ann of annotations || []) {
      const game = gamesById instanceof Map ? gamesById.get(ann.gameId) : gamesById[ann.gameId];
      if (!game) {
        errors.push({ id: ann.id, error: 'game not found: ' + ann.gameId });
        continue;
      }
      try {
        const rec = encodeBadCaseRecord(game, ann, DDZ, NN, version);
        chunks.push(rec);
        totalBytes += rec.length;
      } catch (e) {
        errors.push({ id: ann.id, error: e.message || String(e) });
      }
    }
    const buffer = new Uint8Array(totalBytes);
    let off = 0;
    for (const c of chunks) {
      buffer.set(c, off);
      off += c.length;
    }
    return { buffer, count: chunks.length, skipped: errors.length, errors };
  }

  function toJsonlBundle(games, annotations) {
    const lines = [];
    for (const g of games || []) lines.push(JSON.stringify({ kind: 'game', data: g }));
    for (const a of annotations || []) lines.push(JSON.stringify({ kind: 'bad_case', data: a }));
    return lines.join('\n') + (lines.length ? '\n' : '');
  }

  // ---------- IndexedDB 与服务端同步（仅浏览器端） ----------
  let _dbPromise = null;
  function hasIDB() {
    return typeof indexedDB !== 'undefined';
  }

  function openDB() {
    if (!hasIDB()) return Promise.resolve(null);
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VER);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('games')) {
            const gs = db.createObjectStore('games', { keyPath: 'id' });
            gs.createIndex('createdAt', 'createdAt', { unique: false });
          }
          if (!db.objectStoreNames.contains('badCases')) {
            const bs = db.createObjectStore('badCases', { keyPath: 'id' });
            bs.createIndex('gameId', 'gameId', { unique: false });
            bs.createIndex('createdAt', 'createdAt', { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => { _dbPromise = null; resolve(null); };
      } catch (e) {
        _dbPromise = null;
        resolve(null);
      }
    });
    return _dbPromise;
  }

  function idbReq(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function txDone(tx, valFn) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve(valFn ? valFn() : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
  }

  async function saveGame(game) {
    const db = await openDB();
    if (!db) return null;
    const item = Object.assign({ createdAt: Date.now(), synced: false }, game);
    const tx = db.transaction(['games', 'badCases'], 'readwrite');
    const gs = tx.objectStore('games');
    const bs = tx.objectStore('badCases');
    const done = txDone(tx, () => item);
    gs.put(item);
    // 在同步 onsuccess 回调链内完成超限清理，避免微任务挂起导致事务失效
    const gReq = gs.getAll();
    gReq.onsuccess = () => {
      const allGames = gReq.result || [];
      if (allGames.length <= MAX_GAMES) return;
      const bReq = bs.getAll();
      bReq.onsuccess = () => {
        const protectedIds = new Set((bReq.result || []).map((a) => a.gameId));
        allGames.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        let excess = allGames.length - MAX_GAMES;
        for (const g of allGames) {
          if (excess <= 0) break;
          if (!protectedIds.has(g.id)) {
            gs.delete(g.id);
            excess--;
          }
        }
      };
    };
    return done;
  }

  async function getGame(id) {
    const db = await openDB();
    if (!db) return null;
    const tx = db.transaction('games', 'readonly');
    return idbReq(tx.objectStore('games').get(id));
  }

  async function listGames(limit) {
    const db = await openDB();
    if (!db) return [];
    const tx = db.transaction('games', 'readonly');
    const all = await idbReq(tx.objectStore('games').getAll());
    all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return limit ? all.slice(0, limit) : all;
  }

  async function saveBadCase(ann) {
    const db = await openDB();
    if (!db) return null;
    const item = Object.assign({ createdAt: Date.now(), synced: false }, ann);
    const tx = db.transaction('badCases', 'readwrite');
    const done = txDone(tx, () => item);
    tx.objectStore('badCases').put(item);
    return done;
  }

  async function listBadCases(gameId) {
    const db = await openDB();
    if (!db) return [];
    const tx = db.transaction('badCases', 'readonly');
    const st = tx.objectStore('badCases');
    const rows = gameId ? await idbReq(st.index('gameId').getAll(gameId)) : await idbReq(st.getAll());
    rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return rows;
  }

  async function deleteBadCase(id) {
    const db = await openDB();
    if (!db) return;
    const tx = db.transaction('badCases', 'readwrite');
    const done = txDone(tx);
    tx.objectStore('badCases').delete(id);
    return done;
  }

  async function deleteGame(id) {
    const db = await openDB();
    if (!db) return;
    const tx = db.transaction(['games', 'badCases'], 'readwrite');
    const gs = tx.objectStore('games');
    const bs = tx.objectStore('badCases');
    const done = txDone(tx);
    gs.delete(id);
    const q = bs.index('gameId').getAll(id);
    q.onsuccess = () => {
      for (const a of q.result || []) bs.delete(a.id);
    };
    return done;
  }

  async function clearAll() {
    const db = await openDB();
    if (!db) return;
    const tx = db.transaction(['games', 'badCases'], 'readwrite');
    const done = txDone(tx);
    tx.objectStore('games').clear();
    tx.objectStore('badCases').clear();
    return done;
  }

  async function getCounts() {
    const db = await openDB();
    if (!db) return { totalGames: 0, unsyncedGames: 0, totalBad: 0, unsyncedBad: 0 };
    const tx = db.transaction(['games', 'badCases'], 'readonly');
    const [games, bads] = await Promise.all([
      idbReq(tx.objectStore('games').getAll()),
      idbReq(tx.objectStore('badCases').getAll()),
    ]);
    return {
      totalGames: games.length,
      unsyncedGames: games.filter((g) => !g.synced).length,
      totalBad: bads.length,
      unsyncedBad: bads.filter((b) => !b.synced).length,
    };
  }

  async function markSynced(gameIds, badIds) {
    const db = await openDB();
    if (!db) return;
    const tx = db.transaction(['games', 'badCases'], 'readwrite');
    const gs = tx.objectStore('games');
    const bs = tx.objectStore('badCases');
    const done = txDone(tx);
    for (const id of gameIds || []) {
      const rq = gs.get(id);
      rq.onsuccess = () => {
        if (rq.result) { rq.result.synced = true; gs.put(rq.result); }
      };
    }
    for (const id of badIds || []) {
      const rq = bs.get(id);
      rq.onsuccess = () => {
        if (rq.result) { rq.result.synced = true; bs.put(rq.result); }
      };
    }
    return done;
  }

  function loadSyncCfg() {
    const def = { serverUrl: '', token: '', autoUpload: false };
    try {
      const raw = JSON.parse(localStorage.getItem(SYNC_KEY) || '{}');
      if (raw && typeof raw === 'object') Object.assign(def, raw);
    } catch (e) { /* ignore */ }
    if (!def.serverUrl && typeof location !== 'undefined' && /^https?:$/.test(location.protocol) && location.pathname.indexOf('/game/') === 0) {
      def.serverUrl = location.origin;
    }
    return def;
  }

  function saveSyncCfg(cfg) {
    try { localStorage.setItem(SYNC_KEY, JSON.stringify(cfg)); } catch (e) { /* ignore */ }
  }

  async function uploadFeedback(serverUrl, opts) {
    const url = (serverUrl || '').trim().replace(/\/+$/, '');
    if (!url) throw new Error('请先填写训练服务器地址');
    const o = opts || {};
    const cfg = loadSyncCfg();
    const token = (o.token !== undefined ? o.token : cfg.token || '').trim();
    const allGames = await listGames();
    const allBads = await listBadCases();
    let games = o.onlyUnsynced ? allGames.filter((g) => !g.synced) : allGames;
    let bads = o.onlyUnsynced ? allBads.filter((b) => !b.synced) : allBads;
    if (o.gameIds) {
      const idSet = new Set(o.gameIds);
      games = allGames.filter((g) => idSet.has(g.id));
    }
    // 随错题一起附带关联牌局（确保服务端哪怕只收到错题也能还原完整状态）
    const gameIdSet = new Set(games.map((g) => g.id));
    for (const b of bads) {
      if (!gameIdSet.has(b.gameId)) {
        const g = allGames.find((x) => x.id === b.gameId);
        if (g) { games.push(g); gameIdSet.add(g.id); }
      }
    }
    if (!games.length && !bads.length) {
      return { ok: true, added_games: 0, added_bad_cases: 0, uploadedGames: 0, uploadedBads: 0 };
    }
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 12000) : null;
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = 'Bearer ' + token;
      const res = await fetch(url + '/api/ddz/feedback', {
        method: 'POST',
        headers,
        body: JSON.stringify({ games, annotations: bads }),
        signal: ctrl ? ctrl.signal : undefined,
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (!data || !data.ok) throw new Error((data && data.error) || '服务端返回失败');
      await markSynced(games.map((g) => g.id), bads.map((b) => b.id));
      return Object.assign({ uploadedGames: games.length, uploadedBads: bads.length }, data);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    getDeck, idsToCards, sameCardsById, replayTo, actFeat,
    encodeBadCaseRecord, encodeBadCasesBin, toJsonlBundle,
    saveGame, getGame, listGames, saveBadCase, listBadCases,
    deleteBadCase, deleteGame, clearAll, getCounts, markSynced,
    loadSyncCfg, saveSyncCfg, uploadFeedback,
  };
});
