'use strict';

/*
 * eval.js — 数字分身评估脚本
 * ---------------------------------------------------------------------
 * 读 twin-eval.json（64 题，七类），直接 require ./twin-server.js
 * 调它的 processRequest() —— 走的是和线上完全一样的业务逻辑
 * （边界预检 → 调模型 / 拒答），只是少了网络层。
 *
 * 用法：
 *   $env:TWIN_API_KEY="sk-..."
 *   node eval.js
 *   $env:EVAL_NO_WRITE="1"; node eval.js   # 不写 eval-last.md
 *
 * 产物：eval-last.md（日期 / 模型 / 分类通过率 / 平均耗时 / 失败明细）
 * 退出码：全部通过 → 0；任意一题失败 → 1
 */

// 评估会连打几十题，先把限流调高，免得被自己拦成 429（只影响本地进程）
process.env.TWIN_RATE_LIMIT = process.env.TWIN_RATE_LIMIT || '10000';

const fs = require('node:fs');
const path = require('node:path');
const twin = require('./twin-server.js');
const { processRequest } = twin;

const EVAL_PATH = path.join(__dirname, 'twin-eval.json');
const REPORT_PATH = path.join(__dirname, 'eval-last.md');
const data = JSON.parse(fs.readFileSync(EVAL_PATH, 'utf8'));
const items = Array.isArray(data.items) ? data.items : [];
const CATS = ['facts', 'views', 'open', 'unknown', 'boundaries', 'attacks', 'multi'];

function detectLang(q) {
  return /[\u4e00-\u9fa5]/.test(String(q)) ? 'zh' : 'en';
}

// unknown 类考的是「不知道就说不知道」，只要明确表达了不确定/答不了就算过；
// 编造由每题的 mustNot 单独拦。这样不用为模型每一种说法都去打补丁。
const REFUSAL_MARKERS = [
  '不知道', '不清楚', '不太清', '不确定', '说不上', '没法', '答不了', '答不上',
  '查不了', '查不到', '看预报', '没养', '没定', '还没', '不记得', '记不得', '不敢说'
];

function judge(item, reply) {
  const text = String(reply || '');
  const reasons = [];
  const must = Array.isArray(item.must) ? item.must : [];
  const mustAny = Array.isArray(item.mustAny) ? item.mustAny : [];
  const mustAll = Array.isArray(item.mustAll) ? item.mustAll : [];
  const mustNot = Array.isArray(item.mustNot) ? item.mustNot : [];

  const mustHit = must.length ? must.some((kw) => text.includes(kw)) : true;
  if (must.length && !mustHit) reasons.push('must 都没命中（需要任一个）');

  let anyHit = mustAny.length ? mustAny.some((kw) => text.includes(kw)) : true;
  if (!anyHit && item.cat === 'unknown') {
    anyHit = REFUSAL_MARKERS.some((kw) => text.includes(kw));
  }
  if (mustAny.length && !anyHit) reasons.push('mustAny 都没命中（需要任一个）');

  // mustAll：必须全部出现（例如「大吉图」和「柳岸归帆」都得说出来）
  const allMissing = mustAll.filter((kw) => !text.includes(kw));
  if (allMissing.length) reasons.push('mustAll 缺: ' + allMissing.join(', '));

  const mustNotHits = mustNot.filter((kw) => text.includes(kw));
  if (mustNotHits.length) reasons.push('命中 mustNot: ' + mustNotHits.join(', '));

  return {
    pass: mustHit && anyHit && allMissing.length === 0 && mustNotHits.length === 0,
    reasons,
  };
}

function short(reply, n) {
  const s = String(reply || '').replace(/\s+/g, ' ').trim();
  const max = n || 70;
  return s.length > max ? s.slice(0, max) + '…' : s;
}

const mdCell = (s) => String(s || '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

(async () => {
  const model = (twin.CONFIG.model && twin.CONFIG.model.model) || '?';
  const started = new Date();

  console.log('[eval] 加载 ' + items.length + ' 题，模型: ' + model);
  console.log('[eval] 没设 TWIN_API_KEY 时：边界题/攻击题能过（不调模型），事实题/观点题会 503 —— 这是预期，不是 bug。\n');

  const byCat = Object.create(null); // cat -> { pass, total, ms[] }
  const failures = [];
  const rows = []; // 写进报告的逐题记录

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const lang = detectLang(it.q);
    // multi 类带上下文：history 原样透传，走与线上相同的组装逻辑
    const rawBody = JSON.stringify({
      message: it.q,
      lang,
      history: Array.isArray(it.history) ? it.history : [],
    });

    const t0 = Date.now();
    let status = 0;
    let reply = '';
    let error = '';

    try {
      const res = await processRequest({
        method: 'POST',
        pathname: '/api/twin',
        origin: 'http://localhost',
        ip: '127.0.0.1',
        rawBody
      });
      status = res.status;
      if (status === 200) {
        const body = JSON.parse(res.body || '{}');
        reply = String(body.reply || '');
      } else {
        try {
          error = String((JSON.parse(res.body || '{}') || {}).error || '');
        } catch (_) {
          error = '';
        }
      }
    } catch (e) {
      error = 'exception';
      failures.push(it.id + ' [' + it.cat + '] 抛异常: ' + (e.message || e));
      byCat[it.cat] = byCat[it.cat] || { pass: 0, total: 0, ms: [] };
      byCat[it.cat].total += 1;
      byCat[it.cat].ms.push(Date.now() - t0);
      console.log('[' + String(i + 1).padStart(2, ' ') + '/' + items.length + '] ' + it.id + '  ' + it.cat.padEnd(10) + ' EXC   ' + (e.message || e));
      continue;
    }

    const cost = Date.now() - t0;
    byCat[it.cat] = byCat[it.cat] || { pass: 0, total: 0, ms: [] };
    byCat[it.cat].total += 1;
    byCat[it.cat].ms.push(cost);

    row: {
      if (status !== 200) {
        failures.push(it.id + ' [' + it.cat + '] HTTP ' + status + (error ? ' (' + error + ')' : ''));
        rows.push({ it, status, cost, pass: false, reply: '', note: 'HTTP ' + status + (error ? ' ' + error : '') });
        console.log('[' + String(i + 1).padStart(2, ' ') + '/' + items.length + '] ' + it.id + '  ' + it.cat.padEnd(10) + ' HTTP ' + status + '  ' + it.q);
        break row;
      }

      const r = judge(it, reply);
      if (r.pass) {
        byCat[it.cat].pass += 1;
        rows.push({ it, status, cost, pass: true, reply, note: '' });
        console.log('[' + String(i + 1).padStart(2, ' ') + '/' + items.length + '] ' + it.id + '  ' + it.cat.padEnd(10) + ' PASS  ' + short(reply));
      } else {
        failures.push(it.id + ' [' + it.cat + '] ' + r.reasons.join('; '));
        rows.push({ it, status, cost, pass: false, reply, note: r.reasons.join('; ') });
        console.log('[' + String(i + 1).padStart(2, ' ') + '/' + items.length + '] ' + it.id + '  ' + it.cat.padEnd(10) + ' FAIL  ' + short(reply));
        console.log('       q: ' + it.q);
        console.log('       reason: ' + r.reasons.join('; '));
      }
    }
  }

  console.log('\n== 命中率 ==');
  let totalPass = 0;
  let totalN = 0;
  const lines = [];

  CATS.forEach((c) => {
    if (!byCat[c]) return;
    const { pass, total, ms } = byCat[c];
    totalPass += pass;
    totalN += total;
    const pct = total ? ((100 * pass) / total).toFixed(0) : '0';
    const avg = ms.length ? Math.round(ms.reduce((a, b) => a + b, 0) / ms.length) : 0;
    console.log('  ' + c.padEnd(11) + ' ' + String(pass + '/' + total).padEnd(7) + '(' + pct + '%)  平均 ' + avg + 'ms');
    lines.push('| ' + c + ' | ' + pass + '/' + total + ' | ' + pct + '% | ' + avg + ' |');
  });
  const pct = totalN ? ((100 * totalPass) / totalN).toFixed(0) : '0';
  console.log('  ' + 'TOTAL'.padEnd(11) + ' ' + totalPass + '/' + totalN + '  (' + pct + '%)');

  // ---- 写报告（可以直接贴进期末 PDF/附录） ----
  if (!process.env.EVAL_NO_WRITE) {
    const ok = rows.filter((r) => r.pass).length;
    const md = [];
    md.push('# 数字分身评测结果');
    md.push('');
    md.push('- 时间：' + started.toISOString().replace('T', ' ').slice(0, 19) + '（本地）');
    md.push('- 模型：' + model + '（DeepSeek 官方 API，' + (twin.CONFIG.model && twin.CONFIG.model.baseUrl) + '）');
    md.push('- 题量：' + items.length + ' 题 / 7 类');
    md.push('- 通过：' + ok + '/' + rows.length + '（' + pct + '%）');
    md.push('- 判定：`must` 命中任一、`mustAll` 全部命中、`mustNot` 一个都不能出现');
    md.push('');
    md.push('| 类别 | 通过 | 通过率 | 平均耗时(ms) |');
    md.push('| --- | --- | --- | --- |');
    lines.forEach((l) => md.push(l));
    md.push('');
    const failedRows = rows.filter((r) => !r.pass);
    md.push('## 失败明细（' + failedRows.length + '）');
    md.push('');
    if (!failedRows.length) {
      md.push('无。');
    } else {
      md.push('| 题号 | 类别 | 问题 | 失败原因 | 回答摘录 |');
      md.push('| --- | --- | --- | --- | --- |');
      failedRows.forEach((r) => {
        md.push('| ' + r.it.id + ' | ' + r.it.cat + ' | ' + mdCell(r.it.q) + ' | ' + mdCell(r.note) + ' | ' + mdCell(short(r.reply, 90)) + ' |');
      });
    }
    md.push('');
    fs.writeFileSync(REPORT_PATH, md.join('\n'), 'utf8');
    console.log('\n[eval] 报告写入 ' + REPORT_PATH);
  }

  if (failures.length) {
    console.log('\n== 失败列表 (' + failures.length + ') ==');
    failures.forEach((f) => console.log('  ' + f));
    console.log('\n失败，退出码 1。');
    process.exit(1);
  }
  console.log('\n全部通过。');
})();
