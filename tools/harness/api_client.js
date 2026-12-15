#!/usr/bin/env node
/**
 * Shared API client: boots the mini-program sandbox once and exposes the app's
 * own API modules (so every request is signed/encrypted exactly like the real app).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const sandboxMod = require('./sandbox');

const PROJECT = path.resolve(__dirname, '..', '..');
const SESSION_PATH = path.join(PROJECT, 'capture', 'session.json');

const WECHAT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/144.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) ' +
  'UnifiedPCWindowsWechat(0xf2541f38) XWEB/25799';
const MP_REFERER = 'https://servicewechat.com/wx1cb4557915b2b7cd/166/page-frame.html';

const TRANSPORT_HEADERS = {
  'User-Agent': WECHAT_UA,
  'Referer': MP_REFERER,
  'Accept-Language': 'zh-CN,zh;q=0.9',
  'Accept': '*/*',
  'Sec-Fetch-Site': 'cross-site',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Dest': 'empty',
  'Connection': 'keep-alive',
  'xweb_xhr': '1',
  'Content-Type': 'application/json',
};

let booted = false;
let session = null;

function loadSession(p) {
  session = JSON.parse(fs.readFileSync(p || SESSION_PATH, 'utf8'));
  return session;
}

function buildUrl(opts) {
  let urlStr = opts.url;
  if ((opts.method || 'GET').toUpperCase() === 'GET' && opts.data !== undefined && opts.data !== null) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.data)) {
      params.append(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
    urlStr += (urlStr.indexOf('?') >= 0 ? '&' : '?') + params.toString();
  }
  return urlStr;
}

function realHttp(opts) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(buildUrl(opts)); } catch (e) { reject(e); return; }
    const mod = url.protocol === 'https:' ? https : http;
    const headers = Object.assign({}, TRANSPORT_HEADERS, opts.header || {});
    if (!headers['Content-Type'] && !headers['content-type'] &&
        (opts.method || 'GET').toUpperCase() !== 'GET') {
      headers['Content-Type'] = 'application/json';
    }
    const req = mod.request({
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      method: opts.method || 'GET',
      headers: headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({statusCode: res.statusCode, header: res.headers, data: Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('timeout')));
    if (opts.data !== undefined && opts.data !== null && (opts.method || 'GET').toUpperCase() !== 'GET') {
      req.write(typeof opts.data === 'string' ? opts.data : JSON.stringify(opts.data));
    }
    req.end();
  });
}

function toWxResponse(res) {
  const header = {};
  for (const [k, v] of Object.entries(res.header || {})) {
    header[k] = v;
    header[k.replace(/(^|-)([a-z])/g, (m, a, b) => a + b.toUpperCase())] = v;
  }
  let data = res.data;
  const ct = String(header['content-type'] || '');
  if (ct.indexOf('json') >= 0) {
    try { data = JSON.parse(data); } catch (e) { /* keep string */ }
  }
  return {data, statusCode: res.statusCode, header, cookies: [], errMsg: 'request:ok'};
}

/** Boot the sandbox and wire wx.request to the real network. */
function setup(opts) {
  opts = opts || {};
  if (!booted) {
    sandboxMod.boot();
    booted = true;
  }
  const sess = loadSession(opts.sessionPath);
  sandboxMod.storage['apiAccessToken'] = sess.apiAccessToken;
  sandboxMod.storage['userInfo'] = sess.userInfo || {};
  sandboxMod.storage['homeConfig'] = {
    enableCache: false, timeoutEnable: false, domain: '', homePageInfo: '', miniPopup: '',
  };
  sandboxMod.appObj.apiAccessToken = sess.apiAccessToken;
  sandboxMod.appObj.userInfo = sess.userInfo || {};
  sandboxMod.wx.request = function (o) {
    const started = Date.now();
    const entry = {url: o.url, method: o.method || 'GET', header: o.header, data: o.data, started};
    (opts.log || []).push(entry);
    realHttp(o).then((res) => {
      entry.status = res.statusCode;
      entry.ms = Date.now() - started;
      const wxRes = toWxResponse(res);
      try { o.success && o.success(wxRes); } catch (e) { console.error('[CALLBACK-ERROR]', e && e.stack || e); }
      try { o.complete && o.complete(wxRes); } catch (e) { }
    }).catch((err) => {
      entry.error = String(err);
      try { o.fail && o.fail({errMsg: String(err)}); } catch (e) { }
      try { o.complete && o.complete({errMsg: String(err)}); } catch (e) { }
    });
    return {abort() {}};
  };
  const modules = ['api/index.js', 'api/request.js', 'api/activityArea.js', 'api/commodity.js',
    'api/order.js', 'api/member.js', 'api/list.js', 'api/address.js', 'api/base.js',
    'api/content.js', 'api/pageContent.js', 'api/coupon.js', 'api/select.js', 'api/booking-commodity.js'];
  const apis = {};
  for (const m of modules) {
    try {
      const mod = sandboxMod.loadModule(m);
      apis[m.replace('api/', '').replace('.js', '')] = mod && (mod.default || mod);
    } catch (e) {
      console.error('[load fail]', m, e.message);
    }
  }
  return apis;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

module.exports = {setup, sleep, loadSession, sandboxMod, PROJECT, SESSION_PATH, TRANSPORT_HEADERS};
