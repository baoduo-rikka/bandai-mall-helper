#!/usr/bin/env node
/**
 * 从本机微信缓存里找到「万代南梦宫官方微商城」小程序包，解密并解包到 wxapkg/unpacked。
 *
 * 用法：
 *   node tools/setup_wxapkg.js                 # 自动查找最新版本并解包
 *   node tools/setup_wxapkg.js --file <路径>   # 手动指定 __APP__.wxapkg
 *   node tools/setup_wxapkg.js --list          # 只列出找到的包
 *
 * 需要：Python 3.9+ 并安装 cryptography（pip install cryptography）。
 * 本项目不随仓库分发小程序源码；脚本只读取你本机微信已经下载的小程序包，仅供本地运行使用。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PROJECT = path.resolve(__dirname, '..');
const APPID = 'wx1cb4557915b2b7cd';
const OUT_DIR = path.join(PROJECT, 'wxapkg', 'unpacked');
const TARGET = path.join(OUT_DIR, 'app-service.js');

function globVersions(packagesRoot) {
  const found = [];
  if (!fs.existsSync(packagesRoot)) return found;
  for (const appid of fs.readdirSync(packagesRoot)) {
    if (appid !== APPID) continue;
    const appDir = path.join(packagesRoot, appid);
    if (!fs.statSync(appDir).isDirectory()) continue;
    for (const ver of fs.readdirSync(appDir)) {
      const dir = path.join(appDir, ver);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const name of ['__APP__.wxapkg', 'app.wxapkg']) {
        const f = path.join(dir, name);
        if (fs.existsSync(f)) found.push({ appid, ver, file: f, mtime: fs.statSync(f).mtimeMs });
      }
    }
  }
  return found;
}

function findCandidates() {
  const home = os.homedir();
  const appdata = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const roots = [];

  // 微信 4.x（新版「微信」/ Weixin）：%APPDATA%\Tencent\xwechat\radium\users\<hash>\applet\packages\<appid>\<ver>\
  const radium = path.join(appdata, 'Tencent', 'xwechat', 'radium', 'users');
  if (fs.existsSync(radium)) {
    for (const u of fs.readdirSync(radium)) {
      roots.push(path.join(radium, u, 'applet', 'packages'));
    }
  }
  // 微信 3.x（旧版）：文档\WeChat Files\Applet\<appid>\<ver>\
  const docs = path.join(home, 'Documents');
  const legacy = path.join(docs, 'WeChat Files', 'Applet');
  if (fs.existsSync(legacy)) roots.push(legacy);
  // 部分安装把 Applet 放在 xwechat_files 下
  const alt = path.join(docs, 'xwechat_files');
  if (fs.existsSync(alt)) roots.push(alt);

  let all = [];
  for (const r of roots) {
    const pkgRoot = r.endsWith(path.sep + APPID) || r.endsWith('Applet') ? r : path.join(r);
    if (path.basename(r) === 'Applet') {
      // 旧版目录结构：Applet/<appid>/<ver>/__APP__.wxapkg
      const appDir = path.join(r, APPID);
      if (fs.existsSync(appDir)) {
        for (const ver of fs.readdirSync(appDir)) {
          const f = path.join(appDir, ver, '__APP__.wxapkg');
          if (fs.existsSync(f)) all.push({ appid: APPID, ver, file: f, mtime: fs.statSync(f).mtimeMs });
        }
      }
    } else {
      all = all.concat(globVersions(pkgRoot));
    }
  }
  // 去重 + 版本号倒序（非数字版本按修改时间）
  const seen = new Set();
  all = all.filter((x) => (seen.has(x.file) ? false : (seen.add(x.file), true)));
  all.sort((a, b) => (Number(b.ver) || 0) - (Number(a.ver) || 0) || b.mtime - a.mtime);
  return all;
}

function findPython() {
  const candidates = [];
  if (process.env.PYTHON) candidates.push({ cmd: process.env.PYTHON, args: [] });
  candidates.push({ cmd: path.join(PROJECT, 'runtime', 'python', 'python.exe'), args: [] });
  candidates.push({ cmd: 'python', args: [] });
  candidates.push({ cmd: 'python3', args: [] });
  candidates.push({ cmd: 'py', args: ['-3'] });
  for (const c of candidates) {
    if (c.cmd.includes(path.sep) && !fs.existsSync(c.cmd)) continue;
    try {
      const r = spawnSync(c.cmd, [...c.args, '-c', 'import cryptography, sys; print(sys.version.split()[0])'], { encoding: 'utf8', timeout: 20000 });
      if (r.status === 0) return { ...c, version: (r.stdout || '').trim() };
      if (r.status !== 0 && r.error && r.error.code === 'ENOENT') continue;
      // Python 可执行但缺 cryptography
      const r2 = spawnSync(c.cmd, [...c.args, '-c', 'import sys; print(sys.version.split()[0])'], { encoding: 'utf8', timeout: 20000 });
      if (r2.status === 0) return { ...c, version: (r2.stdout || '').trim(), missingCrypto: true };
    } catch (e) { /* try next */ }
  }
  return null;
}

function main() {
  const argv = process.argv.slice(2);
  const listOnly = argv.includes('--list');
  const fi = argv.indexOf('--file');
  let file = fi >= 0 ? path.resolve(argv[fi + 1] || '') : null;

  if (!file) {
    const cands = findCandidates();
    if (listOnly) {
      if (!cands.length) { console.error('没有在微信缓存里找到小程序包。先在微信里打开一次小程序「万代南梦宫官方微商城」。'); process.exit(2); }
      for (const c of cands) console.log(`v${c.ver}  ${c.file}`);
      return;
    }
    if (!cands.length) {
      console.error('❌ 没有在微信缓存里找到小程序包。');
      console.error('   请先在电脑版微信里打开一次小程序「万代南梦宫官方微商城」，再重新运行本脚本；');
      console.error('   或者用 --file 指定 __APP__.wxapkg 的路径。');
      process.exit(2);
    }
    file = cands[0].file;
    console.log('找到小程序包：v' + cands[0].ver + '  ' + file);
  } else if (!fs.existsSync(file)) {
    console.error('❌ 文件不存在：' + file);
    process.exit(2);
  }

  const py = findPython();
  if (!py) {
    console.error('❌ 没找到 Python 3。请安装 Python 3.9+ 并执行：pip install cryptography');
    process.exit(3);
  }
  if (py.missingCrypto) {
    console.error('❌ Python ' + py.version + ' 缺少 cryptography 模块。请执行：');
    console.error('   "' + py.cmd + '" -m pip install cryptography');
    process.exit(3);
  }

  console.log('Python：' + py.cmd + '（' + py.version + '）');
  console.log('解包到：' + OUT_DIR);
  try { fs.rmSync(OUT_DIR, { recursive: true, force: true }); } catch (e) {}
  const r = spawnSync(py.cmd, [...py.args, path.join(PROJECT, 'tools', 'unpack_wxapkg.py'), '--appid', APPID, '-f', file, '-o', OUT_DIR], { cwd: PROJECT, stdio: 'inherit', timeout: 120000 });
  if (r.status !== 0) {
    console.error('❌ 解包失败（退出码 ' + r.status + '）。');
    process.exit(r.status || 4);
  }
  if (!fs.existsSync(TARGET) || fs.statSync(TARGET).size < 200 * 1024) {
    console.error('❌ 没有生成 ' + TARGET + '，请确认微信已把该小程序完整下载到本机。');
    process.exit(4);
  }
  console.log('✅ 完成：' + TARGET + '（' + (fs.statSync(TARGET).size / 1024 / 1024).toFixed(1) + ' MB）');
  console.log('下一步：双击「万代助手.bat」或运行 node tools/launch_desktop.js');
}

main();
