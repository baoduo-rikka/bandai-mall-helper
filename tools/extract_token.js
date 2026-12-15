#!/usr/bin/env node
/** 从抓包 flows.jsonl 中提取最新的 api-access-token，写入 capture/session.json */
'use strict';
const fs = require('fs');
const path = require('path');

const PROJECT = path.resolve(__dirname, '..');
const FLOWS = path.join(PROJECT, 'capture', 'flows.jsonl');
const SESSION = path.join(PROJECT, 'capture', 'session.json');

function main() {
  if (!fs.existsSync(FLOWS)) {
    console.error('未找到抓包文件: ' + FLOWS);
    process.exit(2);
  }
  const lines = fs.readFileSync(FLOWS, 'utf8').split('\n');
  let token = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch (e) { continue; }
    if (rec.kind !== 'request' || !rec.headers) continue;
    if (!rec.url || rec.url.indexOf('crm-app-api.bandainamcoshanghai.com') < 0) continue;
    const h = rec.headers;
    const t = h['api-access-token'] || h['Api-Access-Token'];
    if (t) token = t;
  }
  if (!token) {
    console.error('抓包里没有发现 api-access-token。请确认：1) 系统代理已开启 2) 在小程序里点了页面');
    process.exit(3);
  }
  // 解析 JWT payload 获取 operatorId
  let userInfo = {id: '', phone: '', name: ''};
  let operatorId = '';
  try {
    const payload = token.split('.')[1];
    const padded = payload + '='.repeat((4 - payload.length % 4) % 4);
    const json = JSON.parse(Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    operatorId = json.operatorId || '';
    userInfo.id = operatorId;
  } catch (e) { /* ignore */ }

  let old = {};
  if (fs.existsSync(SESSION)) {
    try { old = JSON.parse(fs.readFileSync(SESSION, 'utf8')); } catch (e) { old = {}; }
  }
  const out = {
    apiAccessToken: token,
    userInfo: Object.assign({}, old.userInfo || {}, userInfo),
    operatorId: operatorId,
    capturedAt: new Date().toISOString(),
  };
  fs.writeFileSync(SESSION, JSON.stringify(out, null, 2), 'utf8');
  console.log('登录态已保存: ' + SESSION);
  console.log('  operatorId = ' + operatorId);
  console.log('  token 前 40 字符 = ' + token.slice(0, 40) + '...');

  // 同时把这份 token 备份到带时间戳的文件，方便回滚
  const backup = path.join(PROJECT, 'capture', 'session_' + Date.now() + '.json');
  try { fs.writeFileSync(backup, JSON.stringify(out, null, 2), 'utf8'); } catch (e) { /* ignore */ }
}

main();
