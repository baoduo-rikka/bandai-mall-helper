#!/usr/bin/env node
/**
 * 一键刷新登录态（不需要装 mitmproxy / Python 环境，便携包内置运行时）
 *
 * 流程：
 *   0. 确认本地 CA 证书存在，并加入「当前用户受信任根证书」（静默导入，无需点弹窗）
 *   1. 启动自带 MITM 代理 tools/mitm_simple.py（监听 8899，用 mitmconf/mitmproxy-ca.pem 动态签发证书）
 *   2. 打开系统代理指向 127.0.0.1:8899（记住原代理设置，结束后恢复）
 *   3. 提示你在小程序里点一下「我的」「首页」产生流量
 *   4. 按回车 → 关代理 → 从 capture/flows.jsonl 提取最新 api-access-token → 写 capture/session.json
 *   5. 校验登录态（member.getMyInfo）
 *
 * 用法：node tools/refresh_login.js
 */
'use strict';
process.env.HARNESS_QUIET = '1';
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const readline = require('readline');

const PROJECT = path.resolve(__dirname, '..');
const PY = [
  path.join(PROJECT, 'runtime', 'python', 'python.exe'),
].find((p) => fs.existsSync(p)) || 'python';
const PORT = 8899;
const FLOWS = path.join(PROJECT, 'capture', 'flows.jsonl');
const CA_CER = path.join(PROJECT, 'mitmconf', 'mitmproxy-ca-cert.cer');
const CA_SUBJECT = 'BandaiHelper Local CA';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function say(s) { process.stdout.write(s + '\n'); }
function run(cmd, args, opts) {
  return spawnSync(cmd, args, Object.assign({ encoding: 'utf8' }, opts || {}));
}

/** 读当前系统代理设置（用于结束后恢复） */
function getProxyState() {
  const ps = "$ErrorActionPreference='SilentlyContinue';" +
    "$p=Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';" +
    "Write-Output ('PROXYSTATE|' + [string]$p.ProxyEnable + '|' + [string]$p.ProxyServer)";
  const r = run('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 15000 });
  const m = /PROXYSTATE\|(\d+)\|(.*)/.exec((r.stdout || '').trim());
  if (!m) return { enable: 0, server: '' };
  return { enable: Number(m[1]) || 0, server: (m[2] || '').trim() };
}

/** 开/关系统代理；server 省略时用本地代理 */
function setProxy(on, server) {
  const addr = on ? (server || ('127.0.0.1:' + PORT)) : '';
  const ps = on
    ? `Set-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -Name ProxyEnable -Value 1;` +
      `Set-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -Name ProxyServer -Value '${addr.replace(/'/g, "''")}';` +
      `$s='[DllImport("wininet.dll")] public static extern bool InternetSetOption(IntPtr h,int o,IntPtr b,int l);';` +
      `$t=Add-Type -MemberDefinition $s -Name W -Namespace I -PassThru;[I.W]::InternetSetOption([IntPtr]::Zero,39,[IntPtr]::Zero,0)|Out-Null;[I.W]::InternetSetOption([IntPtr]::Zero,37,[IntPtr]::Zero,0)|Out-Null`
    : `Set-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -Name ProxyEnable -Value 0;` +
      `$s='[DllImport("wininet.dll")] public static extern bool InternetSetOption(IntPtr h,int o,IntPtr b,int l);';` +
      `$t=Add-Type -MemberDefinition $s -Name W -Namespace I -PassThru;[I.W]::InternetSetOption([IntPtr]::Zero,39,[IntPtr]::Zero,0)|Out-Null;[I.W]::InternetSetOption([IntPtr]::Zero,37,[IntPtr]::Zero,0)|Out-Null`;
  const r = run('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 20000 });
  return (r.status === 0);
}

/** 恢复进入前的系统代理状态 */
function restoreProxy(orig) {
  if (orig && orig.enable === 1 && orig.server) setProxy(true, orig.server);
  else setProxy(false);
}

/** 关掉可能残留的 mitm_simple.py */
function killStale() {
  run('powershell.exe', ['-NoProfile', '-Command',
    `Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -like '*mitm_simple.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`],
    { timeout: 15000 });
}

function ask(q) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(q, (a) => { rl.close(); resolve(a); });
  });
}

/** 生成（如缺失）并信任本地 CA 证书 */
function ensureCa() {
  const gen = run(PY, [path.join(PROJECT, 'tools', 'gen_ca.py')], { cwd: PROJECT, timeout: 60000 });
  if (gen.status !== 0) {
    say('  ❌ 生成本地证书失败。python=' + PY);
    if (gen.stderr) say('  ' + String(gen.stderr).trim().split('\n').slice(0, 6).join('\n  '));
    return false;
  }
  const trusted = () => {
    const r = run('powershell.exe', ['-NoProfile', '-Command',
      `if (Get-ChildItem Cert:\\CurrentUser\\Root | Where-Object { $_.Subject -like '*${CA_SUBJECT}*' }) { 'yes' } else { 'no' }`],
      { timeout: 15000 });
    return (r.stdout || '').trim() === 'yes';
  };
  if (trusted()) return true;

  say('  首次使用：把本工具的本地证书加入「当前用户受信任根证书」…');
  // 先用 PowerShell 静默导入（当前用户根证书存储，不需要管理员权限、不会弹窗）
  run('powershell.exe', ['-NoProfile', '-Command',
    `$ErrorActionPreference='Stop'; Import-Certificate -FilePath '${CA_CER.replace(/'/g, "''")}' -CertStoreLocation Cert:\\CurrentUser\\Root | Out-Null`],
    { timeout: 30000 });
  if (!trusted()) {
    // 备用方案：certutil（可能弹出安全警告，需点「是」）
    say('  导入未成功，改用 certutil（如弹出安全警告请点「是(Y)」）…');
    run('certutil.exe', ['-user', '-addstore', '-f', 'Root', CA_CER], { timeout: 180000 });
  }
  if (!trusted()) {
    say('  ❌ 证书未被信任。请重新运行本助手；仍失败可手动双击 mitmconf\\mitmproxy-ca-cert.cer → 安装证书 → 当前用户 → 受信任的根证书颁发机构。');
    return false;
  }
  say('  ✅ 本地证书已生效');
  return true;
}

let proxyOriginal = null;
let proxyChanged = false;
function endProxy() {
  if (!proxyChanged) return;
  proxyChanged = false;
  restoreProxy(proxyOriginal);
}
process.on('exit', () => { try { endProxy(); } catch (e) {} });

(async () => {
  say('='.repeat(66));
  say(' 万代微商城 · 刷新登录态');
  say('='.repeat(66));

  say('[0/5] 准备本地证书 …');
  if (!ensureCa()) process.exit(3);

  killStale();
  await sleep(300);
  try { fs.unlinkSync(FLOWS); } catch (e) {}
  try { fs.mkdirSync(path.dirname(FLOWS), { recursive: true }); } catch (e) {}

  say('[1/5] 启动本地 MITM 代理 :' + PORT + ' …');
  const mitm = spawn(PY, ['-u', path.join(PROJECT, 'tools', 'mitm_simple.py'),
    '--port', String(PORT), '--out', FLOWS],
  { cwd: PROJECT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

  let mitmErr = '';
  mitm.stderr.on('data', (d) => { mitmErr += d.toString(); });
  mitm.stdout.on('data', () => {});
  mitm.on('error', (e) => { mitmErr += 'spawn error: ' + e.message; });

  let up = false;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    if (mitm.exitCode !== null) break;
    try {
      const s = require('net').connect(PORT, '127.0.0.1');
      up = await new Promise((resolve) => {
        s.setTimeout(400, () => { s.destroy(); resolve(false); });
        s.once('connect', () => { s.destroy(); resolve(true); });
        s.once('error', () => resolve(false));
      });
    } catch (e) { up = false; }
    if (up) break;
  }
  if (!up) {
    say('  ❌ 代理没起来。python=' + PY);
    if (mitmErr) say('  stderr: ' + mitmErr.split('\n').slice(0, 8).join('\n'));
    try { mitm.kill(); } catch (e) {}
    process.exit(2);
  }
  say('  ✅ 代理已就绪');

  say('[2/5] 打开系统代理 …');
  proxyOriginal = getProxyState();
  if (!setProxy(true)) say('  ⚠ 设置系统代理失败，请手动设置：设置 → 网络 → 代理 → 127.0.0.1:' + PORT);
  else { proxyChanged = true; say('  ✅ 系统代理 = 127.0.0.1:' + PORT); }

  say('');
  say('--------------------------------------------------------------');
  say(' 现在请到微信里打开小程序「万代南梦宫官方微商城」，');
  say(' 点一下底部「我的」，再点「首页」，随便点开一个商品。');
  say(' 看到页面正常刷出来（不是白屏/报错）就回来这里按回车。');
  say(' 如果页面报错/白屏：退出小程序后重新打开一次，再点「我的」重试。');
  say('--------------------------------------------------------------');
  await ask(' 准备好了就按 回车 继续 …');

  say('[3/5] 关闭系统代理 …');
  endProxy();
  say('  ✅ 系统代理已恢复');
  try { mitm.kill('SIGTERM'); } catch (e) {}
  await sleep(600);
  try { mitm.kill('SIGKILL'); } catch (e) {}

  let lines = 0, tokens = 0;
  try {
    const raw = fs.readFileSync(FLOWS, 'utf8').split('\n');
    for (const l of raw) {
      if (!l.trim()) continue;
      lines++;
      if (/api-access-token/i.test(l)) tokens++;
    }
  } catch (e) {}
  say('[4/5] 抓包结果: ' + lines + ' 条，其中带 token 的 ' + tokens + ' 条');
  if (!tokens) {
    say('  ❌ 没抓到带 token 的请求。常见原因：');
    say('     · 小程序开着但没重新发起网络请求（退到「我的」再回首页，点开一个商品）');
    say('     · 证书未被信任导致小程序页面白屏/报错（重新运行本助手，按提示操作）');
    say('     · 系统代理被安全软件改回（检查 设置 → 网络和 Internet → 代理）');
    process.exit(4);
  }

  say('  提取 token …');
  const ex = run(process.execPath, [path.join(PROJECT, 'tools', 'extract_token.js')], { cwd: PROJECT, timeout: 30000 });
  say((ex.stdout || '').trim());
  if (ex.status !== 0) { say((ex.stderr || '').trim()); process.exit(5); }

  say('[5/5] 校验登录态 …');
  const vf = run(process.execPath, [path.join(PROJECT, 'tools', 'verify_session.js')], { cwd: PROJECT, timeout: 60000 });
  say((vf.stdout || '').trim());
  if (vf.status !== 0) {
    say((vf.stderr || '').trim());
    say('  ❌ 校验失败：token 可能已作废（同一账号在别处登录会把旧 token 踢掉）');
    process.exit(6);
  }
  say('');
  say(' 全部完成！现在可以运行「万代助手.bat」打开监控面板了。');
})().catch((e) => {
  say('FATAL ' + (e && e.stack || e));
  try { endProxy(); } catch (x) {}
  process.exit(1);
});
