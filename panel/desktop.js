/* 万代桌面助手：预约工作台、商品候选键盘导航、预约状态横幅、桌面通知与响铃；
   开启「到价自动下单」的预约由后台在预约时间起持续监测库存，有货且券后应付 ≤ 最高应付时调用 createOrder 生成待支付订单（不会自动付款），
   库存回流/补货也会继续抢，直到成功建单一次；失败不关闭自动下单，会持续重试。 */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const key = 'bandai.desktop.presets.v1';
  const MAX_WATCH = 10;
  const input = $('reserve-product');
  const suggestions = $('product-suggestions');
  const selected = $('selected-product');
  const atInput = $('reserve-at');
  const maxInput = $('reserve-max');
  const qtyInput = $('reserve-qty');
  const autoCheck = $('reserve-auto');
  const reserveStateEl = $('reserve-state');
  const list = $('preset-list');
  const AUTO_ORDER_HELP = '开启后：预约时间起持续监测库存，有货且券后应付 ≤ 最高应付时自动创建待支付订单（不会自动付款）；库存回流/补货也会继续抢，直到成功建单一次。';

  let selectedItem = null;
  let queryTimer = 0;
  let querySeq = 0;
  let presets = loadPresets();
  let watchSyncSeq = 0;
  let suggestItems = [];
  let suggestButtons = [];
  let suggestIndex = -1;
  let justSavedPreset = null;
  let justSavedTimer = 0;
  const pad = (n) => String(n).padStart(2, '0');

  function loadPresets() {
    try {
      const v = JSON.parse(localStorage.getItem(key) || '[]');
      return Array.isArray(v) ? v : [];
    } catch (_) { return []; }
  }
  function savePresets() {
    try { localStorage.setItem(key, JSON.stringify(presets)); } catch (_) {}
    renderPresets();
    syncWatchTargets();
  }
  function activeWatchTargets() {
    return presets.filter((p) => p.watching !== false).slice(0, MAX_WATCH).map((p) => ({
      id: Number(p.id), name: String(p.name || ''), maxPrice: p.maxPrice == null ? null : Number(p.maxPrice),
      quantity: Number(p.quantity) || 1,
      autoOrder: !!p.autoOrder && !(p.ordered && p.ordered.orderId),
      notBefore: p.autoOrder ? (Number(p.at) || 0) : 0,
    }));
  }
  async function syncWatchTargets() {
    const seq = ++watchSyncSeq;
    try {
      const r = await fetch('/api/watch-targets', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({targets: activeWatchTargets()}), cache: 'no-store',
      });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.message || '关注列表同步失败');
      if (seq === watchSyncSeq) {
        const n = d.count || 0;
        const g = Number(d.grabbing) || 0;
        const ws = $('watch-state');
        if (ws) ws.textContent = '关注扫描 ' + n + ' 件 · ' + (g > 0 ? ('自动抢购 ' + g + ' 件（约 ' + (d.grabPeriodSec || 3) + ' 秒/次）') : ('每件约 ' + d.periodSec + ' 秒'));
      }
    } catch (e) {
      if (seq === watchSyncSeq) {
        const ws = $('watch-state');
        if (ws) ws.textContent = '关注扫描未连接';
      }
    }
  }
  function fmtDate(ms) {
    const d = new Date(ms);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  /* ---------------- 预约状态横幅（#reserve-state） ---------------- */
  function isFormDirty() {
    if (autoCheck && autoCheck.checked) return true;
    if (selectedItem) return true;
    if (maxInput && maxInput.value.trim() !== '') return true;
    if (atInput && atInput.value !== '') return true;
    if (qtyInput && qtyInput.value.trim() !== '' && Number(qtyInput.value) !== 1) return true;
    return false;
  }
  function reserveCounts() {
    const total = presets.length;
    const watching = activeWatchTargets().length;
    const auto = presets.filter((p) => !!p.autoOrder && !(p.ordered && p.ordered.orderId)).length;
    const pending = presets.filter((p) => !!(p.ordered && p.ordered.orderId)).length;
    return { total, watching, auto, pending };
  }
  function renderReserveState() {
    if (!reserveStateEl) return;
    let state, text;
    if (isFormDirty()) {
      state = 'warn';
      text = '尚未保存 —— 点「保存预约」才会生效';
    } else {
      const c = reserveCounts();
      if (!c.total) {
        state = 'idle';
        text = '尚未预约 —— ① 搜索并点选商品 ② 填「最高券后应付」（含运费） ③ 勾「到价自动下单」 ④ 点保存预约';
      } else {
        state = 'ready';
        text = '已预约 ' + c.total + ' 件 · 关注扫描 ' + c.watching + ' 件 · 自动下单 ' + c.auto + ' 件' +
          (c.pending ? ' · 待付款 ' + c.pending + ' 件' : '');
      }
    }
    reserveStateEl.dataset.state = state;
    reserveStateEl.textContent = text;
  }

  /* ---------------- 商品选择与候选键盘导航 ---------------- */
  function setSuggestIndex(idx) {
    if (!suggestItems.length || !suggestButtons.length) return;
    const n = suggestItems.length;
    suggestIndex = ((idx % n) + n) % n;
    suggestButtons.forEach((btn, i) => {
      const on = i === suggestIndex;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
      if (on) { try { btn.scrollIntoView({ block: 'nearest' }); } catch (_) {} }
    });
  }
  function closeSuggestions(clear) {
    if (suggestions) suggestions.hidden = true;
    suggestIndex = -1;
    for (const btn of suggestButtons) {
      btn.classList.remove('active');
      btn.setAttribute('aria-selected', 'false');
    }
    if (clear) {
      suggestItems = [];
      suggestButtons = [];
      if (suggestions) suggestions.replaceChildren();
    }
  }
  function setSelected(item) {
    selectedItem = item;
    closeSuggestions(true);
    input.value = item.name + '  #' + item.id;
    if (selected) {
      selected.textContent = '#' + item.id + ' · 现价 ¥' + Number(item.promo || item.orig || 0).toFixed(2) +
        ' · 库存 ' + (item.stock == null ? '待读取' : item.stock);
    }
    renderReserveState();
    if (maxInput) {
      try { maxInput.focus({ preventScroll: true }); } catch (_) { maxInput.focus(); }
      try { maxInput.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_) {}
    }
  }
  async function findItems(q) {
    const r = await fetch('/api/items?' + (Number(q) ? 'id=' : 'q=') + encodeURIComponent(q), {cache: 'no-store'});
    const d = await r.json();
    return Array.isArray(d.items) ? d.items : [];
  }
  function showSuggestions(items) {
    suggestItems = Array.isArray(items) ? items : [];
    suggestButtons = [];
    suggestIndex = -1;
    suggestions.replaceChildren();
    if (!suggestItems.length) {
      const empty = document.createElement('div');
      empty.className = 'suggestion suggestion-empty';
      empty.textContent = '没有匹配商品';
      suggestions.appendChild(empty);
      suggestions.hidden = false;
      return;
    }
    suggestItems.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'suggestion';
      btn.dataset.id = String(item.id);
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', 'false');
      const name = document.createElement('span');
      name.className = 'suggestion-name';
      name.textContent = item.name + '  #' + item.id;
      const meta = document.createElement('span');
      meta.className = 'suggestion-meta';
      const stockTxt = item.stock == null ? '库存待读' : (Number(item.stock) > 0 ? '库存 ' + item.stock : '无库存');
      meta.textContent = '¥' + Number(item.promo || item.orig || 0).toFixed(2) + ' · ' + stockTxt;
      btn.append(name, meta);
      btn.addEventListener('click', () => setSelected(item));
      btn.addEventListener('mouseenter', () => setSuggestIndex(idx));
      suggestButtons.push(btn);
      suggestions.appendChild(btn);
    });
    suggestions.hidden = false;
  }
  input.addEventListener('input', () => {
    selectedItem = null;
    if (selected) selected.textContent = '正在读取商品…';
    clearTimeout(queryTimer);
    const q = input.value.trim();
    const seq = ++querySeq;
    closeSuggestions(true);
    renderReserveState();
    if (q.length < 1) {
      if (selected) selected.textContent = '未选择商品';
      return;
    }
    queryTimer = setTimeout(async () => {
      try {
        const items = await findItems(q);
        if (seq !== querySeq) return;
        showSuggestions(items);
      } catch (_) {
        if (seq === querySeq && selected) selected.textContent = '商品数据暂不可用';
      }
    }, 220);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (suggestions.hidden || !suggestItems.length) return;
      e.preventDefault();
      const dir = e.key === 'ArrowDown' ? 1 : -1;
      const next = suggestIndex < 0 ? (dir > 0 ? 0 : suggestItems.length - 1) : suggestIndex + dir;
      setSuggestIndex(next);
    } else if (e.key === 'Enter') {
      if (suggestions.hidden || !suggestItems.length) return;
      e.preventDefault();
      const idx = suggestIndex >= 0 && suggestIndex < suggestItems.length ? suggestIndex : 0;
      setSelected(suggestItems[idx]);
    } else if (e.key === 'Escape') {
      if (!suggestions.hidden) {
        e.preventDefault();
        e.stopPropagation();
        closeSuggestions(false);
      }
    }
  });
  document.addEventListener('click', (e) => {
    if (!e.target || !e.target.closest || !e.target.closest('.product-picker')) closeSuggestions(false);
  });

  /* 表单文案与状态联动 */
  const autoLabel = autoCheck && autoCheck.closest('label');
  if (autoLabel) autoLabel.title = AUTO_ORDER_HELP;
  if (maxInput) maxInput.title = '最高券后应付（含运费）；券后应付不高于该金额时才会自动创建待支付订单';
  if (atInput) atInput.title = '预约时间起持续监测库存；留空表示立即开始';
  [input, atInput, maxInput, qtyInput, autoCheck].forEach((node) => {
    if (!node) return;
    node.addEventListener('input', renderReserveState);
    node.addEventListener('change', renderReserveState);
  });

  function resetForm() {
    if (atInput) atInput.value = '';
    if (maxInput) maxInput.value = '';
    if (qtyInput) qtyInput.value = '1';
    if (autoCheck) autoCheck.checked = false;
    input.value = '';
    selectedItem = null;
    closeSuggestions(true);
    if (selected) selected.textContent = '未选择商品';
    renderReserveState();
  }

  let saving = false;
  $('btn-save-preset').addEventListener('click', async () => {
    if (saving) return;
    let item = selectedItem;
    if (!item && /^\d+$/.test(input.value.trim())) {
      saving = true;
      try { item = (await findItems(input.value.trim()))[0] || null; } catch (_) { item = null; }
      finally { saving = false; }
    }
    if (!item) { alert('先搜索并选择一个商品'); input.focus(); return; }
    const atRaw = atInput.value;
    let at = atRaw ? Date.parse(atRaw) : NaN;
    if (!atRaw) at = Math.ceil((Date.now() + 1000) / 1000) * 1000; // 留空 = 立即开始
    if (!Number.isFinite(at) || at <= Date.now()) { alert('预约时间要设为未来时间（留空表示立即开始）'); atInput.focus(); return; }
    const max = maxInput.value.trim() === '' ? null : Number(maxInput.value);
    const qty = Number(qtyInput.value);
    const autoOrder = autoCheck.checked;
    if ((max != null && (!Number.isFinite(max) || max < 0)) || !Number.isInteger(qty) || qty < 1 || qty > 99) {
      alert('请检查最高券后应付和数量'); return;
    }
    if (autoOrder && (max == null || !(max > 0))) {
      alert('开启「到价自动下单」时必须填写最高券后应付金额（含运费）；预约时间起持续监测库存，有货且券后应付 ≤ 最高应付时自动创建待支付订单（不会自动付款）；库存回流/补货也会继续抢。');
      maxInput.focus(); return;
    }
    const activeIds = new Set(presets.filter((p) => p.watching !== false).map((p) => Number(p.id)));
    if (!activeIds.has(Number(item.id)) && activeIds.size >= MAX_WATCH) {
      alert('最多同时关注10个商品；请先停止一个关注扫描。'); return;
    }
    const preset = {
      id: Number(item.id), name: item.name, at, maxPrice: max, quantity: qty,
      autoOrder, ordered: null, enabled: true, watching: true, fired: false, createdAt: Date.now(),
    };
    presets.push(preset);
    justSavedPreset = preset;
    clearTimeout(justSavedTimer);
    justSavedTimer = setTimeout(() => { justSavedPreset = null; renderPresets(); }, 1800);
    resetForm();
    savePresets();
    renderReserveState();
  });

  /* ---------------- 预约卡片 ---------------- */
  function remainText(p, now) {
    if (p.fired) return '已提醒';
    if (!p.enabled) return '已暂停';
    const ms = p.at - now;
    if (ms <= 0) return '提醒中';
    const sec = Math.floor(ms / 1000), days = Math.floor(sec / 86400), hours = Math.floor((sec % 86400) / 3600), mins = Math.floor((sec % 3600) / 60), secs = sec % 60;
    return days ? days + '天 ' + pad(hours) + ':' + pad(mins) : pad(hours) + ':' + pad(mins) + ':' + pad(secs);
  }
  function renderPresets() {
    const countEl = $('preset-count');
    if (countEl) countEl.textContent = presets.length + ' 个预约';
    const prevScroll = list ? list.scrollLeft : 0;
    if (!list) { renderReserveState(); return; }
    list.replaceChildren();
    if (!presets.length) {
      const empty = document.createElement('div');
      empty.className = 'preset-empty';
      empty.textContent = '还没有预约。选择商品、填好预约时间与最高应付后点「保存预约」即可。';
      list.appendChild(empty);
      renderReserveState();
      return;
    }
    const now = Date.now();
    for (const p of presets.slice().sort((a, b) => a.at - b.at)) {
      const ordered = !!(p.ordered && p.ordered.orderId);
      const card = document.createElement('div');
      card.className = 'preset-card' + (p.fired ? ' done' : '') + (ordered ? ' ordered' : '') + (p === justSavedPreset ? ' just-added' : '');
      card.dataset.id = String(p.id);
      const main = document.createElement('div'); main.className = 'preset-main';
      const name = document.createElement('div'); name.className = 'preset-name'; name.textContent = p.name + '  #' + p.id;
      const meta = document.createElement('div'); meta.className = 'preset-meta';
      let metaText = fmtDate(p.at) + ' · 数量 ' + p.quantity + ' · 最高应付 ' + (p.maxPrice == null ? '不限' : '¥' + Number(p.maxPrice).toFixed(2));
      if (p.autoOrder && !ordered) metaText += ' · 到价自动下单';
      if (ordered) {
        const pay = p.ordered.pay != null ? p.ordered.pay : (p.ordered.price || 0);
        metaText += ' · 待付款 #' + p.ordered.orderId + ' ¥' + Number(pay).toFixed(2);
      }
      meta.textContent = metaText;
      main.append(name, meta);
      const countdown = document.createElement('span');
      countdown.className = 'preset-countdown' + (ordered ? ' ordered' : '');
      countdown.textContent = remainText(p, now);
      const auto = document.createElement('button');
      auto.type = 'button'; auto.className = 'ghost' + (p.autoOrder ? ' auto-on' : '');
      auto.textContent = p.autoOrder ? '自动下单:开' : '自动下单:关';
      auto.title = AUTO_ORDER_HELP;
      auto.addEventListener('click', () => {
        if (!p.autoOrder) {
          if (p.ordered && p.ordered.orderId) { alert('该预约已生成待付款订单 #' + p.ordered.orderId + '；请尽快到微信付款。订单若超时关闭，采集器会自动重新开启抢购，无需手动操作。'); return; }
          if (p.maxPrice == null || !(p.maxPrice > 0)) { alert('请把最高券后应付设为大于 0 的金额后再开启自动下单。'); return; }
        }
        p.autoOrder = !p.autoOrder;
        savePresets();
      });
      const toggle = document.createElement('button');
      toggle.type = 'button'; toggle.className = 'ghost'; toggle.textContent = p.enabled ? '提醒开' : '提醒关'; toggle.disabled = p.fired;
      toggle.title = '预约时间到达时桌面通知 + 响铃提醒一次';
      toggle.addEventListener('click', () => { p.enabled = !p.enabled; savePresets(); });
      const watch = document.createElement('button');
      watch.type = 'button'; watch.className = 'ghost'; watch.textContent = p.watching === false ? '开始关注' : '停止关注';
      watch.title = '关注扫描：持续检查库存，库存回流/补货/到价时提醒';
      watch.addEventListener('click', () => {
        if (p.watching === false) {
          const ids = new Set(presets.filter((x) => x !== p && x.watching !== false).map((x) => Number(x.id)));
          if (!ids.has(Number(p.id)) && ids.size >= MAX_WATCH) { alert('最多同时关注10个商品；请先停止一个关注扫描。'); return; }
          p.watching = true;
        } else p.watching = false;
        savePresets();
      });
      const remove = document.createElement('button');
      remove.type = 'button'; remove.className = 'ghost remove'; remove.textContent = '删除';
      remove.addEventListener('click', () => {
        presets = presets.filter((x) => x !== p);
        if (justSavedPreset === p) justSavedPreset = null;
        savePresets();
      });
      card.append(main, countdown, auto, toggle, watch, remove);
      list.appendChild(card);
    }
    list.scrollLeft = prevScroll;
    renderReserveState();
  }

  /* ---------------- 提醒 / 通知 ---------------- */
  function playAlertTone(times) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const n = Math.max(1, Number(times) || 1);
      for (let i = 0; i < n; i++) {
        const osc = ctx.createOscillator(); const gain = ctx.createGain();
        osc.frequency.value = 880; gain.gain.value = 0.07;
        osc.connect(gain); gain.connect(ctx.destination);
        const t0 = ctx.currentTime + i * 0.5;
        osc.start(t0); osc.stop(t0 + 0.35);
      }
      setTimeout(() => { try { ctx.close(); } catch (_) {} }, n * 520 + 400);
    } catch (_) {}
  }
  function canNotify() {
    return 'Notification' in window && Notification.permission === 'granted';
  }
  function focusItem(id) {
    const search = $('q');
    if (!search) return;
    search.value = String(id);
    search.dispatchEvent(new Event('input', {bubbles: true}));
    try { window.focus(); } catch (_) {}
  }
  function prependNote(msg, kind, event, extraClass) {
    const host = $('alerts');
    if (!host) return null;
    const note = document.createElement('span');
    note.className = 'alert' + (kind ? ' ' + kind : '') + (extraClass ? ' ' + extraClass : '');
    if (event) note.dataset.event = event;
    note.textContent = msg;
    host.prepend(note);
    while (host.children.length > 6) host.lastChild.remove();
    return note;
  }
  function markAlertToast(event, extraClass) {
    const host = $('alerts');
    if (!host) return null;
    const node = host.querySelector('.alert[data-event="' + event + '"]');
    if (node && extraClass) node.classList.add(extraClass);
    return node;
  }

  /* 关注提醒：补货 / 到价 / 试算（桌面通知 + 响铃 1 次） */
  function notifyWatch(alertItem) {
    const p = presets.find((x) => Number(x.id) === Number(alertItem.id) && x.watching !== false);
    if (!p) return;
    if (p.ordered && p.ordered.orderId) return; // 已建单，不再刷关注提醒
    const msg = alertItem.text || (p.name + ' #' + p.id + ' 有库存/价格更新');
    const title = alertItem.event === 'price-cap'
      ? '万代关注提醒 · 券后应付达标'
      : (alertItem.event === 'restock' ? '万代关注提醒 · 补货' : '万代关注提醒');
    try {
      if (canNotify()) {
        const n = new Notification(title, {body: msg, tag: 'bandai-watch-' + p.id + '-' + (alertItem.event || 'update')});
        n.onclick = () => { focusItem(p.id); n.close(); };
      }
    } catch (_) {}
    playAlertTone(1);
    focusItem(p.id);
  }

  /* 自动下单通知：order-created 强提醒（桌面通知 + 响铃 3 次 + 卡片待付款）；
     order-failed 仍提示但不关闭 autoOrder（后台持续重试，成功建单一次才停）。 */
  function notifyOrder(alertItem) {
    const created = alertItem.event === 'order-created';
    const closed = alertItem.event === 'order-closed';
    const msg = alertItem.text || (created ? '订单已创建，请立即付款' : closed ? '订单已关闭 · 已自动重新开启抢购' : '自动下单失败');
    if (created && alertItem.orderId) {
      const p = presets.find((x) => Number(x.id) === Number(alertItem.id));
      if (p) {
        p.ordered = { orderId: alertItem.orderId, pay: alertItem.price, at: Date.now() };
        p.autoOrder = false;
        p.fired = true;
        try { localStorage.setItem(key, JSON.stringify(presets)); } catch (_) {}
        renderPresets();
        syncWatchTargets();
      }
    }
    if (closed) {
      const p = presets.find((x) => Number(x.id) === Number(alertItem.id));
      if (p) {
        p.ordered = null;
        p.fired = false;
        p.autoOrder = true;
        try { localStorage.setItem(key, JSON.stringify(presets)); } catch (_) {}
        renderPresets();
        syncWatchTargets();
      }
    }
    const extra = created ? 'strong' : 'retry';
    const toast = markAlertToast(alertItem.event, extra);
    if (!toast) prependNote(msg, created ? 'up' : 'down', alertItem.event, extra);
    try {
      if (canNotify()) {
        const title = created ? '⚠ 订单已创建，请立即到微信付款' : closed ? '订单已关闭 · 已自动重新开启抢购' : '万代自动下单失败 · 会继续重试';
        const n = new Notification(title, {
          body: msg,
          tag: 'bandai-order-' + alertItem.id,
          requireInteraction: !!created,
        });
        n.onclick = () => { focusItem(alertItem.id); n.close(); };
      }
    } catch (_) {}
    playAlertTone(created ? 3 : closed ? 2 : 1);
    focusItem(alertItem.id);
  }

  /* new-items 只做普通 toast 级提示（app.js 已渲染带「查看」的 toast），不弹桌面通知、不响铃 */
  function ensureNewItemsToast(item) {
    const msg = item.text || (Array.isArray(item.ids) && item.ids.length ? '上新 ' + item.ids.length + ' 件 #' + item.ids.join(' #') : '');
    if (!msg) return;
    const host = $('alerts');
    if (!host) return;
    if (!host.querySelector('.alert[data-event="new-items"]')) prependNote(msg, item.kind || 'up', 'new-items');
  }

  window.addEventListener('mall-alert', (ev) => {
    const item = ev.detail || {};
    if (item.event === 'order-created' || item.event === 'order-failed' || item.event === 'order-closed') { notifyOrder(item); return; }
    if (item.event === 'new-items') { ensureNewItemsToast(item); return; }
    if (item.id && ['restock', 'price-cap', 'quote'].includes(item.event)) notifyWatch(item);
  });

  /* 预约时间到达 */
  function notify(p) {
    const auto = !!p.autoOrder && !(p.ordered && p.ordered.orderId);
    const cap = p.maxPrice == null ? '不限' : '¥' + Number(p.maxPrice).toFixed(2);
    const autoText = '预约时间起持续监测库存，有货且券后应付 ≤ 最高应付时自动创建待支付订单（不会自动付款）；库存回流/补货也会继续抢，直到成功建单一次';
    const msg = p.name + '  #' + p.id + ' · 数量 ' + p.quantity + ' · 最高应付 ' + cap + (auto ? ' · ' + autoText : '');
    try {
      if (canNotify()) {
        const n = new Notification(auto ? '万代自动下单已开始' : '万代预约时间到了', {body: msg, tag: 'bandai-' + p.id});
        n.onclick = () => { focusItem(p.id); n.close(); };
      }
    } catch (_) {}
    playAlertTone(1);
    prependNote(
      auto
        ? '预约开始 #' + p.id + ' · ' + p.name + ' · ' + autoText + '，请留意付款通知'
        : '预约到时 #' + p.id + ' · ' + p.name + ' · 请手动打开微信确认',
      'up',
      'preset-fired'
    );
    focusItem(p.id);
  }
  function tick() {
    let changed = false;
    for (const p of presets) {
      if (p.enabled && !p.fired && Date.now() >= p.at) { p.fired = true; changed = true; notify(p); }
    }
    if (changed) { try { localStorage.setItem(key, JSON.stringify(presets)); } catch (_) {} }
    renderPresets();
  }
  $('btn-notify').addEventListener('click', async () => {
    if (!('Notification' in window)) { alert('当前浏览器不支持桌面通知；到时仍会在应用内提示并响铃。'); return; }
    const p = await Notification.requestPermission();
    $('btn-notify').textContent = p === 'granted' ? '桌面通知已开启' : '未授权桌面通知';
  });

  /* ---------------- 登录态 / 采集服务 ---------------- */
  const account = $('account-state');
  async function checkAccount() {
    account.className = 'account-state pending'; account.textContent = '正在检查登录态…';
    try {
      const r = await fetch('/api/login-status', {cache: 'no-store'}); const d = await r.json();
      account.className = 'account-state ' + (d.loggedIn ? 'ok' : 'err');
      account.textContent = d.loggedIn ? '已登录' : '未登录 / 会话过期';
    } catch (_) { account.className = 'account-state err'; account.textContent = '服务未连接'; }
  }
  $('btn-account-check').addEventListener('click', checkAccount);
  $('btn-stop-collector').addEventListener('click', async () => {
    if (!confirm('停止本机商品采集服务？预约会保留，但应用关闭前不会继续读取库存或触发提醒。')) return;
    try {
      const r = await fetch('/api/stop', {method: 'POST'});
      if (!r.ok) throw new Error('停止请求失败');
      account.className = 'account-state pending'; account.textContent = '正在停止采集服务…';
    } catch (e) { alert(e.message); }
  });
  $('btn-login-helper').addEventListener('click', async () => {
    if (!confirm('将打开登录助手。它会临时设置本机代理，并请你在官方微信小程序内手动操作登录；请勿关闭助手窗口直到它恢复代理设置。继续？')) return;
    try {
      const r = await fetch('/api/login-helper', {method: 'POST'}); const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.message || '启动失败');
      alert('登录助手已打开。请在官方微信小程序里完成登录操作；结束后回到这里点“检查登录态”。');
    } catch (e) { alert('启动登录助手失败：' + e.message + '\n也可手动运行项目目录中的 刷新登录态.bat'); }
  });

  renderPresets();
  renderReserveState();
  syncWatchTargets();
  tick();
  setInterval(tick, 1000);
  checkAccount();
})();
