#!/usr/bin/env node
/** 验证 capture/session.json 中的登录态是否有效 */
'use strict';
const path = require('path');
process.env.HARNESS_QUIET = '1';
const apiClient = require('./harness/api_client');

async function main() {
  const apis = apiClient.setup({log: []});
  try {
    const info = await apis.member.getMyInfo({});
    console.log('✅ 登录态有效。memberId=' + (info && (info.id || info.memberId)));
    process.exit(0);
  } catch (e) {
    console.error('❌ 登录态无效或已过期: ' + String(e && e.message || e));
    process.exit(3);
  }
}

main();
