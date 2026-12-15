#!/usr/bin/env node
/**
 * 万代微商城 · 全站实时监控（采集 + 窗口一体）
 *
 *   node tools/mall_watch.js                    # 默认 4 请求/秒，端口 8977
 *   node tools/mall_watch.js --pace=4 --discover-min=20
 *   node tools/mall_watch.js --once             # 自检：跑一轮就退出
 *
 * 三层采集（已实测服务端能力）：
 *   ① 批量价格层  getBatchSkuDetailList({spuIdList:[…500]})  一次 500 个 spu，8 次请求 = 全站 3637 个
 *                 价格 / 促销价 / 售卖状态 / 开售时间，约 20 秒一轮，实时性最高
 *   ② 库存层      逐个 getSkuDetail 取真实库存数，按优先级刷：可购买 → 未采过 → 状态刚变 → 其他
 *   ③ 发现层      364 页列表扫描（每页 10 条），用于发现上新/下架，默认 20 分钟一次
 * 所有变化经 SSE 即时推到窗口；遇 432「访问量过多」自动降速 + 指数退避。
 */
'use strict';
process.env.HARNESS_QUIET = '1';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const api = require('./harness/api_client');

const ROOT = path.join(__dirname, '..');
const CAP = path.join(ROOT, 'capture');
const PANEL_DIR = path.join(ROOT, 'panel');
const WATCH_FILE = process.env.MALL_WATCH_FILE ? path.resolve(process.env.MALL_WATCH_FILE) : path.join(CAP, 'watch_targets.json');
const WATCH_PERIOD_MS = Math.max(15000, Number(process.env.WATCH_PERIOD_MS) || 30000); // 每个目标约每 30 秒更新一次
const WATCH_QUOTE_PERIOD_MS = Math.max(60000, Number(process.env.WATCH_QUOTE_PERIOD_MS) || 60000);
const GRAB_SCAN_MS = Math.max(2000, Number(process.env.WATCH_GRAB_SCAN_MS) || 3000);   // 自动抢购目标：约每 3 秒查一次库存（售罄后持续盯回流）
const GRAB_QUOTE_MS = Math.max(4000, Number(process.env.WATCH_GRAB_QUOTE_MS) || 8000);  // 自动抢购目标有货时：试算 + 建单的间隔
const GRAB_PREWARM_MS = 60000; // 预约时间前 60 秒进入抢购档
const MAX_WATCH_TARGETS = 10;

/* ---------------- 参数 ---------------- */
const argv = process.argv.slice(2);
function flag(name, def) {
  const hit = argv.find((a) => a === '--' + name || a.startsWith('--' + name + '='));
  if (!hit) return def;
  const eq = hit.indexOf('=');
  return eq < 0 ? true : hit.slice(eq + 1);
}
const PACE = Number(flag('pace', 4));
const MIN_PACE = Number(flag('min-pace', 1.5));
const PORT = Number(flag('port', 8977));
const ONCE = !!flag('once', false);
const QUIET = !!flag('quiet', false);
const SERVE_ONLY = !!flag('serve-only', false);
const DISCOVER_MIN = Number(flag('discover-min', 20));
const STOCK_BURST = Number(flag('stock-burst', 0));
const BATCH = Number(flag('batch', 500));

const LOGFILE = process.env.MALL_WATCH_LOG_FILE ? path.resolve(process.env.MALL_WATCH_LOG_FILE) : path.join(CAP, 'mall_watch.log');
function log(msg) {
  const line = '[' + new Date().toLocaleTimeString('sv-SE') + '] ' + msg;
  if (!QUIET) console.log(line);
  try { fs.appendFileSync(LOGFILE, line + '\n'); } catch (e) {}
}

/* ---------------- 自适应限速器 ---------------- */
class Limiter {
  constructor(rate, minRate) {
    this.rate = rate; this.max = rate; this.min = minRate;
    this.gap = 1000 / rate; this.next = 0; this.cool = 0;
  }
  setRate(r) { this.rate = Math.max(this.min, Math.min(this.max, r)); this.gap = 1000 / this.rate; }
  async take() {
    for (;;) {
      const now = Date.now();
      const start = Math.max(now, this.next, this.cool);
      if (start <= now) { this.next = now + this.gap; return; }
      await new Promise((r) => setTimeout(r, Math.min(start - now, 500)));
    }
  }
  pause(ms) { this.cool = Math.max(this.cool, Date.now() + ms); }
  slow() { this.setRate(this.rate / 2); log('降速 → ' + this.rate.toFixed(1) + ' req/s'); }
  grow() { if (this.rate < this.max) { this.setRate(Math.min(this.max, this.rate + 0.5)); log('升速 → ' + this.rate.toFixed(1) + ' req/s'); } }
}
const limiter = new Limiter(PACE, MIN_PACE);
const isThrottle = (e) => /访问量|全力接待/.test(String((e && e.message) || e));

/* ---------------- 状态 ---------------- */
const state = {
  items: new Map(),
  listAt: 0, listSec: 0, batchSec: 0,
  stockAt: 0, stockSec: 0, stockDone: 0, stockTotal: 0,
  pages: 0, discoverAt: 0,
  status: '启动中', level: 'idle',
  reqOk: 0, reqErr: 0, okStreak: 0, backoff: 0, blocked: 0, priceBusy: false,
  promoBo: 0, promoAt: 0,
  account: { loggedIn: null, memberId: null, checkedAt: 0, message: '未检查' },
  watchTargets: new Map(),
  stockInFlight: new Set(),
  orderInFlight: new Set(),
  orderCheckInFlight: new Set(),
};

function localAppRequest(req) {
  return String(req.headers.origin || '') === 'http://127.0.0.1:' + PORT &&
    String(req.headers.host || '') === '127.0.0.1:' + PORT;
}
function watchList() { return [...state.watchTargets.values()]; }
function saveWatchTargets() {
  try {
    fs.mkdirSync(path.dirname(WATCH_FILE), { recursive: true });
    const json = JSON.stringify(watchList(), null, 2), tmp = WATCH_FILE + '.tmp';
    fs.writeFileSync(tmp, json);
    try { fs.renameSync(tmp, WATCH_FILE); }
    catch (_) { fs.writeFileSync(WATCH_FILE, json); try { fs.unlinkSync(tmp); } catch (e) {} }
    return true;
  } catch (e) { log('关注列表保存失败: ' + e.message); return false; }
}
function loadWatchTargets() {
  try {
    const raw = JSON.parse(fs.readFileSync(WATCH_FILE, 'utf8'));
    if (!Array.isArray(raw)) return;
    for (const x of raw.slice(0, MAX_WATCH_TARGETS)) {
      if (!x || typeof x !== 'object') continue;
      const id = Number(x.id);
      const maxPrice = x.maxPrice == null ? null : Number(x.maxPrice);
      if (!Number.isSafeInteger(id) || id < 1 || (maxPrice != null && (!Number.isFinite(maxPrice) || maxPrice < 0))) continue;
      const quantity = Number(x.quantity) || 1;
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) continue;
      const notBefore = Number(x.notBefore) || 0;
      const ordered = (x.ordered && typeof x.ordered === 'object' && Number(x.ordered.orderId) > 0) ? x.ordered : null;
      state.watchTargets.set(id, {
        id, name: String(x.name || '').slice(0, 160), maxPrice, quantity,
        autoOrder: !!x.autoOrder && !ordered, notBefore: notBefore > 0 ? notBefore : 0,
        priceAlerted: !!x.priceAlerted, quoteAt: Number(x.quoteAt) || 0,
        lastQuote: (x.lastQuote && typeof x.lastQuote === 'object') ? x.lastQuote : undefined,
        ordered, orderAttempts: Number(x.orderAttempts) || 0,
        orderError: x.orderError ? String(x.orderError).slice(0, 200) : null,
        orderTriedAt: Number(x.orderTriedAt) || 0,
      });
    }
  } catch (_) {}
}
function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let body = '', bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) { reject(new Error('请求内容过大')); req.destroy(); return; }
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch (_) { reject(new Error('JSON 格式错误')); }
    });
    req.on('error', reject);
  });
}

const clients = new Set();
function broadcast(obj) {
  if (!clients.size) return;
  const data = 'data: ' + JSON.stringify(obj) + '\n\n';
  for (const res of clients) { try { res.write(data); } catch (e) { clients.delete(res); } }
}
function pushStatus(text, level) {
  state.status = text; if (level) state.level = level;
  broadcast({ type: 'status', text, level: level || 'ok' });
}

/* 促销记录价（marketing/promotionrecord）：只在比批量价更低时采用 */
/* 现价口径 = 接口促销价（促销记录 promotionrecord 实测与结算不一致，只作参考，不进现价、不进促销计数） */
const eff = (it) => it.promo;
const isPB = (name) => /(^|[\s（(])pb([\s\u3010【]|$)/i.test(String(name || '').trim()) || /^pb/i.test(String(name || '').trim());

const publicItem = (it) => ({
  id: it.id, name: it.name, orig: it.orig, promo: it.promo,
  bo: it.promoBo == null ? null : it.promoBo, bid: it.promoId || 0, quote: it.quote == null ? null : it.quote,
  stock: it.stock, limit: it.limit, tag: it.tag, saleStart: it.saleStart,
  addedAt: it.addedAt || 0,
});

function stat() {
  let inStock = 0, outStock = 0, promo = 0, units = 0, known = 0;
  for (const it of state.items.values()) {
    if (eff(it) < it.orig) promo++;
    if (it.stock !== null) { known++; if (it.stock > 0) { inStock++; units += it.stock; } else outStock++; }
  }
  return {
    total: state.items.size, known, inStock, outStock, promo, units,
    cycleSec: state.batchSec || state.listSec || null, pace: Number(limiter.rate.toFixed(1)),
    reqOk: state.reqOk, reqErr: state.reqErr, blocked: state.blocked,
    watchCount: state.watchTargets.size, watchPeriodSec: Math.round(WATCH_PERIOD_MS / 1000),
  };
}

/* ---------------- 带重试的请求 ---------------- */
let apis = null;
async function callWithRetry(fn, label, maxAttempts) {
  for (let attempt = 0; attempt < (maxAttempts || 5); attempt++) {
    await limiter.take();
    try {
      const r = await fn();
      state.reqOk++;
      if (++state.okStreak % 400 === 0) limiter.grow();
      return r;
    } catch (e) {
      state.reqErr++;
      state.okStreak = 0;
      if (isThrottle(e)) {
        state.blocked++;
        state.backoff = Math.min(state.backoff + 1, 5);
        const wait = 45000 * state.backoff;
        limiter.slow();
        limiter.pause(wait);
        pushStatus('被限流 · 降至 ' + limiter.rate.toFixed(1) + ' req/s · 暂停 ' + Math.round(wait / 1000) + 's', 'err');
        log('⚠ ' + label + ' 被限流，暂停 ' + Math.round(wait / 1000) + 's');
      } else {
        log('✗ ' + label + ': ' + String((e && e.message) || e).slice(0, 90));
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
  }
  return null;
}

/* ---------------- ①.5 促销记录层（逐 spu，无批量接口） ---------------- */
/* marketing/v1/app/promotionrecord/getCommodityBoBySpuId → [{skuId,price,promotionPrice,promotionId}] */
async function refreshPromoBo(it, label) {
  const r = await callWithRetry(() => apis.commodity.getCommodityBoBySpuId({ spuId: it.id }), label || ('促销 ' + it.id), 2);
  it.promoAt = Date.now();
  if (!Array.isArray(r) || !r.length) return false;
  let best = null, pid = 0;
  for (const x of r) {
    const p = Number(x.promotionPrice);
    const base = Number(x.price);
    if (!(p > 0)) continue;
    if (!(base > 0) || p <= base) { if (best == null || p < best) { best = p; pid = Number(x.promotionId) || 0; } }
  }
  const next = (best != null && best < it.promo) ? best : null;
  const changed = next !== (it.promoBo == null ? null : it.promoBo) || (next != null && pid !== it.promoId);
  it.promoBo = next;
  it.promoId = next != null ? pid : 0;
  if (changed && next != null) state.promoBo++;
  return changed;
}
const wantPromoBo = (it) => isPB(it.name) && (!it.promoAt || Date.now() - it.promoAt > 30 * 60000);

/* ---------------- 结算试算（confirmOrder，不生成订单） ---------------- */
let ADDR = null, ADDR_AT = 0;
async function getAddr() {
  if (ADDR && Date.now() - ADDR_AT < 10 * 60000) return ADDR;
  ADDR = await callWithRetry(() => apis.address.getDefaultAddress({}), '默认地址', 2);
  ADDR_AT = Date.now();
  return ADDR;
}
/* 抢购档：预约时间前 60 秒起（或未设时间、保存即开始），持续高频盯库存，直到成功建单一次或取消关注。
   库存回流、补货、有人取消订单释放库存都会在这一档被捕获。 */
function grabActive(t) {
  if (!t || !t.autoOrder || t.ordered) return false;
  return !t.notBefore || Date.now() >= t.notBefore - 60000;
}

function normAddress(a) {
  return {
    provinceId: a.provinceId, provinceName: a.provinceName,
    cityId: a.cityId, cityName: a.cityName,
    districtId: a.districtId, districtName: a.districtName,
    receiver: a.receiver, receiverPhone: a.receiverPhone,
    receiverAddress: a.receiverAddress || a.address,
  };
}

/* 按 capture/create_order.json 实录结构构造 createOrder 请求（各字段均转字符串，空字段省略） */
function buildCreateOrderPayload(preview, address) {
  const payload = {
    provinceId: address.provinceId, provinceName: address.provinceName,
    cityId: address.cityId, cityName: address.cityName,
    districtId: address.districtId, districtName: address.districtName,
    receiver: address.receiver, receiverPhone: address.receiverPhone,
    receiverAddress: address.receiverAddress,
    skuList: preview.skuList || [],
    goodsPrice: preview.goodsPrice, orderType: preview.orderType,
    orderAmount: preview.orderAmount, freight: preview.freight,
    goodsOriginalPrice: preview.goodsOriginalPrice, goodsPayAmount: preview.goodsPayAmount,
    usePoint: preview.usePoint, orderPoint: preview.orderPoint,
    depositAmount: preview.depositAmount, balanceAmount: preview.balanceAmount,
    lotteryUserRecordId: preview.lotteryUserRecordId,
    selectionUserRecordId: preview.selectionUserRecordId,
    freightBeforeDiscount: preview.freightBeforeDiscount,
    couponDiscountAmount: preview.couponDiscountAmount,
    freightCouponId: preview.freightCouponId,
    reserveRecordId: preview.reserveRecordId,
    multiCouponMemberId: preview.multiCouponMemberId,
    addFullGiftOrderDetailForms: [],
    latitude: 'undefined', longitude: 'undefined',
  };
  for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k];
  return payload;
}

/* 对外（/api/quote）返回前去掉地址与 confirmOrder 原始预览，避免泄露收货信息 */
function publicQuote(r) {
  const o = Object.assign({}, r);
  delete o.preview; delete o.addr; delete o.skuObj;
  return o;
}

function saleStartMs(it) {
  const t = Date.parse(String((it && it.saleStart) || '').replace(' ', 'T'));
  return Number.isFinite(t) ? t : 0;
}

async function quoteSpu(id, quantity, cachedSkus) {
  const spuId = Number(id), qty = Math.max(1, Math.min(99, Number(quantity) || 1));
  const it = state.items.get(spuId);
  if (it && it.tag !== '可购买' && saleStartMs(it) > Date.now()) {
    return { ok: false, message: '尚未开售（' + it.saleStart + ' 开售）', notOnSale: true };
  }
  const skus = Array.isArray(cachedSkus) ? cachedSkus : await callWithRetry(() => apis.commodity.getSkuDetail({ id: spuId }), '试算SKU ' + spuId, 2);
  if (!Array.isArray(skus) || !skus.length) return { ok: false, message: '取不到 SKU' };
  const stock = skus.reduce((a, s) => a + (Number(s.stock) || 0), 0);
  if (stock < qty) return { ok: false, message: '总库存不足以满足数量 ' + qty + '（当前库存 ' + stock + '）', stock, noStock: true };
  const sku = skus.find((s) => Number(s.stock) >= qty && (!(Number(s.limitPerUser) > 0) || qty <= Number(s.limitPerUser)));
  if (!sku) return { ok: false, message: '没有单个 SKU 可满足该数量或限购', stock };
  const rawAddr = await getAddr();
  if (!rawAddr) return { ok: false, message: '取不到默认地址' };
  const addr = normAddress(rawAddr);
  let q = null, lastErr = '';
  for (let attempt = 1; attempt <= 2 && !q; attempt++) {
    await limiter.take();
    try {
      q = await apis.order.confirmOrder(Object.assign({}, addr, {
        skuList: [{ skuId: Number(sku.id), num: qty, spuId }],
        addFullGiftOrderDetailForms: [], latitude: 'undefined', longitude: 'undefined',
      }));
      state.reqOk++; state.okStreak++;
    } catch (e) {
      state.reqErr++; state.okStreak = 0;
      lastErr = String((e && e.message) || e);
      if (isThrottle(e)) {
        state.blocked++;
        state.backoff = Math.min(state.backoff + 1, 5);
        const wait = 45000 * state.backoff;
        limiter.slow(); limiter.pause(wait);
        pushStatus('被限流 · 降至 ' + limiter.rate.toFixed(1) + ' req/s · 暂停 ' + Math.round(wait / 1000) + 's', 'err');
        log('⚠ 试算 ' + spuId + ' 被限流，暂停 ' + Math.round(wait / 1000) + 's');
        break;
      }
      log('✗ 试算 ' + spuId + ': ' + lastErr.slice(0, 90));
      await new Promise((r) => setTimeout(r, 200 * attempt));
    }
  }
  if (!q) return { ok: false, message: lastErr || '试算失败（接口没返回）', stock };
  const o = q.order || q;
  const pay = Number(o.orderAmount != null ? o.orderAmount : o.goodsPayAmount);
  const out = {
    ok: Number.isFinite(pay), id: spuId, skuId: Number(sku.id), quantity: qty, stock,
    goodsPrice: Number(o.goodsPrice), coupon: Number(o.couponDiscountAmount || 0),
    freight: Number(o.freight || 0), goodsPay: Number(o.goodsPayAmount), pay, amount: pay,
    at: Date.now(), addr, skuObj: sku, preview: q,
  };
  if (it) it.quote = out.pay;
  return out;
}

/* ---------------- 自动建单（预约到价：confirmOrder 预览 → createOrder 待支付订单） ---------------- */
const AUTO_ORDER_FILE = path.join(CAP, 'auto_orders.json');
function appendAutoOrderRecord(rec) {
  try {
    let arr = [];
    try { arr = JSON.parse(fs.readFileSync(AUTO_ORDER_FILE, 'utf8')); } catch (_) {}
    if (!Array.isArray(arr)) arr = [];
    arr.push(rec);
    fs.writeFileSync(AUTO_ORDER_FILE, JSON.stringify(arr.slice(-100), null, 2));
  } catch (e) { log('自动下单记录写入失败 ' + e.message); }
}

async function autoOrderFromQuote(it, target, q) {
  if (!q || !q.ok || !q.preview || !q.addr || !q.skuObj) return null;
  if (state.orderInFlight.has(it.id) || target.ordered || !target.autoOrder) return null;
  if (target.maxPrice == null || q.pay > target.maxPrice) return null;
  if (target.notBefore && Date.now() < target.notBefore) return null;
  state.orderInFlight.add(it.id);
  try {
    const payload = buildCreateOrderPayload(q.preview, q.addr);
    let created = null, lastErr = '', throttled = false;
    for (let attempt = 1; attempt <= 3 && !created; attempt++) {
      await limiter.take();
      try {
        created = await apis.order.createOrder(payload);
        state.reqOk++; state.okStreak++;
      } catch (e) {
        state.reqErr++; state.okStreak = 0;
        lastErr = String((e && e.message) || e);
        if (isThrottle(e)) {
          state.blocked++;
          state.backoff = Math.min(state.backoff + 1, 5);
          const wait = 45000 * state.backoff;
          limiter.slow(); limiter.pause(wait);
          throttled = true;
          log('⚠ 自动下单 ' + it.id + ' 被限流，暂停 ' + Math.round(wait / 1000) + 's');
          break;
        }
        log('✗ 自动下单 ' + it.id + ' 第' + attempt + '次: ' + lastErr.slice(0, 120));
        await new Promise((r) => setTimeout(r, 250 * attempt));
      }
    }
    if (created && created.id) {
      const rec = {
        at: Date.now(), atText: new Date().toLocaleString('sv-SE'),
        spuId: it.id, name: it.name, quantity: target.quantity, skuId: q.skuId,
        pay: q.pay, goodsPrice: q.goodsPrice, coupon: q.coupon, freight: q.freight,
        orderId: created.id, prepayId: created.prepayId || null,
        signType: created.signType || null,
      };
      target.ordered = { orderId: created.id, pay: q.pay, coupon: q.coupon, freight: q.freight, goodsPrice: q.goodsPrice, at: rec.at };
      target.orderError = null;
      target.orderAttempts = 0;
      target.autoOrder = false;
      saveWatchTargets();
      appendAutoOrderRecord(rec);
      log('★ 自动下单成功 #' + it.id + ' → 订单 ' + created.id + ' 应付 ¥' + q.pay + '（券 -¥' + q.coupon + ' 运费 ¥' + q.freight + '）请立即到微信小程序付款');
      return {
        kind: 'up', event: 'order-created', id: it.id, orderId: created.id, price: q.pay,
        coupon: q.coupon, freight: q.freight, quantity: target.quantity,
        text: '已自动建单 #' + it.id + ' 订单号 ' + created.id + ' 应付 ¥' + q.pay + '（券 -¥' + q.coupon + '）→ 请立刻到微信小程序「我的订单」付款',
      };
    }
    if (throttled) {
      log('⚠ 自动下单 ' + it.id + ' 被限流，稍后继续盯盘重试');
      return null;
    }
    // 持续抢购：一次失败不关闭自动下单，继续盯库存回流/补货；提示做节流（第 1 次与每 5 次）
    target.orderAttempts = (target.orderAttempts || 0) + 1;
    target.orderError = lastErr || '下单失败（无返回）';
    target.orderTriedAt = Date.now();
    const attempts = target.orderAttempts;
    saveWatchTargets();
    log('✗ 自动下单 #' + it.id + ' 失败（第' + attempts + '次，继续盯盘重试）: ' + target.orderError);
    if (attempts === 1 || attempts % 5 === 0) {
      return { kind: 'down', event: 'order-failed', id: it.id, attempts, text: '自动下单失败（第' + attempts + '次）：' + target.orderError + '，将继续盯盘重试' };
    }
    return null;
  } finally {
    state.orderInFlight.delete(it.id);
  }
}

/* ---------------- ① 批量价格层 ---------------- */
function applyRaw(it, raw) {
  const orig = Number(raw.price) || 0;
  const promo = Number(raw.promotionPrice != null && raw.promotionPrice !== '' ? raw.promotionPrice : raw.price) || orig;
  const tag = raw.saleTag || '';
  const dP = it.promo !== promo || it.orig !== orig;
  const dT = it.tag !== tag;
  it.name = raw.nameCn || it.name;
  it.orig = orig; it.promo = promo; it.tag = tag;
  it.saleStart = raw.saleStartTime || it.saleStart;
  if (dT) it.tagChanged = true;
  return { dP, dT };
}

async function sweepBatch() {
  const t0 = Date.now();
  const ids = [...state.items.keys()];
  if (!ids.length) return 0;
  state.priceBusy = true;
  const PAR = Number(process.env.PRICE_PAR || 3); // 批量请求并发数（实测 8 并发会被限流，3 安全）
  let changed = 0, upserts = [], alerts = [], next = 0, doneSpu = 0;
  try {
    const worker = async () => {
      for (;;) {
        const i = next;
        if (i >= ids.length) return;
        next = i + BATCH;
        const chunk = ids.slice(i, i + BATCH);
        const r = await callWithRetry(() => apis.commodity.getBatchSkuDetailList({ spuIdList: chunk }), '批量 ' + (i / BATCH + 1));
        doneSpu = Math.min(ids.length, doneSpu + chunk.length);
        pushStatus('批量价格 ' + doneSpu + '/' + ids.length, 'ok');
        if (!r) continue;
        const arr = Array.isArray(r) ? r : [];
        for (const raw of arr) {
          const it = state.items.get(Number(raw.id));
          if (!it) continue;
          const { dP, dT } = applyRaw(it, raw);
          if (dP) {
            changed++;
            alerts.push({ text: it.id + ' 价格 ¥' + it.promo, kind: it.promo < it.orig ? 'up' : 'down' });
          } else if (dT) changed++;
          upserts.push(publicItem(it));
        }
        if (upserts.length >= 100) {
          broadcast({ type: 'patch', at: Date.now(), atText: new Date().toLocaleTimeString('sv-SE'), mode: '价格', upsert: upserts, stat: stat(), alert: alerts });
          upserts = []; alerts = [];
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PAR, Math.ceil(ids.length / BATCH)) }, worker));
    if (upserts.length || alerts.length) {
      broadcast({ type: 'patch', at: Date.now(), atText: new Date().toLocaleTimeString('sv-SE'), mode: '价格', upsert: upserts, stat: stat(), alert: alerts });
    }
    state.batchSec = Math.round((Date.now() - t0) / 1000);
    if (changed) log('批量: ' + changed + ' 个变动 / ' + state.batchSec + 's');
    return changed;
  } finally { state.priceBusy = false; }
}

/* ---------------- ③ 发现层：列表扫描 ---------------- */
async function sweepDiscover() {
  const t0 = Date.now();
  pushStatus('发现层 · 扫描全站列表…', 'ok');
  const seen = new Set();
  let pages = state.pages || 1, fresh = 0, upserts = [];
  const freshIds = [];

  for (let p = 1; p <= pages; p++) {
    const r = await callWithRetry(() => apis.list.getCommodityList({ pageNum: p, pageSize: 10 }), '列表 p' + p, 4);
    if (!r) continue;
    if (p === 1) {
      const total = Number(r.total || 0);
      const size = (r.list || []).length || 10;
      pages = Math.max(1, Math.ceil(total / size));
      state.pages = pages;
    }
    for (const raw of (r.list || [])) {
      const id = Number(raw.id);
      seen.add(id);
      let it = state.items.get(id);
      if (!it) {
        fresh++;
        freshIds.push(id);
        it = {
          id, name: raw.nameCn || '', orig: Number(raw.price) || 0, promo: Number(raw.price) || 0,
          tag: raw.saleTag || '', saleStart: raw.saleStartTime || '', saleEnd: raw.saleEndTime || '',
          presaleType: raw.presaleType || 0, skuCount: raw.skuCount || 1,
          stock: null, limit: null, stockAt: 0, tagChanged: true, addedAt: Date.now(),
        };
        state.items.set(id, it);
      } else {
        applyRaw(it, raw);
      }
      upserts.push(publicItem(it));
    }
    if (upserts.length >= 150) {
      broadcast({ type: 'patch', at: Date.now(), atText: new Date().toLocaleTimeString('sv-SE'), mode: '发现', upsert: upserts, stat: stat(), alert: [] });
      upserts = [];
    }
    if (p % 5 === 0) pushStatus('发现层 ' + p + '/' + pages, 'ok');
  }
  const gone = [...state.items.keys()].filter((id) => !seen.has(id));
  for (const id of gone) state.items.delete(id);
  if (upserts.length || gone.length) {
    broadcast({ type: 'patch', at: Date.now(), atText: new Date().toLocaleTimeString('sv-SE'), mode: '发现', upsert: upserts, remove: gone, stat: stat(), alert: fresh ? [{ text: '上新 ' + fresh + ' 件' + (freshIds.length ? ' #' + freshIds.join(' #') : ''), kind: 'up', event: 'new-items', ids: freshIds }] : [] });
  }
  state.discoverAt = Date.now();
  state.listAt = state.discoverAt;
  state.listSec = Math.round((state.discoverAt - t0) / 1000);
  log('发现层: ' + state.items.size + ' 商品 / ' + pages + ' 页 / ' + state.listSec + 's / 上新 ' + fresh + ' / 下架 ' + gone.length);
  return fresh;
}

/* ---------------- ② 库存层 ---------------- */
function priority(it) {
  if (state.watchTargets.has(it.id)) return -1; // 关注商品优先进入全量扫描
  if (it.stock === null) return 0;          // 从未采过
  if (it.tagChanged) return 1;              // 状态刚变化
  if (it.tag === '可购买') return 2;         // 在售
  if (it.stock > 0) return 3;               // 有残留库存
  return 4;
}

async function fetchSku(it, label) {
  if (state.stockInFlight.has(it.id)) return null;
  state.stockInFlight.add(it.id);
  try { return await callWithRetry(() => apis.commodity.getSkuDetail({ id: it.id }), label || ('库存 ' + it.id), 3); }
  finally { state.stockInFlight.delete(it.id); }
}

async function scanWatchedItem(target) {
  // 已建单：不再试算/下单，改为每 20 秒查询一次订单状态；被平台关闭（超时未付）则自动重新开启抢购
  const t0 = state.watchTargets.get(target.id);
  if (t0 && t0.ordered) {
    if (Date.now() - (t0.orderCheckedAt || 0) >= 20000 && !state.orderCheckInFlight.has(target.id)) {
      state.orderCheckInFlight.add(target.id);
      t0.orderCheckedAt = Date.now();
      try {
        const raw = await apis.order.getOrderDetail({ id: Number(t0.ordered.orderId) });
        const od = (raw && raw.order) || raw || {};
        const closed = Number(od.orderStatus) === 0 || !!od.orderCloseTime;
        if (closed) {
          const orderId = t0.ordered.orderId;
          t0.ordered = null; t0.orderError = null; t0.orderAttempts = 0; t0.priceAlerted = false;
          t0.quoteAt = 0; t0.quoteError = null;
          t0.autoOrder = t0.maxPrice != null && t0.maxPrice > 0;
          saveWatchTargets();
          log('↻ 订单 ' + orderId + ' 已关闭，重新开启抢购 #' + target.id + (t0.autoOrder ? '（每 ' + Math.round(GRAB_SCAN_MS / 1000) + ' 秒扫描）' : '（仅提醒）'));
          const it2 = state.items.get(target.id);
          const al = { text: '订单 ' + orderId + ' 已关闭（超时未付）→ 已自动重新开启抢购 #' + target.id + (t0.autoOrder ? '，有库存会再次建单' : ''), kind: 'down', event: 'order-closed', id: target.id, orderId };
          broadcast({ type: 'patch', at: Date.now(), atText: new Date().toLocaleTimeString('sv-SE'), mode: '订单', upsert: it2 ? [publicItem(it2)] : [], stat: stat(), alert: [al] });
        } else if (od.waitPayAmount != null) {
          t0.ordered.statusName = String(od.orderStatusName || '');
          t0.ordered.waitPayAmount = Number(od.waitPayAmount) || 0;
          t0.ordered.orderDeadline = od.orderCancelTime || od.orderAutoCancelTime || null;
        }
      } catch (e) {
        log('检查订单 ' + t0.ordered.orderId + ' 状态失败: ' + String(e && e.message || e).slice(0, 120));
      } finally { state.orderCheckInFlight.delete(target.id); }
    }
    return;
  }
  const it = state.items.get(target.id);
  if (!it || state.stockInFlight.has(target.id)) return;
  // 抢购档不等待价格批次，避免错过回流瞬间
  while (state.priceBusy && !grabActive(state.watchTargets.get(target.id))) await new Promise((r) => setTimeout(r, 120));
  const sk = await fetchSku(it, '关注库存 ' + it.id);
  if (!Array.isArray(sk) || !sk.length) return;
  const liveTarget = state.watchTargets.get(target.id);
  if (liveTarget) liveTarget.lastScanAt = Date.now(); // 仅内存，不落盘；GET /api/watch-targets 可见
  const sum = sk.reduce((a, x) => a + (Number(x.stock) || 0), 0);
  const prev = it.stock;
  it.stock = sum;
  it.limit = Number(sk[0].limitPerUser) || null;
  it.stockAt = Date.now();
  it.tagChanged = false;
  if (wantPromoBo(it)) await refreshPromoBo(it);
  const alerts = [];
  if (prev === 0 && sum > 0) {
    alerts.push({ text: '补货 ' + it.id + ' 现 ' + sum + ' 件', kind: 'up', event: 'restock', id: it.id, stock: sum });
  } else if (sum === 0 && prev > 0) {
    alerts.push({ text: '售罄 ' + it.id, kind: 'down', event: 'soldout', id: it.id });
  }
  if (liveTarget && sum >= liveTarget.quantity) {
    const quoteGap = grabActive(liveTarget) ? GRAB_QUOTE_MS : WATCH_QUOTE_PERIOD_MS;
    if (Date.now() - (liveTarget.quoteAt || 0) >= quoteGap) {
      liveTarget.quoteAt = Date.now(); // 失败也冷却，避免对同一商品频繁试算
      const q = await quoteSpu(it.id, liveTarget.quantity, sk);
      if (q.ok) {
        liveTarget.quoteError = null;
        const previous = liveTarget.lastQuote;
        const quoteChanged = !previous || previous.pay !== q.pay || previous.coupon !== q.coupon || previous.freight !== q.freight;
        liveTarget.lastQuote = { pay: q.pay, coupon: q.coupon, freight: q.freight, goodsPrice: q.goodsPrice, at: q.at };
        const capReached = liveTarget.maxPrice != null && q.pay <= liveTarget.maxPrice && !liveTarget.priceAlerted;
        const canAuto = !!liveTarget.autoOrder && !liveTarget.ordered && liveTarget.maxPrice != null &&
          q.pay <= liveTarget.maxPrice && (!liveTarget.notBefore || Date.now() >= liveTarget.notBefore);
        if (capReached) {
          liveTarget.priceAlerted = true;
          alerts.push({
            text: '券后应付达标 #' + it.id + ' ¥' + q.pay + '（券 -¥' + q.coupon + '，运费 ¥' + q.freight + '）' + (canAuto ? '→ 自动下单中…' : '请手动下单'),
            kind: 'up', event: 'price-cap', id: it.id, price: q.pay,
            coupon: q.coupon, freight: q.freight, quantity: liveTarget.quantity,
          });
        } else if (liveTarget.maxPrice != null && q.pay > liveTarget.maxPrice && liveTarget.priceAlerted) {
          liveTarget.priceAlerted = false;
        }
        if (!capReached && (prev === null || prev === 0 || quoteChanged)) {
          alerts.push({
            text: '结算试算 #' + it.id + ' 应付 ¥' + q.pay + '（券 -¥' + q.coupon + '，运费 ¥' + q.freight + '）',
            kind: 'up', event: 'quote', id: it.id, price: q.pay,
            coupon: q.coupon, freight: q.freight, quantity: liveTarget.quantity,
          });
        }
        if (canAuto) {
          const oa = await autoOrderFromQuote(it, liveTarget, q);
          if (oa) alerts.push(oa);
        }
        saveWatchTargets();
      } else if (q.notOnSale || q.message) {
        liveTarget.quoteError = String(q.message || '').slice(0, 160);
        saveWatchTargets();
      }
    }
  }
  broadcast({ type: 'patch', at: Date.now(), atText: new Date().toLocaleTimeString('sv-SE'), mode: '关注库存', upsert: [publicItem(it)], stat: stat(), alert: alerts });
}

async function watchLoop() {
  const nextAt = new Map();   // 每个目标下次扫描时间
  const grabLogged = new Set(); // 已打印“进入抢购档”的目标
  for (;;) {
    const targets = watchList().filter((x) => state.items.has(x.id));
    if (!targets.length) { nextAt.clear(); grabLogged.clear(); await new Promise((r) => setTimeout(r, 2000)); continue; }
    const now = Date.now();
    const grabCount = targets.filter(grabActive).length;
    // 抢购档：每目标约 GRAB_SCAN_MS 一次；多个抢购目标时总频率封顶 ≈1 次/秒（避免压垮限速器）
    const grabInterval = Math.max(GRAB_SCAN_MS, 1000 * Math.max(1, grabCount));
    let pick = null, soonest = Infinity;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      const active = grabActive(t);
      const interval = active ? grabInterval : WATCH_PERIOD_MS;
      let due = nextAt.get(t.id);
      if (due == null) { due = now + Math.floor((i * interval) / targets.length); nextAt.set(t.id, due); }
      if (active && due > now + grabInterval) { due = now; nextAt.set(t.id, due); } // 刚进入抢购档：立即加速
      if (due <= now) {
        if (!pick || due < pick.due) pick = { id: t.id, due, interval, active };
      } else if (due < soonest) soonest = due;
    }
    if (!pick) {
      await new Promise((r) => setTimeout(r, Math.max(40, Math.min(1000, soonest - now))));
      continue;
    }
    nextAt.set(pick.id, Date.now() + pick.interval);
    if (pick.active) {
      if (!grabLogged.has(pick.id)) {
        grabLogged.add(pick.id);
        logGrabStart(pick.id);
      }
    } else grabLogged.delete(pick.id);
    if (!state.watchTargets.has(pick.id)) continue;
    try { await scanWatchedItem(state.watchTargets.get(pick.id)); }
    catch (e) { log('关注扫描 ' + pick.id + ' 失败: ' + String((e && e.message) || e).slice(0, 100)); }
    if (pick.active) await new Promise((r) => setTimeout(r, 120));
    // 重新取 targets（关注列表可能在此间变化）——下一轮重新计算
  }
}
function logGrabStart(id) {
  const t = state.watchTargets.get(id);
  if (!t) return;
  log('🎯 进入抢购档 #' + id + ' ' + (t.name || '').slice(0, 30) + ' · 持续盯库存回流，有货且券后应付 ≤ ¥' + t.maxPrice + ' 即自动建待支付订单（成功一次后停止）');
}

async function sweepStock(burst) {
  const t0 = Date.now();
  const all = [...state.items.values()].sort((a, b) => (priority(a) - priority(b)) || (a.id - b.id));
  const target = burst > 0 ? Math.min(burst, all.length) : all.length;
  state.stockTotal = all.length; state.stockDone = 0;

  let done = 0, upserts = [], alerts = [], restock = 0;

  for (const it of all) {
    if (done >= target) break;
    while (state.priceBusy) await new Promise((r) => setTimeout(r, 120));
    const sk = await fetchSku(it, '库存 ' + it.id);
    done++; state.stockDone = done;
    it.tagChanged = false;
    if (!sk || !Array.isArray(sk) || !sk.length) continue;
    const sum = sk.reduce((a, x) => a + (Number(x.stock) || 0), 0);
    const prev = it.stock;
    it.stock = sum;
    it.limit = Number(sk[0].limitPerUser) || null;
    it.stockAt = Date.now();
    if (wantPromoBo(it)) await refreshPromoBo(it);
    upserts.push(publicItem(it));

    if (prev !== null && prev !== sum) {
      if (prev === 0 && sum > 0) { alerts.push({ text: '补货 ' + it.id + ' 现 ' + sum + ' 件', kind: 'up', event: 'restock', id: it.id, stock: sum }); restock++; }
      else if (sum === 0 && prev > 0) alerts.push({ text: '售罄 ' + it.id, kind: 'down', event: 'soldout', id: it.id });
    }
    if (upserts.length >= 25) {
      broadcast({ type: 'patch', at: Date.now(), atText: new Date().toLocaleTimeString('sv-SE'), mode: '库存', upsert: upserts, stat: stat(), alert: alerts });
      upserts = []; alerts = [];
    }
    if (done % 40 === 0) {
      const el = (Date.now() - t0) / 1000;
      const eta = el > 0 ? Math.round((target - done) / (done / el)) : 0;
      pushStatus('库存 ' + done + '/' + target + ' · 约 ' + eta + 's · ' + limiter.rate.toFixed(1) + ' req/s', 'ok');
    }
  }
  if (upserts.length || alerts.length) {
    broadcast({ type: 'patch', at: Date.now(), atText: new Date().toLocaleTimeString('sv-SE'), mode: '库存', upsert: upserts, stat: stat(), alert: alerts });
  }
  state.stockAt = Date.now();
  state.stockSec = Math.round((state.stockAt - t0) / 1000);
  log('库存层: ' + done + '/' + all.length + ' / ' + state.stockSec + 's / 补货 ' + restock + ' / ' + limiter.rate.toFixed(1) + ' req/s');
  return done;
}

/* ---------------- 落盘 ---------------- */
function dumpSnapshot() {
  try {
    const out = {
      at: state.listAt ? new Date(state.listAt).toISOString() : new Date().toISOString(),
      atText: state.listAt ? new Date(state.listAt).toLocaleString('sv-SE') : '',
      stat: stat(), items: [...state.items.values()].map(publicItem),
    };
    fs.writeFileSync(path.join(CAP, 'live_snapshot.json'), JSON.stringify(out));
  } catch (e) { log('快照写入失败 ' + e.message); }
}

/* ---------------- HTTP ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
function serveFile(res, file) {
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 1500\n\n');
    clients.add(res);
    res.write('data: ' + JSON.stringify({
      type: 'snapshot', at: state.listAt, atText: state.listAt ? new Date(state.listAt).toLocaleString('sv-SE') : '',
      elapsed: state.listSec, mode: '实时', stat: stat(),
      items: [...state.items.values()].map(publicItem),
    }) + '\n\n');
    res.write('data: ' + JSON.stringify({ type: 'status', text: state.status, level: state.level }) + '\n\n');
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) {} }, 15000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
    return;
  }
  if (p === '/api/app-version') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ version: 'desktop-5' }));
    return;
  }
  if (p === '/api/watch-targets' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      targets: watchList().map((t) => Object.assign({}, t, { grab: grabActive(t) })),
      periodSec: Math.round(WATCH_PERIOD_MS / 1000), grabPeriodSec: Math.round(GRAB_SCAN_MS / 1000),
      grabQuoteSec: Math.round(GRAB_QUOTE_MS / 1000), maxTargets: MAX_WATCH_TARGETS,
    }));
    return;
  }
  if (p === '/api/watch-targets' && req.method === 'POST') {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    if (!localAppRequest(req)) return send(403, { ok: false, message: '只接受本机应用发起的请求' });
    (async () => {
      try {
        const body = await readJsonBody(req, 16384);
        if (!Array.isArray(body.targets)) return send(400, { ok: false, message: 'targets 必须为数组' });
        if (body.targets.length > MAX_WATCH_TARGETS) return send(400, { ok: false, message: '最多关注 ' + MAX_WATCH_TARGETS + ' 个商品' });
        const next = new Map();
        for (const x of body.targets) {
          if (!x || typeof x !== 'object' || Array.isArray(x)) return send(400, { ok: false, message: '关注项格式错误' });
          const id = Number(x.id);
          const maxPrice = x.maxPrice == null ? null : Number(x.maxPrice);
          const quantity = x.quantity == null ? 1 : Number(x.quantity);
          if (!Number.isSafeInteger(id) || id < 1 || (maxPrice != null && (!Number.isFinite(maxPrice) || maxPrice < 0 || maxPrice > 1000000))) return send(400, { ok: false, message: '商品ID或最高应付金额无效' });
          if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) return send(400, { ok: false, message: '关注数量必须是1到99之间的整数' });
          const autoOrderReq = !!x.autoOrder;
          const notBefore = x.notBefore == null ? 0 : Number(x.notBefore);
          if (!Number.isFinite(notBefore) || notBefore < 0 || notBefore > Date.now() + 366 * 86400000) return send(400, { ok: false, message: '预约开始时间无效' });
          if (autoOrderReq && (maxPrice == null || maxPrice <= 0)) return send(400, { ok: false, message: '开启自动下单时必须填写最高应付金额' });
          const prev = next.get(id) || state.watchTargets.get(id);
          const sameRule = prev && prev.maxPrice === maxPrice && prev.quantity === quantity;
          const ordered = (prev && prev.ordered && Number(prev.ordered.orderId) > 0) ? prev.ordered : null;
          next.set(id, {
            id, name: String(x.name || '').slice(0, 160), maxPrice, quantity,
            autoOrder: autoOrderReq && !ordered, notBefore,
            priceAlerted: sameRule ? !!prev.priceAlerted : false,
            quoteAt: sameRule ? Number(prev.quoteAt) || 0 : 0,
            lastQuote: sameRule ? prev.lastQuote : undefined,
            quoteError: sameRule ? (prev.quoteError || null) : null,
            ordered,
            orderAttempts: (prev && prev.orderAttempts) ? prev.orderAttempts : 0,
            orderError: ordered ? null : (prev && prev.orderError) || null,
            orderTriedAt: (prev && prev.orderTriedAt) || 0,
          });
        }
        const previous = state.watchTargets;
        state.watchTargets = next;
        if (!saveWatchTargets()) { state.watchTargets = previous; return send(500, { ok: false, message: '关注列表保存失败，原列表已保留' }); }
        const grabbing = [...next.values()].filter(grabActive).length;
        pushStatus('关注商品 ' + next.size + ' 件' + (grabbing ? ' · 自动抢购 ' + grabbing + ' 件（约 ' + Math.round(GRAB_SCAN_MS / 1000) + ' 秒/次）' : ' · 每件约 ' + Math.round(WATCH_PERIOD_MS / 1000) + ' 秒扫描'), 'ok');
        send(200, { ok: true, count: next.size, periodSec: Math.round(WATCH_PERIOD_MS / 1000), grabbing, grabPeriodSec: Math.round(GRAB_SCAN_MS / 1000) });
      } catch (e) { send(400, { ok: false, message: e.message }); }
    })();
    return;
  }
  if (p === '/api/items') {
    const u = new URL(req.url, 'http://x');
    const id = Number(u.searchParams.get('id')) || 0;
    const query = String(u.searchParams.get('q') || '').trim().toLowerCase();
    let found;
    if (id) {
      const it = state.items.get(id);
      found = it ? [it] : [];
    } else {
      const terms = query.split(/\s+/).filter(Boolean);
      found = [...state.items.values()].filter((it) => {
        const hay = (String(it.id) + ' ' + String(it.name || '')).toLowerCase();
        return terms.every((term) => hay.includes(term));
      }).slice(0, 20);
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ items: found.map(publicItem) }));
    return;
  }
  if (p === '/api/login-status') {
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    (async () => {
      if (SERVE_ONLY) return send(200, { loggedIn: false, checkedAt: Date.now(), message: '隔离测试模式' });
      if (!apis) return send(503, { loggedIn: false, message: '采集器尚未就绪' });
      if (Date.now() - state.account.checkedAt < 10000) return send(200, state.account);
      try {
        apis = api.setup({ log: [] });
        const me = await apis.member.getMyInfo({});
        const loggedIn = !!(me && (me.id || me.memberId));
        state.account = { loggedIn, checkedAt: Date.now(), message: loggedIn ? '已登录' : '未登录 / 会话过期' };
      } catch (e) {
        state.account = { loggedIn: false, checkedAt: Date.now(), message: String((e && e.message) || e).slice(0, 120) };
      }
      send(200, state.account);
    })();
    return;
  }
  if (p === '/api/stop' && req.method === 'POST') {
    const origin = String(req.headers.origin || '');
    const host = String(req.headers.host || '');
    if (origin !== 'http://127.0.0.1:' + PORT || host !== '127.0.0.1:' + PORT) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, message: '只接受本机应用发起的请求' }));
      return;
    }
    res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true }));
    setTimeout(() => process.exit(0), 120);
    return;
  }
  if (p === '/api/login-helper' && req.method === 'POST') {
    const origin = String(req.headers.origin || '');
    const host = String(req.headers.host || '');
    if (origin !== 'http://127.0.0.1:' + PORT || host !== '127.0.0.1:' + PORT) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, message: '只接受本机应用发起的请求' }));
      return;
    }
    const bat = path.join(ROOT, '刷新登录态.bat');
    const child = spawn('cmd.exe', ['/d', '/c', 'start', '', bat], {
      cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: false,
    });
    child.on('error', (e) => log('登录助手启动失败: ' + e.message));
    child.unref();
    res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (p === '/api/promo') {
    const id = Number(new URL(req.url, 'http://x').searchParams.get('id'));
    const it = state.items.get(id);
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    if (SERVE_ONLY) return send(503, { ok: false, message: '隔离测试模式已禁用商城请求' });
    if (!it) return send(404, { ok: false, message: '没有这个商品' });
    refreshPromoBo(it, '按需促销 ' + id).then(() => {
      broadcast({ type: 'patch', at: Date.now(), atText: new Date().toLocaleTimeString('sv-SE'), mode: '促销', upsert: [publicItem(it)], stat: stat(), alert: [] });
      send(200, { ok: true, id, name: it.name, orig: it.orig, promo: it.promo, bo: it.promoBo, promotionId: it.promoId || 0 });
    }).catch((e) => send(500, { ok: false, message: String((e && e.message) || e) }));
    return;
  }
  if (p === '/api/quote') {
    const quoteUrl = new URL(req.url, 'http://x');
    const id = Number(quoteUrl.searchParams.get('id'));
    const quantity = Number(quoteUrl.searchParams.get('qty')) || 1;
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    if (!state.items.has(id)) return send(404, { ok: false, message: '没有这个商品' });
    quoteSpu(id, quantity).then((r) => {
      if (r.ok) broadcast({ type: 'patch', at: Date.now(), atText: new Date().toLocaleTimeString('sv-SE'), mode: '试算', upsert: [publicItem(state.items.get(id))], stat: stat(), alert: [] });
      send(200, publicQuote(r));
    }).catch((e) => send(500, { ok: false, message: String((e && e.message) || e) }));
    return;
  }
  if (p === '/api/stat') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ stat: stat(), status: state.status, listSec: state.listSec, stockSec: state.stockSec, clients: clients.size }));
    return;
  }
  if (p === '/') return serveFile(res, path.join(PANEL_DIR, 'index.html'));
  serveFile(res, path.join(PANEL_DIR, p.replace(/^\//, '')));
});

/* ---------------- 主流程 ---------------- */
async function main() {
  log('启动 · 限速 ' + PACE + ' req/s · 端口 ' + PORT + ' · 批量 ' + BATCH);

  loadWatchTargets();
  if (state.watchTargets.size) log('加载关注商品 ' + state.watchTargets.size + ' 件');

  try {
    const f = path.join(CAP, 'live_snapshot.json');
    if (fs.existsSync(f)) {
      const d = JSON.parse(fs.readFileSync(f, 'utf8'));
      for (const o of d.items || []) state.items.set(Number(o.id), Object.assign({ limit: null, stockAt: 0, tagChanged: false }, o));
      state.listAt = Date.parse(d.at) || 0;
      log('续用上次快照 ' + state.items.size + ' 商品');
    }
  } catch (e) { log('快照读取失败（忽略）'); }

  server.listen(PORT, '127.0.0.1', () => log('窗口 http://127.0.0.1:' + PORT + '/'));
  if (SERVE_ONLY) { log('仅启动本地 HTTP/SSE 服务（不连接商城、不启动扫描）'); return; }
  apis = api.setup({ log: [] });

  const me = await callWithRetry(() => apis.member.getMyInfo({}), '登录态', 2);
  if (me) log('登录态 OK memberId=' + (me.id || me.memberId));
  else { log('⚠ 登录态异常'); pushStatus('登录态异常，请运行 刷新登录态.bat', 'err'); }

  // 有快照时立即启动价格/库存/关注三循环（不阻塞在 90–180 秒的发现层上）；发现层改由 priceLoop 首轮后台执行
  if (!state.items.size) await sweepDiscover();
  dumpSnapshot();

  if (ONCE) {
    await sweepBatch();
    await sweepStock(STOCK_BURST || 60);
    dumpSnapshot();
    log('单次结束 · rss=' + Math.round(process.memoryUsage().rss / 1048576) + 'MB');
    try { server.close(); } catch (e) {}
    return process.exit(0);
  }

  await Promise.all([priceLoop(), stockLoop(), watchLoop()]);
}

/* 价格层：全站价格/促销/状态，约 15 秒一轮（不阻碍库存层） */
async function priceLoop() {
  for (;;) {
    const t0 = Date.now();
    await sweepBatch();
    state.batchSec = Math.round((Date.now() - t0) / 1000);
    broadcast({ type: 'cycle', sec: state.batchSec, atText: new Date().toLocaleTimeString('sv-SE'), mode: '实时' });
    pushStatus('就绪 · 价格 ' + state.batchSec + 's/轮 · 库存 ' + state.stockDone + '/' + (state.stockTotal || state.items.size) + ' · ' + limiter.rate.toFixed(1) + ' req/s', 'ok');
    if (!state.discoverAt || Date.now() - state.discoverAt > DISCOVER_MIN * 60000) await sweepDiscover();
    dumpSnapshot();
    state.backoff = 0;
    await new Promise((r) => setTimeout(r, 6000));
  }
}

/* 库存层：连续扫，一轮扫完立刻下一轮 */
async function stockLoop() {
  for (;;) {
    if (!state.items.size) { await new Promise((r) => setTimeout(r, 2000)); continue; }
    pushStatus('库存扫描 · ' + state.items.size + ' 个商品', 'ok');
    await sweepStock(STOCK_BURST);
    dumpSnapshot();
    await new Promise((r) => setTimeout(r, 1500));
  }
}

process.on('unhandledRejection', (e) => log('unhandled: ' + String((e && e.message) || e).slice(0, 150)));
main().catch((e) => { log('FATAL ' + ((e && e.stack) || e)); process.exit(1); });
