/* 万代微商城全站监控 · 前端（虚拟滚动 + 搜索 + SSE 实时推送）
   数据层与虚拟滚动算法保持不变；新增：addedAt 上新判定、上新 toast「查看」、快捷键 / 聚焦搜索。 */
(() => {
  'use strict';

  const ROW_H = 30;
  const OVERSCAN = 12;
  const NEW_WINDOW_MS = 48 * 3600 * 1000;

  const $ = (id) => document.getElementById(id);
  const el = {
    sub: $('subline'), live: $('live'), liveText: $('live-text'),
    total: $('st-total'), stock: $('st-stock'), out: $('st-out'),
    promo: $('st-promo'), units: $('st-units'), rate: $('st-rate'),
    q: $('q'), fStatus: $('f-status'), fMin: $('f-min'), fMax: $('f-max'),
    fTime: $('f-time'), fRange: $('f-range'), fFrom: $('f-from'), fTo: $('f-to'),
    fInstk: $('f-instk'), fPromo: $('f-promo'), fChg: $('f-chg'), fNew: $('f-new'), fPb: $('f-pb'),
    pauseBtn: $('btn-pause'), reset: $('btn-reset'), hits: $('hits'),
    viewport: $('viewport'), rows: $('rows'), empty: $('empty'),
    alerts: $('alerts'), footLeft: $('foot-left'), head: document.querySelectorAll('.tablehead .col'),
  };

  /** @type {Map<number, object>} */
  const byId = new Map();
  let filtered = [];        // indexes into `list`
  let list = [];            // 扁平数组，稳定排序用
  let sortKey = 'stock', sortAsc = false;
  let lastAt = '';
  let renderQueued = false;
  let paused = false;      // 手动暂停：暂停期间只更新数据，不动 DOM（方便截图 / 阅读）
  let bufCount = 0;        // 暂停期间缓冲的变动条数
  let dirty = false;       // 数据变了、屏幕还没跟上
  let busyUntil = 0;       // 用户正在滚动/悬停，这段时间不重排
  let rebuildTimer = 0, idleTimer = 0;
  let qTimer = 0;

  /* ---------------- 数据接入 ---------------- */
  function normalize(o) {
    const orig = Number(o.orig) || 0;
    const promo = Number(o.promo) || orig;
    const addedAt = Number(o.addedAt) || 0;
    return {
      id: Number(o.id),
      name: o.name || '',
      orig, promo,
      bo: (o.bo == null ? null : Number(o.bo)),   // 促销记录价（比批量价更低才采用）
      bid: Number(o.bid) || 0,                   // 促销记录 promotionId
      stock: (o.stock === null || o.stock === undefined) ? null : Number(o.stock),
      limit: o.limit == null ? null : Number(o.limit),
      tag: o.tag || '',
      saleStart: o.saleStart || '',
      chgP: Number(o.chgP) || 0,
      chgS: Number(o.chgS) || 0,
      addedAt,
      isNew: !!o.isNew || (addedAt > 0 && Date.now() - addedAt < NEW_WINDOW_MS),
      quote: (o.quote == null ? null : Number(o.quote)),   // 结算试算应付（confirmOrder 实测）
      eff: promo,          // 有效现价（当前口径 = 接口促销价）
      _q: (String(o.id) + ' ' + (o.name || '')).toLowerCase(),
    };
  }

  function setStats(s) {
    if (!s) return;
    el.total.textContent = s.total ?? '–';
    el.stock.textContent = s.inStock ?? '–';
    el.out.textContent = s.outStock ?? '–';
    el.promo.textContent = s.promo ?? '–';
    el.units.textContent = s.units ?? '–';
    el.rate.textContent = s.cycleSec ? s.cycleSec + 's' : '–';
  }

  function applySnapshot(payload) {
    byId.clear();
    list = [];
    for (const o of payload.items || []) {
      const r = normalize(o);
      byId.set(r.id, r);
      list.push(r);
    }
    lastAt = payload.at || '';
    setStats(payload.stat);
    el.sub.textContent = '快照 ' + (payload.atText || payload.at || '') +
      (payload.elapsed ? ' · 采集 ' + payload.elapsed + 's' : '') +
      (payload.mode ? ' · ' + payload.mode : '');
    rebuild({ keepScroll: true });
  }

  function applyPatch(payload) {
    let touched = 0;
    for (const o of payload.upsert || []) {
      const r = normalize(o);
      const old = byId.get(r.id);
      if (old) {
        r.chgP = r.promo - old.promo;
        r.chgS = (r.stock != null && old.stock != null) ? r.stock - old.stock : 0;
        r.isNew = false;   // 已存在行不反复闪 NEW；isNew 只对快照与首次插入生效
        Object.assign(old, r);
        old.eff = old.promo;
      } else {
        r.isNew = true;
        byId.set(r.id, r);
        list.push(r);
      }
      touched++;
    }
    if (payload.remove) {
      for (const id of payload.remove) {
        const r = byId.get(Number(id));
        if (r) { byId.delete(Number(id)); const i = list.indexOf(r); if (i >= 0) list.splice(i, 1); }
      }
    }
    lastAt = payload.at || lastAt;
    setStats(payload.stat);
    if (payload.atText) el.sub.textContent = '快照 ' + payload.atText + (payload.mode ? ' · ' + payload.mode : '');
    for (const alertItem of payload.alert || []) handleAlert(alertItem);
    if (touched || (payload.remove && payload.remove.length)) {
      dirty = true;
      bufCount += touched;
      updatePauseLabel();
      scheduleRebuild(500);
    }
    return touched;
  }

  /* ---------------- 开售时间窗口 ---------------- */
  const DAY = 86400000;
  function timeWindow() {
    const v = el.fTime.value;
    if (!v) return null;
    if (v === 'none') return { kind: 'none' };
    if (v === 'future' || v === 'past') return { kind: v, now: Date.now() };
    const t0 = new Date(); t0.setHours(0, 0, 0, 0);
    const win = (a, b) => ({ from: a.getTime(), to: b.getTime() + DAY - 1 });
    if (v === 'today') return win(t0, t0);
    if (v === 'tomorrow') { const a = new Date(t0.getTime() + DAY); return win(a, a); }
    if (v === 'week') return win(t0, new Date(t0.getTime() + 6 * DAY));
    if (v === 'month') return win(new Date(t0.getFullYear(), t0.getMonth(), 1), new Date(t0.getFullYear(), t0.getMonth() + 1, 0));
    if (v === 'custom') {
      const f = el.fFrom.value ? new Date(el.fFrom.value + 'T00:00:00').getTime() : -Infinity;
      const t = el.fTo.value ? new Date(el.fTo.value + 'T23:59:59').getTime() : Infinity;
      return { from: f, to: t };
    }
    return null;
  }
  function matchTime(r, w) {
    if (!w) return true;
    const t = r.saleStart ? Date.parse(String(r.saleStart).replace(' ', 'T')) : NaN;
    if (w.kind === 'none') return isNaN(t);
    if (w.kind === 'future') return !isNaN(t) && t > w.now;
    if (w.kind === 'past') return !isNaN(t) && t <= w.now;
    if (isNaN(t)) return false;
    return t >= w.from && t <= w.to;
  }

  /* ---------------- 过滤 / 排序 ---------------- */
  let curWin = null;   // rebuild() 里算一次，matches() 复用
  function matches(r) {
    if (!matchTime(r, curWin)) return false;
    if (el.fStatus.value && r.tag !== el.fStatus.value) return false;
    const mn = Number(el.fMin.value), mx = Number(el.fMax.value);
    if (el.fMin.value !== '' && !isNaN(mn) && r.eff < mn) return false;
    if (el.fMax.value !== '' && !isNaN(mx) && r.eff > mx) return false;
    if (el.fPb.checked && !/(^|[\s（(])pb([\s\u3010【]|$)/i.test(r.name.trim()) && !/^pb/i.test(r.name.trim())) return false;
    if (el.fInstk.checked && !(r.stock > 0)) return false;
    if (el.fPromo.checked && !(r.eff < r.orig)) return false;
    if (el.fChg.checked && !(r.chgP || r.chgS)) return false;
    if (el.fNew.checked && !r.isNew) return false;

    const q = el.q.value.trim().toLowerCase();
    if (q) {
      const parts = q.split(/\s+/).filter(Boolean);
      for (const p of parts) if (r._q.indexOf(p) < 0) return false;
    }
    return true;
  }

  function val(r, key) {
    switch (key) {
      case 'id': return r.id;
      case 'name': return r.name;
      case 'orig': return r.orig;
      case 'promo': return r.eff;
      case 'stock': return r.stock == null ? -1 : r.stock;
      case 'limit': return r.limit == null ? -1 : r.limit;
      case 'tag': return r.tag;
      case 'saleStart': return r.saleStart || '';
      case 'chg': return (r.chgP ? 1e9 : 0) + Math.abs(r.chgS) + Math.abs(r.chgP);
      default: return 0;
    }
  }

  function rebuild(opts) {
    curWin = timeWindow();
    filtered = [];
    for (let i = 0; i < list.length; i++) if (matches(list[i])) filtered.push(i);
    const dir = sortAsc ? 1 : -1;
    filtered.sort((a, b) => {
      const ra = list[a], rb = list[b];
      const va = val(ra, sortKey), vb = val(rb, sortKey);
      if (va < vb) return -1 * dir;
      if (va > vb) return 1 * dir;
      return ra.id - rb.id;
    });
    el.hits.textContent = filtered.length.toLocaleString() + ' / ' + list.length.toLocaleString();
    el.empty.hidden = filtered.length > 0;
    if (!(opts && opts.keepScroll)) el.viewport.scrollTop = 0;
    scheduleRender();
  }

  /* -------- 数据变了但先不动屏幕：等用户停下再看 -------- */
  function tryRebuild() {
    if (paused || Date.now() < busyUntil) { scheduleRebuild(400); return; }
    if (!dirty) return;
    dirty = false; bufCount = 0; updatePauseLabel();
    rebuild({ keepScroll: true });
  }
  function scheduleRebuild(ms) {
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(tryRebuild, ms || 500);
  }
  function updatePauseLabel() {
    el.pauseBtn.textContent = paused ? '▶ 继续' + (bufCount ? ' · 缓冲 ' + bufCount : '') : '⏸ 暂停';
    el.pauseBtn.classList.toggle('paused', paused);
    if (document.body) document.body.classList.toggle('paused', paused);
  }

  /* ---------------- 虚拟滚动渲染 ---------------- */
  function badge(tag) {
    const map = { '可购买': 'b-ok', '无库存': 'b-out', '即将开售': 'b-soon', '未销售': 'b-none', '结束销售': 'b-end', '已结束': 'b-end' };
    return map[tag] || 'b-none';
  }
  const fmtY = (n) => '¥' + (Number.isInteger(n) ? n : n.toFixed(2));
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function rowHTML(r) {
    let priceCell = r.promo < r.orig
      ? '<span class="was">' + fmtY(r.orig) + '</span>' + fmtY(r.promo)
      : fmtY(r.promo);
    if (r.quote != null) priceCell += '<i class="q" title="结算试算：confirmOrder 实测应付（含运费/优惠），不代表活动价">≈' + fmtY(r.quote) + '</i>';
    const stockCls = r.stock == null ? '' : (r.stock <= 0 ? ' zero' : (r.stock <= 5 ? ' low' : ''));
    const stockTxt = r.stock == null ? '—' : r.stock;
    let chg = '';
    if (r.isNew) chg += '<span class="tnew">NEW</span>';
    if (r.chgP) chg += '<span class="chg ' + (r.chgP > 0 ? 'up' : 'down') + '">' + (r.chgP > 0 ? '+' : '') + r.chgP + '</span>';
    if (r.chgS) chg += '<span class="chg stock">' + (r.chgS > 0 ? '+' : '') + r.chgS + '</span>';
    return '<div class="c-id">' + r.id + '</div>' +
      '<div class="c-name" title="' + esc(r.name) + '">' + esc(r.name) + '</div>' +
      '<div class="c-price">' + fmtY(r.orig) + '</div>' +
      '<div class="c-price now' + (r.eff < r.orig ? ' deal' : '') + '">' + priceCell + '</div>' +
      '<div class="c-stock' + stockCls + '">' + stockTxt + '</div>' +
      '<div class="c-lim">' + (r.limit == null ? '—' : r.limit) + '</div>' +
      '<div class="c-tag"><span class="badge ' + badge(r.tag) + '">' + (r.tag || '—') + '</span></div>' +
      '<div class="c-time">' + esc(r.saleStart.replace(' 00:00:00', '') || '—') + '</div>' +
      '<div class="c-chg">' + chg + '</div>';
  }

  const pool = [];   // 行节点池：滚动时复用，避免整块 innerHTML 重排造成的闪烁
  function ensurePool(n) {
    while (pool.length < n) {
      const d = document.createElement('div');
      d.className = 'row';
      d.style.display = 'none';
      el.rows.appendChild(d);
      pool.push(d);
    }
  }
  function render() {
    renderQueued = false;
    const vp = el.viewport;
    const vh = vp.clientHeight || 600;
    const st = vp.scrollTop;
    const first = Math.max(0, Math.floor(st / ROW_H) - OVERSCAN);
    const count = Math.ceil(vh / ROW_H) + OVERSCAN * 2;
    const end = Math.min(filtered.length, first + count);
    ensurePool(count);
    for (let k = 0; k < count; k++) {
      const node = pool[k];
      const i = first + k < end ? filtered[first + k] : -1;
      if (i < 0) { if (node.style.display !== 'none') node.style.display = 'none'; continue; }
      if (node.style.display === 'none') node.style.display = '';
      const r = list[i];
      const html = rowHTML(r);
      if (node._html === html) continue;
      const sameId = node.dataset.id === String(r.id);
      node.innerHTML = html;
      node.dataset.id = String(r.id);
      node._html = html;
      if (sameId) {   // 同一行的数值变了：闪一下，代替整屏刷新
        node.classList.remove('flash');
        void node.offsetWidth;
        node.classList.add('flash');
      }
    }
    el.rows.style.paddingTop = (first * ROW_H) + 'px';
    el.rows.style.paddingBottom = Math.max(0, (filtered.length - end) * ROW_H) + 'px';
  }
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(render);
  }
  el.viewport.addEventListener('scroll', () => {
    busyUntil = Date.now() + 1600;          // 滚动期间不重排，滑完再看新数据
    clearTimeout(idleTimer);
    idleTimer = setTimeout(tryRebuild, 1700);
    scheduleRender();
  }, { passive: true });
  window.addEventListener('resize', scheduleRender);

  /* ---------------- 交互 ---------------- */
  el.q.addEventListener('input', () => {
    clearTimeout(qTimer);
    qTimer = setTimeout(rebuild, 120);
  });
  for (const c of el.head) {
    c.addEventListener('click', () => {
      const k = c.dataset.sort;
      if (sortKey === k) sortAsc = !sortAsc;
      else { sortKey = k; sortAsc = (k === 'id' || k === 'name' || k === 'saleStart'); }
      for (const x of el.head) x.classList.remove('sorted', 'asc');
      c.classList.add('sorted');
      if (sortAsc) c.classList.add('asc');
      rebuild();
    });
  }
  el.head.forEach((c) => { if (c.dataset.sort === sortKey) { c.classList.add('sorted'); if (sortAsc) c.classList.add('asc'); } });
  updatePauseLabel();
  el.fStatus.addEventListener('change', rebuild);
  el.fTime.addEventListener('change', () => {
    const custom = el.fTime.value === 'custom';
    el.fRange.hidden = !custom;
    if (custom) { el.fFrom.focus(); }
    rebuild();
  });
  [el.fFrom, el.fTo].forEach((x) => x.addEventListener('change', rebuild));
  [el.fMin, el.fMax].forEach((x) => x.addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(rebuild, 200); }));
  [el.fInstk, el.fPromo, el.fChg, el.fNew, el.fPb].forEach((x) => x.addEventListener('change', rebuild));

  /* 单击一行：结算试算（confirmOrder，不生成订单）。10 秒内最多 4 次，避免刷接口 */
  let quoteTimes = [];
  el.rows.addEventListener('click', (e) => {
    const row = e.target.closest('.row');
    if (!row || !row.dataset.id) return;
    const now = Date.now();
    quoteTimes = quoteTimes.filter((t) => now - t < 10000);
    if (quoteTimes.length >= 4) { pushAlert('试算太频繁，歇一下', 'down'); return; }
    quoteTimes.push(now);
    const id = row.dataset.id;
    pushAlert('#' + id + ' 试算中…');
    fetch('/api/quote?id=' + encodeURIComponent(id)).then((r) => r.json()).then((d) => {
      if (!d.ok) { pushAlert('#' + id + ' ' + (d.message || '试算失败'), 'down'); return; }
      pushAlert('#' + id + ' 结算 ¥' + d.pay + '（商品 ¥' + d.goodsPrice +
        (d.coupon ? ' − 优惠 ' + d.coupon : '') + (d.freight ? ' + 运费 ' + d.freight : '') +
        ' · 库存 ' + d.stock + '）', 'up');
    }).catch(() => pushAlert('#' + id + ' 试算失败', 'down'));
  });
  el.pauseBtn.addEventListener('click', () => {
    paused = !paused;
    if (!paused) { dirty = dirty || bufCount > 0; }
    updatePauseLabel();
    if (!paused) tryRebuild();
  });
  el.reset.addEventListener('click', () => {
    dirty = false; bufCount = 0; updatePauseLabel();
    el.q.value = ''; el.fStatus.value = ''; el.fMin.value = ''; el.fMax.value = '';
    el.fTime.value = ''; el.fRange.hidden = true; el.fFrom.value = ''; el.fTo.value = '';
    el.fInstk.checked = el.fPromo.checked = el.fChg.checked = el.fNew.checked = el.fPb.checked = false;
    sortKey = 'stock'; sortAsc = false;
    for (const x of el.head) { x.classList.remove('sorted', 'asc'); }
    rebuild();
  });
  document.addEventListener('keydown', (e) => {
    const ae = document.activeElement || document.body;
    const tag = ae.tagName || '';
    const editing = /^(INPUT|SELECT|TEXTAREA)$/.test(tag) || !!ae.isContentEditable;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault(); el.q.focus(); el.q.select(); return;
    }
    if (e.key === '/' && !editing && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault(); el.q.focus(); el.q.select(); return;
    }
    if (e.key === 'Escape' && ae === el.q) { el.q.value = ''; rebuild(); }
    if (e.code === 'Space' && !editing && !/^(BUTTON|A)$/.test(tag)) {
      e.preventDefault(); el.pauseBtn.click();
    }
  });

  /* ---------------- 告警 toast ---------------- */
  function pushAlert(msg, kind, opts) {
    const o = opts || {};
    const d = document.createElement('span');
    d.className = 'alert' + (kind ? ' ' + kind : '');
    if (o.event) d.dataset.event = o.event;
    if (o.id != null && o.id !== '') d.dataset.id = String(o.id);
    if (o.action) {
      d.classList.add('clickable');
      const txt = document.createElement('span');
      txt.className = 'alert-text';
      txt.textContent = msg;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'alert-action';
      btn.textContent = o.action.label;
      btn.addEventListener('click', (ev) => { ev.stopPropagation(); o.action.run(); });
      d.addEventListener('click', () => o.action.run());
      d.append(txt, btn);
    } else {
      d.textContent = msg;
    }
    if (!el.alerts) return d;
    el.alerts.prepend(d);
    while (el.alerts.children.length > 6) el.alerts.lastChild.remove();
    return d;
  }

  /* 上新 toast「查看」：勾上只看上新、清空搜索、重建、滚回顶部 */
  function viewNewItems() {
    clearTimeout(qTimer);
    el.q.value = '';
    el.fNew.checked = true;
    rebuild();
    el.viewport.scrollTop = 0;
    scheduleRender();
  }

  /* 所有 SSE alert 统一入口：先渲染 toast（带「查看」等动作），再派发 mall-alert 给桌面助手 */
  function handleAlert(a) {
    if (!a) return;
    if (a.event === 'new-items') {
      const ids = Array.isArray(a.ids) ? a.ids : [];
      const msg = a.text || (ids.length ? '上新 ' + ids.length + ' 件 #' + ids.join(' #') : '发现上新商品');
      pushAlert(msg, a.kind || 'up', { event: 'new-items', action: { label: '查看', run: viewNewItems } });
    } else {
      pushAlert(a.text || '', a.kind, { event: a.event || '', id: a.id });
    }
    window.dispatchEvent(new CustomEvent('mall-alert', { detail: a }));
  }

  /* ---------------- SSE ---------------- */
  let es = null, retry = 0;
  function connect() {
    if (es) { try { es.close(); } catch (e) {} }
    es = new EventSource('/events');
    es.onopen = () => {
      retry = 0;
      el.live.className = 'live on';
      el.liveText.textContent = '实时连接';
    };
    es.onerror = () => {
      el.live.className = 'live err';
      el.liveText.textContent = '已断开，重连中…';
      try { es.close(); } catch (e) {}
      es = null;
      retry = Math.min(retry + 1, 6);
      setTimeout(connect, 800 * retry);
    };
    es.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === 'snapshot') {
        applySnapshot(msg);
        el.liveText.textContent = '实时连接';
        el.live.className = 'live on';
      } else if (msg.type === 'patch') {
        const n = applyPatch(msg);
        if (n && (el.fChg.checked || el.fNew.checked || msg.mode === '试算')) rebuild();
      } else if (msg.type === 'cycle') {
        el.rate.textContent = msg.sec ? msg.sec + 's' : el.rate.textContent;
        if (msg.atText) el.sub.textContent = '快照 ' + msg.atText + (msg.mode ? ' · ' + msg.mode : '');
      } else if (msg.type === 'status') {
        el.live.className = 'live ' + (msg.level === 'ok' ? 'on' : (msg.level === 'err' ? 'err' : ''));
        el.liveText.textContent = msg.text || '';
      }
    };
  }

  if (el.footLeft) el.footLeft.textContent = '价格库存只读；勾选到价自动下单才创建待支付订单，不自动付款';
  connect();
})();
