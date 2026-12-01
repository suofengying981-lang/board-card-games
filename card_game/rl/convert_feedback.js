/* 将前端收集的 JSONL 牌谱与人工错题标注转换为 PyTorch 蒸馏训练数据：
 *   1) bad[_v2].bin          -> 喂给 python rl/distill.py --bad-cases
 *   2) games_teacher[_v2].bin -> 对真实人机实战局做 AlphaZero/MC 推演，喂给 distill.py --data
 *
 * 用法：
 *   node rl/convert_feedback.js --in feedback/raw --out feedback --v2 [--ms 80] [--model ddz_nn.bin]
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const DDZ = require(path.join(root, 'engine.js'));
const NN = require(path.join(root, 'nn.js'));
const Archive = require(path.join(root, 'ddz-archive.js'));

const args = process.argv.slice(2);
let inPath = path.join(root, 'feedback', 'raw');
let outDir = path.join(root, 'feedback');
let version = 2;
let ms = 80;
let cands = 8;
let modelPath = '';

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--in' && i + 1 < args.length) inPath = path.resolve(args[++i]);
  else if (a === '--out' && i + 1 < args.length) outDir = path.resolve(args[++i]);
  else if (a === '--v1') version = 1;
  else if (a === '--v2') version = 2;
  else if (a === '--ms' && i + 1 < args.length) ms = Math.max(0, +args[++i] || 0);
  else if (a === '--cands' && i + 1 < args.length) cands = Math.max(2, +args[++i] || 8);
  else if (a === '--model' && i + 1 < args.length) modelPath = args[++i];
  else if (a.startsWith('--model=')) modelPath = a.slice(8);
}

let model = null;
if (modelPath) {
  const resolved = path.isAbsolute(modelPath) ? modelPath : path.resolve(root, modelPath);
  if (fs.existsSync(resolved)) {
    const b = fs.readFileSync(resolved);
    model = NN.parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    console.error('[convert_feedback] 已加载辅助模型:', resolved, 'v' + model.version);
  }
}

function collectInputFiles(target) {
  if (!fs.existsSync(target)) return [];
  const st = fs.statSync(target);
  if (st.isFile()) return [target];
  return fs.readdirSync(target)
    .filter((f) => f.endsWith('.jsonl') || f.endsWith('.json'))
    .sort()
    .map((f) => path.join(target, f));
}

const files = collectInputFiles(inPath);
const gamesMap = new Map();
const annsMap = new Map();

for (const f of files) {
  const text = fs.readFileSync(f, 'utf8').trim();
  if (!text) continue;
  const base = path.basename(f);
  if (text.startsWith('{') && f.endsWith('.json')) {
    try {
      const obj = JSON.parse(text);
      for (const g of obj.games || []) if (g && g.id) gamesMap.set(g.id, g);
      for (const a of obj.annotations || []) if (a && a.id) annsMap.set(a.id, a);
    } catch (e) { console.error('[warn] JSON parse failed:', f, e.message); }
    continue;
  }
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try {
      const obj = JSON.parse(s);
      if (obj && obj.kind === 'game' && obj.data && obj.data.id) {
        gamesMap.set(obj.data.id, obj.data);
      } else if (obj && obj.kind === 'bad_case' && obj.data && obj.data.id) {
        annsMap.set(obj.data.id, obj.data);
      } else if (obj && obj.gameId && obj.stepIdx !== undefined && obj.id) {
        annsMap.set(obj.id, obj);
      } else if (obj && obj.hands0 && obj.plays && obj.id) {
        gamesMap.set(obj.id, obj);
      } else if (base === 'bad_cases.jsonl' && obj && obj.id) {
        annsMap.set(obj.id, obj);
      } else if (base === 'games.jsonl' && obj && obj.id) {
        gamesMap.set(obj.id, obj);
      }
    } catch (e) { /* skip malformed line */ }
  }
}

fs.mkdirSync(outDir, { recursive: true });
const tag = version >= 2 ? 'v2' : 'v1';
const sdim = version >= 2 ? NN.SDIM_V2 : NN.SDIM;

// 1) 导出人工错题对比训练包
const annsList = Array.from(annsMap.values());
const badRes = Archive.encodeBadCasesBin(gamesMap, annsList, DDZ, NN, version);
const badOut = path.join(outDir, 'bad_' + tag + '.bin');
fs.writeFileSync(badOut, badRes.buffer);

// 2) 从真实人机牌局生成多候选 AlphaZero/MC 教师数据
function writeTeacherRecord(fd, ctx, out) {
  const L = ctx.landlord, p = ctx.me;
  const rel = (x) => (x - L + 3) % 3;
  const me = rel(p);
  const { s } = NN.buildState({ version, sdim }, ctx, DDZ);
  const n = out.cands.length;
  const parts = [Buffer.from([me, n]), Buffer.from(s)];
  for (let i = 0; i < n; i++) {
    const act = Buffer.from(Archive.actFeat(out.cands[i] ? out.cands[i].cards : null, NN));
    const q = Buffer.alloc(4);
    q.writeFloatLE(2 * (out.wins[i] / out.n) - 1, 0);
    parts.push(act, q);
  }
  fs.writeSync(fd, Buffer.concat(parts));
}

let teacherRecs = 0;
let gamesProcessed = 0;
const teacherOut = path.join(outDir, 'games_teacher_' + tag + '.bin');
if (ms > 0) {
  const fd = fs.openSync(teacherOut, 'w');
  try {
    for (const game of gamesMap.values()) {
      if (!game.result || !game.plays || !game.plays.length) continue;
      try {
        for (let k = 0; k < game.plays.length; k++) {
          const pl = game.plays[k];
          const st = Archive.replayTo(game, k, DDZ);
          const chosen = pl.cards && pl.cards.length
            ? Object.assign({ cards: Archive.idsToCards(pl.cards, DDZ) }, DDZ.classify(Archive.idsToCards(pl.cards, DDZ)))
            : null;
          const out = {};
          const opt = model
            ? { ms, cands, out, extra: (chosen || st.last) ? [chosen] : undefined, nn: model, nnLib: NN }
            : { ms, cands, out, extra: (chosen || st.last) ? [chosen] : undefined };
          DDZ.aiPlayMC(st.ctx, Math.random, opt);
          if (out.cands && out.n >= 12) {
            writeTeacherRecord(fd, st.ctx, out);
            teacherRecs++;
          }
        }
        gamesProcessed++;
      } catch (e) {
        console.error('[warn] replay failed for game', game.id, e.message);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

console.log(JSON.stringify({
  files: files.length,
  gamesIn: gamesMap.size,
  badIn: annsList.length,
  version,
  sdim,
  badOut,
  badWritten: badRes.count,
  badSkipped: badRes.skipped,
  teacherOut: ms > 0 ? teacherOut : null,
  gamesProcessed,
  teacherRecs,
}));
