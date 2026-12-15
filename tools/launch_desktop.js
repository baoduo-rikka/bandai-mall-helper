'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const PORT = 8977;
const URL = 'http://127.0.0.1:' + PORT + '/';

function getJson(route, timeout = 900) {
  return new Promise((resolve) => {
    const req = http.get('http://127.0.0.1:' + PORT + route, (res) => {
      let body = '';
      res.setEncoding('utf8'); res.on('data', (d) => body += d);
      res.on('end', () => { try { resolve({status: res.statusCode, data: JSON.parse(body)}); } catch (_) { resolve(null); } });
    });
    req.setTimeout(timeout, () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function stopOldCollector() {
  const ps = "$ErrorActionPreference='SilentlyContinue'; Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*mall_watch.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }";
  try { spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], {stdio: 'ignore', windowsHide: true, timeout: 5000}); } catch (_) {}
}

async function ensureServer() {
  let v = await getJson('/api/app-version');
  if (v && v.data && v.data.version === 'desktop-5') return;
  const stat = await getJson('/api/stat');
  if (stat) {
    // Replace only the older collector started from this project, not unrelated Node processes.
    stopOldCollector();
    await sleep(900);
  }
  v = await getJson('/api/app-version');
  if (!v || !v.data || v.data.version !== 'desktop-5') {
    spawn(process.execPath, [path.join(ROOT, 'tools', 'mall_watch.js'), '--port=' + PORT, '--pace=4'], {
      cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true,
    }).unref();
  }
  for (let i = 0; i < 60; i++) {
    v = await getJson('/api/app-version');
    if (v && v.data && v.data.version === 'desktop-5') return;
    await sleep(500);
  }
  throw new Error('本地采集器没有启动。查看 capture/mall_watch.log。');
}

function openApp() {
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:/Program Files', 'Microsoft/Edge/Application/msedge.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft/Edge/Application/msedge.exe'),
  ];
  const edge = candidates.find((p) => p && fs.existsSync(p));
  if (edge) spawn(edge, ['--app=' + URL, '--window-size=1600,1000', '--window-position=60,40'], {detached: true, stdio: 'ignore'}).unref();
  else spawn('cmd.exe', ['/d', '/c', 'start', '', URL], {detached: true, stdio: 'ignore', windowsHide: false}).unref();
}

(async () => {
  try {
    // 首次使用（或清理过 capture）：先在本窗口里跑一遍登录助手
    const sessionPath = path.join(ROOT, 'capture', 'session.json');
    if (!fs.existsSync(sessionPath)) {
      console.log('还没有登录态，先运行登录助手（抓取一次微信小程序登录态）…');
      const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'refresh_login.js')], {cwd: ROOT, stdio: 'inherit'});
      if (r.status !== 0 || !fs.existsSync(sessionPath)) {
        console.error('登录没有完成，已退出。请重新双击「万代助手.bat」再试一次。');
        process.exitCode = 1;
        return;
      }
    }
    await ensureServer(); openApp();
  }
  catch (e) { console.error(e.message); process.exitCode = 1; }
})();
