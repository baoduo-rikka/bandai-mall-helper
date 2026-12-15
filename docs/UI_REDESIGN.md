# 万代助手面板 UI 重设计 · 协作契约（2026-12-15）

目标：把 `panel/` 的「全站监控 + 预约/自动下单助手」重新设计成**一眼看懂状态、操作路径清晰**的桌面仪表盘。
当前痛点（来自用户截图）：
1. 看不出「我到底预约上没有」——`0 个预约` 只在右上角灰色小字；勾了「到价自动下单」但没选商品没点保存，界面没有任何督促。
2. 「上新 6 件」只闪一条 toast，列表里找不到新商品（`isNew` 只在实时 patch 时设置，刷新后丢失——后端已补 `addedAt`）。
3. 信息层级平：品牌、统计、预约工作台、筛选、表格混在一起，视觉噪音大。

## 视觉方向（可自由发挥，但满足以下要求）

- 深色专业仪表盘（保留现有暗色基调，但可以让层次更清晰、更有质感：渐变/玻璃/描边光/更克制的强调色都可以）。
- 顶部：品牌 + 运行状态；其下：**状态概览**（商品数/有货/缺货/促销/库存件数/刷新间隔）。
- 中段：**预约工作台**是视觉重心之一，状态必须显著：`未预约` 与 `已预约 N 件 · 自动下单 M 件` 要有强对比（例如状态条/胶囊/边框色）。
- 筛选工具栏紧凑一行（窄屏可换行）。
- 表格：可读性优先，固定行高 30px，斑马纹或细分割线，列对齐，表头吸顶（viewport 内滚动），行 hover 高亮。
- 底部：状态栏 + 告警 toast（右下/居中均可）。
- 纯本地资源：不引入 CDN/外部字体/网络图片；用系统字体、内联 SVG。
- 必须兼容 Edge 最新版（Chromium），目标窗口 1600×1000、1900×915，最低 1280×760。

## 文件归属（互不越界，避免冲突）

| 角色 | 可写文件 |
|---|---|
| ui-design | `panel/index.html`、`panel/style.css` |
| ui-logic | `panel/app.js`、`panel/desktop.js` |
| ui-verify | `tools/ui_qa.js`（新建）、`shots/ui_*.png`（只读 panel 与服务） |
| lead | `tools/mall_watch.js`、README、文档、最终集成 |

严禁修改别人归属的文件；发现需要对方配合，在 `docs/UI_NOTES.md` 追加一条并在回复里说明。

## DOM 契约（ui-design 必须全部保留，ui-logic 只可依赖这些）

### 1. 顶部
| ID | 说明 |
|---|---|
| `subline` | 快照/时间/模式文案（app.js 写 textContent） |
| `st-total` `st-stock` `st-out` `st-promo` `st-units` `st-rate` | 6 个统计数字 |
| `live`（内含 `i` 指示点 + `live-text`） | 连接状态 |
| `watch-state` `account-state` `btn-account-check` `btn-login-helper` `btn-notify` `btn-stop-collector` | 助手工具条按钮/状态 |

### 2. 预约工作台
| ID / 选择器 | 说明 |
|---|---|
| `reserve-product` | 搜索输入框（`input[type=search]`） |
| `product-suggestions` | 候选下拉容器（`.suggestion` 按钮，内含可任意） |
| `selected-product` | 已选商品提示（`<small>` 或 div） |
| `reserve-at` | `input[type=datetime-local]`，可留空=立即 |
| `reserve-max` | `input[type=number]` 最高券后应付 |
| `reserve-qty` | `input[type=number]` 数量，默认 1 |
| `reserve-auto` | `input[type=checkbox]` 到价自动下单 |
| `btn-save-preset` | 保存按钮 |
| `preset-count` | N 个预约 |
| `preset-list` | 预约卡片列表；卡片 `.preset-card`、`.preset-name`、`.preset-meta`、`.preset-countdown`（已提醒/倒计时）、按钮（隐藏等，类名 desktop.js 自定） |
| **`reserve-state`**（新增） | 预约状态横幅（文案由 ui-logic 填充：未预约 / 已预约 N 件·自动下单 M 件 / 未保存提醒） |

### 3. 筛选工具栏
`q`、`f-status`（select）、`f-min`、`f-max`、`f-time`（select）、`f-range`（span，内含 `f-from`、`f-to` 两个 date input）、
`f-pb`、`f-instk`、`f-promo`、`f-chg`、`f-new`（checkbox，位于 `<label class="chk">` 或等价结构，只要 `input#f-xxx` 存在即可）、
`btn-pause`、`btn-reset`、`hits`（`x / y` 命中数）。

### 4. 表格（app.js 虚拟滚动强依赖，结构/类名不可改）
- 表头：`.tablehead > .col[data-sort="id|name|orig|promo|stock|limit|tag|saleStart|chg"]`（顺序与列宽 class `c-id c-name c-price c-stock c-lim c-tag c-time c-chg` 与现有行一致）。
- 列表：`#viewport` > `#spacer-top` + `#rows` + `#spacer-bot`；`#empty`（空态）。
- 行：由 app.js 生成 `.row`，内部子元素 class 必须与表头列一一对应；
  **`.row { height: 30px; }`，`a`pp.js 里 `ROW_H = 30`，别改行高**；行内 `white-space: nowrap`、溢出错省略（名称列）。
- 表头必须 sticky 在滚动区顶部。

### 5. 底部
- `foot-left`（数据来源说明，文案由 ui-logic 改为「价格库存只读；勾选到价自动下单才创建待支付订单，不自动付款」）。
- `alerts`（app.js 写 toast）。

### 6. 脚本
`index.html` 末尾保持 `<script src="/app.js"></script>` 与 `<script src="/desktop.js"></script>`（顺序不变）。

## 行为契约（ui-logic 实现）

1. **上新可见**：
   - `normalize()` 增加 `addedAt = Number(o.addedAt) || 0`；`isNew = !!o.isNew || (addedAt > 0 && Date.now() - addedAt < 48 * 3600 * 1000)`。
   - 实时 patch 里已有行仍保持 `isNew = false` 的旧逻辑（除非 `addedAt` 在 48h 内且 o.isNew 显式为 false？——保留 `r.isNew = false` 不变，避免老行反复闪 NEW；只对快照与首次插入生效）。
   - `只看上新` 勾上后过滤 `r.isNew`。
   - 监听 `event === 'new-items'` 的 alert（带 `ids` 数组）：toast 文案显示 `上新 6 件 #8306 #…`，并在 toast 上提供「查看」按钮/整条可点击 → 勾上 `f-new`、清空搜索、`rebuild()`、滚动到顶。
   - 桌面通知（`desktop.js` 的 `mall-alert` 监听）对 `new-items` 派发一个普通 toast 级提醒即可（不响铃不用强提示）。
2. **预约状态一目了然**：
   - 维护 `#reserve-state`：
     - 无 presets：`尚未预约 —— ① 搜索并点选商品 ② 填「最高券后应付」（含运费） ③ 勾「到价自动下单」 ④ 点保存预约`
     - 有 presets：`已预约 N 件 · 关注扫描 M 件 · 自动下单 K 件`（M 取 `watch-state` 或本地 `watching !== false` 计数；K = autoOrder 且未 ordered 的数量），有已建单的显示 `· 待付款 X 件`
     - 用户勾了 `reserve-auto` 但还没保存（且表单里有已选商品/已填金额）：`尚未保存 —— 点右侧「保存预约」才会生效`（高亮警告色）。
   - 选中商品后自动滚动聚焦到 `reserve-max`；卡片按钮保留 自动下单:开/关、提醒开/关、停止关注、删除；已建单卡片显示 `待付款 #订单号`。
   - 卡片 `.preset-countdown` 文案契约保持不变（`已提醒` 等），`desktop_smoke.js` 依赖。
3. **表单校验与键盘**：
   - 输入框 ↑/↓ 选候选、Enter 选中、Esc 关闭；候选支持显示 ID/名称/价格/库存。
   - 保存校验逻辑保持：未选商品 → `先搜索并选择一个商品`；预约时间必须未来或留空；自动下单时最高应付必须 > 0；最多 10 个关注。
   - 保存成功后卡片短暂高亮 + 表单清空（保留原行为）。
4. **快捷键**：`Ctrl+K`/`/` 聚焦搜索（原有 Ctrl+K 保留）；空格暂停保留（输入框聚焦时不触发）。
5. **其他**：保留现有虚拟滚动（ROW_H=30、OVERSCAN、pool 复用、暂停缓冲、滚动不打断 rebuild 逻辑）；不要重写数据层。
6. UI 文案统一简体中文；`index.html` `<title>` 保留「万代微商城」。

## 服务与验证

- 采集服务：`http://127.0.0.1:8977`（重启后生效：`node tools/mall_watch.js --port=8977`，由 lead 负责重启）。
- 截图工具：`node tools/shot.js http://127.0.0.1:8977/ shots/ui_check.png 2500 1600 1000`（无头 Edge，支持第 6 参数 `--eval=...`）。
- 现有 smoke 必须继续通过：
  - `node tools/desktop_smoke.js`（需 SMOKE_BASE 指向隔离服务，见 `tools/watch_api_smoke.js` 用法）
  - `node tools/watch_api_smoke.js`
  - `node --check panel/app.js`、`node --check panel/desktop.js`
- ui-verify 交付 `tools/ui_qa.js`：
  1. 拉起隔离 `--serve-only`（参考 `tools/watch_api_smoke.js` 的 8979 端口/临时文件做法）；
  2. 用无头 Edge（参考 `tools/shot.js`）在 1600×1000 与 1280×760 截图并跑断言：
     - 所有契约 ID 存在；`#viewport` 可滚动且虚拟行高 = 30px；`#rows .row` 数量 < 200（虚拟化未退化）；
     - 搜索「黄」→ 命中数 > 0；勾选 `只看上新` 在构造 `addedAt=now` 的模拟数据里能看到 NEW 徽标（可通过 `--eval` 注入或直接调 `normalize` 不可行时，用真实快照 + 把某条快照数据 `addedAt: Date.now()` 后 `EventSource` 不可注入…可退而在 JS 里检查 `SSE` 快照字段 `addedAt` 存在且行 `.tnew` 出现于特定 id）；
     - `desktop_smoke` 流程仍通过（预约保存→倒计时→已提醒）；`#reserve-state` 在保存后包含「已预约」；
     - 页面无 console error；无横向溢出（`document.documentElement.scrollWidth <= innerWidth`）。
  3. 输出 JSON 摘要 + 打印 `PASS/FAIL`，退出码 0/1。

## 协作步骤

1. ui-design 与 ui-logic 同时开工（对着本契约），各自 `node --check`。
2. 完成后 lead 重启采集服务、跑 screenshot + 现有 smoke。
3. ui-verify 基于最终文件跑 `tools/ui_qa.js`，输出截图与问题清单。
4. 由 lead 或对应 owner 修复，直到 `ui_qa.js` 全 PASS 且截图目视通过。
