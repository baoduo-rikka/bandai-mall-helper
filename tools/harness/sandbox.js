#!/usr/bin/env node
/*
 * WeChat mini-program sandbox harness.
 *
 * Loads the unpacked app-service.js (WeChat compiled bundle) inside a Node vm
 * context with a mocked `wx` runtime.  The modules are mini-program compiled
 * (`define("path", factory)`), so we implement the require/define loader plus a
 * fake WeChat API.  This lets us call the mall's own `requestMainApi()` and see
 * exactly how it signs / encrypts requests.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const BASE = path.resolve(__dirname, '..', '..', 'wxapkg', 'unpacked');
const APP_SERVICE = path.join(BASE, 'app-service.js');
const LOG = (msg) => {
  if (process.env.HARNESS_QUIET === '1') return;
  process.stderr.write('[harness] ' + msg + '\n');
};

const factories = new Map();
const moduleCache = new Map();

function normalize(modName) {
  return modName.replace(/\\/g, '/');
}

function resolveModule(fromName, request) {
  let req = normalize(request);
  let candidates = [];
  if (req.startsWith('.')) {
    const baseDir = path.posix.dirname(fromName);
    const joined = path.posix.normalize(path.posix.join(baseDir, req));
    candidates.push(joined);
  } else {
    candidates.push(req);
    candidates.push('miniprogram_npm/' + req);
  }
  const expanded = [];
  for (const c of candidates) {
    expanded.push(c, c + '.js', c + '/index.js');
  }
  for (const c of expanded) {
    if (factories.has(c)) return c;
  }
  throw new Error('module not found: ' + request + ' (from ' + fromName + ') tried: ' + expanded.join(', '));
}

function requireFrom(fromName) {
  return function (request) {
    const name = resolveModule(fromName, request);
    return loadModule(name);
  };
}

function loadModule(name) {
  if (moduleCache.has(name)) return moduleCache.get(name).exports;
  const factory = factories.get(name);
  if (!factory) throw new Error('no factory: ' + name);
  const mod = {exports: {}};
  moduleCache.set(name, mod);
  const fn = requireFrom(name);
  try {
    factory(fn, mod, mod.exports, sandbox.window, sandbox.document, sandbox.frames,
      sandbox.self, sandbox.location, sandbox.navigator, sandbox.localStorage,
      sandbox.history, sandbox.Caches, sandbox.screen, sandbox.alert,
      sandbox.confirm, sandbox.prompt, sandbox.XMLHttpRequest, sandbox.WebSocket,
      sandbox.Reporter, sandbox.webkit, sandbox.WeixinJSCore);
  } catch (e) {
    moduleCache.delete(name);
    throw e;
  }
  return mod.exports;
}

// ---------------------------------------------------------------- wx mock ----
const requests = [];
const storage = {};
const storageSetLog = [];

function now() {
  return Date.now();
}

const wx = {
  getStorageSync(key) {
    return Object.prototype.hasOwnProperty.call(storage, key) ? storage[key] : '';
  },
  setStorageSync(key, val) {
    storage[key] = val;
    storageSetLog.push([key, val]);
  },
  removeStorageSync(key) { delete storage[key]; },
  getSystemInfoSync() {
    return {
      windowWidth: 375, windowHeight: 667, screenWidth: 375, screenHeight: 667,
      pixelRatio: 2, platform: 'windows', system: 'Windows 11', version: '8.0.0',
      SDKVersion: '3.0.0', brand: 'WeChat', model: 'PC', language: 'zh_CN',
      statusBarHeight: 20, safeArea: {top: 20, bottom: 667, left: 0, right: 375},
    };
  },
  getSystemInfo(opts) { const i = wx.getSystemInfoSync(); opts && opts.success && opts.success(i); },
  getMenuButtonBoundingClientRect() {
    return {top: 24, bottom: 56, left: 278, right: 365, width: 87, height: 32};
  },
  getEnterOptionsSync() { return {scene: 1001, path: 'pages/homepage/homepage', query: {}}; },
  getLaunchOptionsSync() { return {scene: 1001, path: 'pages/homepage/homepage', query: {}}; },
  getUpdateManager() {
    return {onCheckForUpdate() {}, onUpdateReady() {}, onUpdateFailed() {}, applyUpdate() {}};
  },
  onAppHide() {}, onBeforeAppRoute() {}, onAppShow() {},
  getAccountInfoSync() { return {miniProgram: {appId: 'wx1cb4557915b2b7cd'}}; },
  request(opts) {
    requests.push(opts);
    LOG('wx.request captured: ' + (opts.method || 'GET') + ' ' + opts.url);
    if (opts.success) {
      // never auto-succeed; caller inspects captured request
    }
    return {abort() {}};
  },
  login(opts) { opts && opts.success && opts.success({code: 'MOCK_CODE'}); },
  showToast() {}, hideToast() {}, showLoading() {}, hideLoading() {},
  showNavigationBarLoading() {}, hideNavigationBarLoading() {},
  showModal(opts) { opts && opts.success && opts.success({confirm: false, cancel: true}); },
  requestPayment(opts) { LOG('requestPayment called'); opts && opts.fail && opts.fail({errMsg: 'mock'}); },
  setNavigationBarTitle() {}, setNavigationBarColor() {},
  switchTab() {}, navigateTo() {}, redirectTo() {}, reLaunch() {}, navigateBack() {},
  requestSubscribeMessage() {},
  reportEvent() {}, reportAnalytics() {},
  getStorageInfoSync() { return {keys: Object.keys(storage)}; },
  setStorage(opts) {
    storage[opts.key] = opts.data;
    opts.success && opts.success();
  },
  getStorage(opts) {
    opts.success && opts.success({data: storage[opts.key]});
  },
  createSelectorQuery() { return {select() {return this;}, selectAll() {return this;}, boundingClientRect() {return this;}, exec() {}}; },
  createIntersectionObserver() { return {relativeTo() {return this;}, relativeToViewport() {return this;}, observe() {}, disconnect() {}}; },
  getLocation(opts) { opts && opts.fail && opts.fail({errMsg: 'mock'}); },
  canIUse() { return false; },
  nextTick(fn) { fn && fn(); },
  onNeedPrivacyAuthorization() {},
  getPrivacySetting() {},
  getWindowInfo() { return wx.getSystemInfoSync(); },
  getDeviceInfo() { return {platform: 'windows'}; },
  getAppBaseInfo() { return {SDKVersion: '3.0.0', version: '8.0.0'}; },
  chooseImage() {}, uploadFile() {}, getFileSystemManager() { return {}; },
  setClipboardData() {}, getClipboardData() {},
  createInnerAudioContext() { return {play() {}, stop() {}, destroy() {}}; },
  vibrateShort() {},
  onNetworkStatusChange() {},
  getNetworkType(opts) { opts && opts.success && opts.success({networkType: 'wifi'}); },
  getRealtimeLogManager() { return {info() {}, warn() {}, error() {}}; },
  getLogManager() { return {info() {}, warn() {}, error() {}}; },
  getPerformance() { return {now() { return Date.now(); }}; },
  createRewardedVideoAd() { return {load() {return Promise.resolve();}, show() {return Promise.resolve();}}; },
  createUserInfoButton() { return {onTap() {}}; },
  getUserProfile(opts) { opts && opts.fail && opts.fail({errMsg: 'mock'}); },
  getUserInfo(opts) { opts && opts.fail && opts.fail({errMsg: 'mock'}); },
  getSetting(opts) { opts && opts.success && opts.success({authSetting: {}}); },
  openSetting(opts) { opts && opts.success && opts.success({authSetting: {}}); },
  authorize(opts) { opts && opts.fail && opts.fail({errMsg: 'mock'}); },
  getStorageInfo(opts) { opts && opts.success && opts.success({keys: Object.keys(storage)}); },
  clearStorage() {}, clearStorageSync() {},
  sendSocketMessage() {}, onSocketOpen() {}, onSocketMessage() {}, onSocketError() {}, onSocketClose() {},
  connectSocket() { return {send() {}, close() {}, onOpen() {}, onMessage() {}, onClose() {}, onError() {}}; },
  openDocument() {}, openLocation() {}, previewImage() {}, saveImageToPhotosAlbum() {},
  getImageInfo() {}, chooseMedia() {}, chooseMessageFile() {},
  makePhoneCall() {}, setKeepScreenOn() {},
  onShareAppMessage() {},
};

// ------------------------------------------------------------- fake app -----
const defaultSystemInfo = {
  windowWidth: 375, windowHeight: 667, screenWidth: 375, screenHeight: 667,
  pixelRatio: 2, platform: 'windows', system: 'Windows 11', version: '8.0.0',
  SDKVersion: '3.0.0', brand: 'WeChat', model: 'PC', language: 'zh_CN',
  statusBarHeight: 20, topNavHeight: 88, navBarHeight: 44, menuButtonHeight: 32,
  menuButtonTop: 24, safeArea: {top: 24, bottom: 667, left: 0, right: 375, width: 375, height: 643},
  screen: {width: 375, height: 667},
};
const appObj = {
  globalData: {},
  $const: {},
  apiAccessToken: '',
  systemInfo: defaultSystemInfo,
  userInfo: null,
  sessionId: null,
  onLaunch() {}, onShow() {}, onHide() {},
  isLogin() { return true; },
  getPrePage() { return {route: 'pages/homepage/homepage', options: {}}; },
};
function getApp() { return appObj; }
const RepoterCtor = function () {};

// ------------------------------------------------------------ the sandbox ----
const sandbox = {
  console,
  setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
  Promise, JSON, Math, Date, Object, Array, String, Number, Boolean, RegExp, Error, Symbol,
  Map, Set, WeakMap, WeakSet, Uint8Array, Int8Array, ArrayBuffer, DataView, TextEncoder,
  encodeURIComponent, decodeURIComponent, encodeURI, decodeURI, parseInt, parseFloat, isNaN,
  wx, getApp, App: function (o) {
    Object.assign(appObj, o || {});
    if (!appObj.systemInfo) appObj.systemInfo = defaultSystemInfo;
  },
  Page: function () {}, Component: function () {}, Behavior: function () { return {}; },
  requirePlugin: function () { return {}; },
  __wxAppCode__: {}, __WXML_DEP__: {}, __LAZY_CODE_LOADING_CHUNK_MAP__: {},
  __wxRoute: undefined, __wxRouteBegin: undefined, __wxAppCurrentFile__: undefined,
  __wxConfig: {}, Reporter: RepoterCtor, webkit: {}, WeixinJSCore: {},
  window: {}, document: {}, frames: {}, self: {}, location: {}, navigator: {},
  localStorage: {}, history: {}, Caches: {}, screen: {}, alert() {}, confirm() {}, prompt() {},
  XMLHttpRequest: function () {}, WebSocket: function () {},
  define: function (name, factory) { factories.set(name, factory); },
  require: function (request) { return loadModule(resolveModule('', request)); },
};
sandbox.globalThis = sandbox;
sandbox.Date = Date;
sandbox.Math = Math;

// optional deterministic clock/random (must be set BEFORE the bundle boots so the
// vm-scoped Date/Math references used by the compiled modules see them)
const FIXED_TS = process.env.SANDBOX_FIXED_TS;
const FIXED_RAND = process.env.SANDBOX_FIXED_RAND;
const FIXED_ONCE = process.env.SANDBOX_FIXED_ONCE === '1';
if (FIXED_TS) {
  const ts = Number(FIXED_TS);
  sandbox.Date = class extends Date {
    constructor(...a) { if (a.length === 0) super(ts); else super(...a); }
    static now() { return ts; }
  };
}
if (FIXED_RAND !== undefined && FIXED_RAND !== '') {
  const r = Number(FIXED_RAND);
  const fakeMath = Object.create(Math);
  let used = false;
  fakeMath.random = () => {
    if (FIXED_ONCE && used) return 0.123456;
    used = true;
    return r;
  };
  sandbox.Math = fakeMath;
}

function boot() {
  const code = fs.readFileSync(APP_SERVICE, 'utf8');
  const context = vm.createContext(sandbox);
  vm.runInContext(code, context, {filename: 'app-service.js', timeout: 120000});
  LOG('bundle booted, modules defined: ' + factories.size);
}

module.exports = {
  boot,
  loadModule,
  factories,
  sandbox,
  wx,
  storage,
  requests,
  appObj,
  loadRequestApi() {
    return loadModule('api/request.js');
  },
  loadModule,
};

// ------------------------------------------------------------- CLI tests -----
if (require.main === module) {
  const mode = process.argv[2] || 'probe';
  boot();
  if (mode === 'probe') {
    const api = loadModule('api/request.js');
    LOG('request.js exports keys: ' + JSON.stringify(Object.getOwnPropertyNames(api)));
    const def = api.default || api;
    LOG('default typeof: ' + typeof def + ' ownProps: ' + JSON.stringify(Object.getOwnPropertyNames(def || {})));
    LOG('inspect def: ' + require('util').inspect(def, {depth: 2, maxArrayLength: 10}));
    const proto = Object.getPrototypeOf(def || {});
    LOG('proto props: ' + JSON.stringify(Object.getOwnPropertyNames(proto || {})));
  }
}
