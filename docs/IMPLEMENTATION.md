# 实现逻辑与兼容说明

本文记录两个豆包签到插件的实现逻辑、与 Antumi 插件宿主的对应关系、与本地已有实现的衔接方式，以及需要避开的硬编码和兼容边界。实现时以本文为准。

## 1. 本地已有实现位置

Antumi 主仓库（分支 `feat/doubao-checkin` / `fix/doubao-checkin-app-launch` 的历史提交）里有已经验证过的实现，可作为插件移植的参考，但**不能直接依赖主仓库的私有模块**：

| 本地实现 | 位置 | 可复用的逻辑 | 插件里必须调整的地方 |
| --- | --- | --- | --- |
| 豆包 CLI 登录态读取、DPAPI 解密、Cookie 解析 | `packages/core/src/agents/doubao/doubao-auth.ts`（当前主线及 `3faf8ff0`） | `doubao_cli/doubao-cli-pc-login` 路径规则、`DCSW1` 前缀、`.NET ProtectedData::Unprotect` 调用方式、`device` / `session` 二进制字段解析、`account` 中读取 `user_id` | 插件环境只有 `PATH` + `env` 白名单 + `ELECTRON_RUN_AS_NODE`；PowerShell 路径从 `SYSTEMROOT` 获取；每次调用新进程，不能依赖跨调用缓存 |
| 只读请求参数/请求头、额度解析 | `packages/core/src/agents/doubao/doubao-api.ts`、`doubao-usage.ts` | 静态协议参数、CLI 设备号、Cookie 请求头、`quota/summary` 解析 | 增加 `subject: user_id`；Windows 以外返回不可用；不写死版本号 |
| 桌面端协议版本动态读取 | `packages/core/src/agents/doubao/doubao-client-versions.ts` | 读 `manifest.json` 的 `version`，从最新 `saman_frontend_*.log` 请求参数读取 `runtime_version` / `pc_version` | 去掉任何兜底版本常量；插件中按文件 mtime 可选缓存到 `dataDir`，不缓存到内存跨调用 |
| 只读签到状态（`launch → v3/detail`） | `packages/core/src/agents/doubao/doubao-checkin.ts`（收窄后的版本） | 请求格式、任务字段解析、`daily_signin`、`checked_in_today`、`continuous_days`、`last_checkin_date`、`reward.reward_amount` | 不写死 `DEFAULT_GROUP`；活动组为空或没有 `daily_signin` 时返回 `inactive`；映射为插件 `PluginCheckinInspection` |
| 完整纯协议签到流程 | git 提交 `88ca6f37` 的 `packages/core/src/agents/doubao/doubao-checkin.ts`、`doubao-desktop.ts`、`doubao-signer.ts` | 桌面端设备参数动态读取、`biz.pak` DataPack v5 提取 `bdms.js`、`a_bogus` 签名、`landing/get → landing/report → landing/checkin` 流程、`x-ms-token` 转发、结果回查 | 去掉 `doubao-checkin-state.json` 当日熔断（交给宿主）、去掉 `DEFAULT_GROUP`、去掉 `pc_version 2.40.20` / Chromium `147` / `1.0.1.20-alpha.08` 等写死值、签名子进程里的屏幕分辨率/核心数/内存/UA 等指纹参数改为运行时实际值 |
| 客户端打开与真实窗口显示 | `packages/desktop/src/main/checkin-app.ts`（`a4201e0c` 等） | 从注册表 Scheme 命令解析可执行文件、`spawn` 直启、`?` 启动后通过 PowerShell EnumWindows + `ShowWindow(9)` 恢复/显示主窗口 | 把 OS 调用搬进插件后台（PowerShell 子进程），不依赖 Electron main 或 IPC |
| 客户端真实点击原型 | 主仓库 worktree 的 `stash@{0}`（`wip: doubao auto check-in click`）里的 `packages/desktop/src/main/doubao-checkin-automation.ts` 与 `AccountCheckin.tsx` 流程 | 启动参数 `--force-renderer-accessibility`、UI Automation 查找「立即签到」按钮、DPI 感知、真实鼠标点击、轮询只读状态确认、PowerShell `Stop-Process` 完全退出所有 `Doubao.exe` | 插件 `claim` 里自己实现完整流程（55 秒内）；去掉插件宿主已负责的 UI/轮询展示；补上 preflight 与清理 |

## 2. 插件与宿主的能力对应

两个插件都只声明：

```json
"contributes": {
  "quotas": [{ "id": "doubao", "title": "豆包额度" }],
  "checkins": [{ "id": "daily", "target": { "quota": "doubao" }, "timeZone": "Asia/Shanghai" }]
}
```

宿主（Antumi core + desktop）负责：

- 在底栏状态栏和「设置 → 额度」渲染额度卡片、启用签到确认和「签到」按钮；
- 每 15 分钟刷新额度（及启用/更新/设置变化/手动刷新时）；
- 用户启用签到后，才调用 `inspect`；用户点「签到」才调用 `claim`；
- 记录 `subject` 与日期，把每次 `claim` 尝试先写盘；同一账号当天失败/不确定/成功后都不再提交，只重新 `inspect`；
- 每天结束前两分钟、服务日与本地日期不一致时不提交；
- `claim` 返回后自动再 `inspect`，只有 `done` 才算签到成功并刷新余额。

插件不重复实现上述任何一项。

## 3. 公共模块实现逻辑（两个插件共用 `shared/`）

插件包只打包自己的入口与依赖，不能导入 Antumi core；公共逻辑以源码形式通过相对路径共享并在各自 esbuild 构建时打入各自的 `main.mjs`。当前实现：`shared/doubao-errors.ts`、`doubao-time.ts`、`doubao-auth.ts`、`doubao-api.ts`、`doubao-client-versions.ts`、`doubao-status.ts`、`doubao-quota.ts`。

### 3.1 登录态读取（`doubao-cli-session`）

- 只在 `process.platform === 'win32'` 运行；其他平台返回不可用。
- 登录目录：`pluginLocalAppData(env)/doubao_cli/doubao-cli-pc-login`（`pluginLocalAppData` 优先读 `LOCALAPPDATA`，再按 `USERPROFILE/AppData/Local` 推导）。
- 读取 `account`（JSON，取 `user_id`）定位 `<user_id>/session`；找不到时按目录扫描唯一数字目录；没有有效目录则视为未登录。
- `device` 与 `session` 文件均为 `DCSW1` + DPAPI 密文：
  - 在内存读取原始文件内容；
  - 通过 `child_process.execFile` 启动：
    `%SYSTEMROOT%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -Command <内联脚本>`（PowerShell 路径由 `windowsSystemExe` 从 `SYSTEMROOT`/`SystemRoot`/`WINDIR` 解析）；
  - 密文与熵用 JSON 从 **stdin** 传入，脚本用 `.NET ProtectedData::Unprotect`（`CurrentUser` scope）解密后只往 stdout 输出 base64 明文；
  - 设置超时（约 10 秒）、限制输出大小、错误不输出密文或 Cookie；
  - 两次解密：`device`（固定 entropy）→ 解析 `device_id`；`session`（entropy 含 `device_id`/`user_id`）→ 解析 Cookie（`sessionid` / `sessionid_ss` 等）。
- 明文只保存在本次调用内存；不写入文件、不控制台输出、不放错误消息。
- 返回 `{ userId, deviceId, cookies, cookieHeader, sessionToken }`，不缓存跨调用。
- 可选优化：一次 `inspect` / `claim` 内复用已解密结果；不要写 `device`/`session` 或任何 CLI 文件。

### 3.2 只读请求上下文（`doubao-api`）

- `DOUBAO_ORIGIN = 'https://www.doubao.com'`，`DOUBAO_AID = '582478'`。
- 静态协议参数（`version_code`、`language`、`device_platform`、`aid`、`os`、`real_aid`、`pkg_type`、`region`、`sys_region`、`samantha_web`、`web_platform`、`use-olympus-account`、`runtime`、`client_platform`、`channel`）与原实现一致；这些是接口协议常量，不是环境路径/版本/设备号。
- `device_id` 只用 CLI 登录态里解析出的真实设备号；不存在时直接失败，不编造兜底值。
- 请求头：`Cookie: session.cookieHeader`、`User-Agent: Mozilla/5.0`（纯协议写请求使用动态桌面端 UA，见 4.3）、`Referer`、`Accept`、`Accept-Language`、`Content-Type`、`Agw-Js-Conv: str`（实测余额与只读状态接口用这些即可，不需要伪造完整浏览器头）。
- 请求都带 `AbortSignal.timeout(...)` 并监听宿主传入的 `signal`。

### 3.3 客户端协议版本（`doubao-client-versions`）

- 桌面端目录（Windows）：
  - manifest：`%LOCALAPPDATA%\Doubao\Application\app\manifest.json`
  - 前端日志：`%LOCALAPPDATA%\Doubao\User Data\sdk_storage\log\saman_frontend_*.log`
- `pc_version`：manifest 的 `version`（校验 `\d+(\.\d+)+`）；读不到时从最新日志请求参数 `pc_version` 取。
- `runtime_version`：从最新（按 mtime 倒序最多 3 个）日志尾部（最多约 512 KiB）的请求查询串里匹配 `[?&]runtime_version=<版本字符串>`。
- **没有任何默认版本常量**。拿不到版本信息时：
  - 余额仍可只读（只依赖 CLI 设备号）；
  - 只读签到状态无法查询 → `inspect` 返回 `needs_action`（提示安装并打开一次豆包桌面端）；
  - 纯协议 `claim` 需要版本和设备参数 → 返回 `failed` 且不发送任何请求。

### 3.4 只读签到状态（`doubao-status`）

1. `POST /alice/user/launch`，body `{ "aid": "582478" }`，取 `data.ug_campaign_info.campaign_group_code`。
   - 如果返回空或不含活动组：**当前没有活动**（`inactive`），不回落写死的 `pc_incentive_task_mvp_v3`。
2. `POST /alice/ug/campaign/v3/detail/`，body `{ "campaign_group_code": group }`。
   - 解析 `data.tasks`，找 `campaign_code === 'daily_signin'`；
   - 读 `daily_checkin.checked_in_today`、`continuous_days`、`last_checkin_date`、`reward.reward_amount`；
   - 没有 `daily_signin` 任务、`daily_checkin` 缺失或 `checked_in_today` 不是布尔值 → 视为活动未开放/已结束（`inactive`），不抛通用错误；
3. 错误区分：
   - HTTP 401/403 或业务码 `10003/100001/100005/710010101` → 登录失效（需要用户重新 `doubao login`）；
   - 其他 HTTP/网络/解析错误 → 查询失败（`inspect` 返回 `unknown`，消息不包含响应正文）。

#### 关键词变化容错

- 活动组始终使用 `launch` 返回的值，不写死活动组名。
- 任务优先匹配 `campaign_code = daily_signin`；文案或任务标识变化时，按结构识别带布尔签到状态（`checked_in_today`/`checked_in`/`is_checked_in` 等）的任务块，兼容 `daily_checkin` 包装键改名。
- 活动存在但任务字段无法识别时返回 `invalid`（宿主显示 `unknown`/“没查到状态”），不误报“无活动”；领取后的响应若形状变化且无法判断是否成功，返回 `unconfirmed` 让宿主复查，不误报失败。

### 3.5 额度（`quotas.doubao`）

1. 检查 Windows 与 CLI 登录态；没有登录时抛出 `PluginError`（用户可读提示，不带 Cookie）。
2. `POST /alice/commerce/sale/subscription/quota/summary/`，使用 CLI 设备号 + Cookie；解析 `quota_remaining_amount`、`current_subscription.display.short_name/product_name`。
3. 返回：
   ```ts
   { subject: session.userId, plan, wallet: { balance } }
   ```
   `subject` 必须是 CLI 登录态的真实 `user_id`（不能写死 `default`、不能是邮箱）；宿主用它在签到前核对当前账号。
4. 登录失效（401/403 或业务码）→ 抛出 `PluginError` 提示重新 `doubao login`；非 Windows → 抛出不可用提示（宿主显示刷新失败，不影响对话）。

> 部分账号（如企业/组织账号或没有余额的账号）的 `quota/summary` 会返回 `code: 0` 和套餐名，但不带 `quota_remaining_amount` 字段。按维护者评审建议，这种情况不再按余额 `0` 返回，而是抛出读取失败，避免用户把“没返回余额”误解为余额为 0。

## 4. `checkins.daily` 实现逻辑

### 4.1 `inspect`（只读，≤28 秒）

返回 `PluginCheckinInspection`：

| 情况 | 返回 |
| --- | --- |
| 非 Windows、CLI 未登录、登录失效、缺少桌面端版本信息 | `{ state: 'needs_action', message: '...' }`（提示检查系统/运行 `doubao login`/安装并打开豆包桌面端） |
| 点击版：未 `done` 且注册表找不到豆包可执行文件 | `{ state: 'needs_action', message: '请先在这台电脑上安装豆包桌面端' }` |
| 点击版：未 `done` 且豆包进程正在运行（无论是否带辅助访问参数） | `{ state: 'needs_action', message: '请先完全退出正在运行的豆包桌面端，再点签到' }` |
| 点击版：无法列出豆包进程 | `{ state: 'unknown', message: '...' }` |
| 网络/接口错误无法判断 | `{ state: 'unknown', message: '暂时查不到豆包签到状态' }` |
| 接口正常返回且 `checked_in_today === true` | `{ state: 'done', subject: userId, serviceDay, streakDays }` |
| 接口正常返回且 `checked_in_today === false` | `{ state: 'available', subject: userId, serviceDay, streakDays }` |
| `launch` 活动组为空或 `detail` 没有 `daily_signin` 任务（含活动到期） | `{ state: 'inactive' }`（不带 subject；`available`/`done` 才需要 subject） |

- `serviceDay` 使用豆包按 `Asia/Shanghai` 计算的服务日：`done` 优先用 `last_checkin_date`（服务给出的实际日期），否则用当前上海日期；`available` 用当前上海日期。格式 `YYYY-MM-DD`。
- 不得有任何副作用：只 GET 类 POST 查询 `launch` / `v3/detail`，不点按钮、不发写请求。
- 点击版额外做只读 preflight（避免浪费当日尝试）：仅当状态为 `available` 时，才检查注册表可执行文件与正在运行的豆包进程；只要发现任何豆包主进程正在运行（无论是否带 `--force-renderer-accessibility`），就返回 `needs_action`，提示用户先完全退出豆包桌面端后再试，避免插件介入或关闭用户正在使用的豆包。`done`/`inactive` 不检查桌面端，`inspect` 不启动/不关闭豆包。

### 4.2 `claim` 公共前置检查（≤55 秒）

宿主在调用 `claim` 前已经记录了今日尝试；**一旦进入 `claim`，当天不会因为失败而允许重试**，所以：

1. 重新读取当前 CLI 登录态；核对 `current.userId === expectedSubject` 且当前上海服务日 === `expectedDay`；不一致立即返回 `{ state: 'failed', subject: current.userId, message: '账号或日期已变化，未提交' }`，不提交任何东西。
2. 再查一次只读状态：
   - 已 `done` → 返回 `{ state: 'done', subject, serviceDay, streakDays }`，不提交；
   - 没有活动（`inactive`）→ 返回 `{ state: 'inactive' }`，不提交；
   - 查询失败 → 返回 `{ state: 'failed', subject, message: '未能确认签到状态，未提交' }`（宁可不提交）。
3. 超时/取消：所有网络请求与子进程都传入 `signal`（或绑定 `AbortController`）；`signal` 触发时终止 PowerShell/子进程；如果已经提交或已经点击，返回 `unconfirmed`（不确定，交给宿主当天锁定+复查）。当前点击版等待确认循环发现 `signal.aborted` 时返回 `null`，最终映射为 `unconfirmed`。

### 4.3 纯协议版 `claim`

需要额外读取豆包桌面端（签名 SDK 与设备参数）：

1. 动态读取桌面端：
   - `manifest.json` → `pc_version`；`Last Version` → Chromium 版本；`Local State` / 日志请求参数 → `web_id`、`tea_uuid`、`device_id`、`fp`、`pc_version`、`runtime_version`、`chromium_version` 等；
   - 从 `biz.pak`（Chromium DataPack v5，entry id=1 是 JSON 清单）中只读提取 `stable/*/bdms.js`（按 semver 取最新，不写死偏好版本）；
   - 任何必需参数缺失 → 返回 `failed` 并说明未提交，不编造设备号/版本。
2. 生成签名：在独立短生命周期 Node 子进程（`process.execPath` + `ELECTRON_RUN_AS_NODE=1`，通过 `-e` 传入引导脚本，URL 与 SDK 源码经 stdin JSON 传入，stdout 只返回签名后的 URL，超时 15 秒）里执行 `bdms.js`，不在插件主进程直接 `eval`。子进程里的浏览器环境参数由 `plugins/doubao-checkin-protocol/src/fingerprint.ts` 从当前机器读取：屏幕宽高用 PowerShell `System.Windows.Forms.Screen::PrimaryScreen.Bounds`（失败时回退 `Win32_VideoController`），硬件并发数用 `os.cpus().length`，内存用 `os.totalmem()`，语言用 `Intl.DateTimeFormat().resolvedOptions().locale`，uptime 用 `process.uptime()`；UA 主版本来自桌面端 `Last Version`，不写死 `1707×1030`、`8`、`147` 等旧常量。拿不到显示环境指纹时 `claim` 返回 `failed` 且说明未提交，不编造值。
3. 请求顺序（与原实现一致）：
   - `POST /alice/ug/campaign/landing/get`（`scene = group`）读取 `landing_cards` 中 `daily_signin` 的 `card_id`/`button_id`；
   - `POST /alice/ug/campaign/landing/report`（`event_type: 'user_operate'`、`biz_event_name: 'check_in'`、`card_event`；带签名）——原实现为 best-effort，失败不阻塞签到；如审核/规范不接受伪造点击埋点，可优先评估是否可省略该步（需真实账号验证服务端是否接受）；
   - `POST /alice/ug/campaign/landing/checkin`，body `{ "scene": group }`，带 `msToken`、`a_bogus` 签名，**最多一次**；请求失败/网络异常/响应无法判断 → `unconfirmed`，不重试；
   - 成功后用只读 `v3/detail` 回查；确认 `checked_in_today === true` 后返回：
     ```ts
     {
       state: 'claimed',
       subject: userId,
       serviceDay: detail.last_checkin_date, // 服务返回的实际入账日期；没有就省略，不用提交前的日期填
       streakDays: detail.continuous_days,
       reward: { amount: 200, unit: '积分' } // 只有服务返回 reward_amount 时才带
     }
     ```
   - 服务明确拒绝/登录失效 → `failed`（未提交或服务明确拒绝）；业务码如 `710010702` 表示已消耗或风险拒绝 → 返回 `failed`/`unconfirmed` 需谨慎，规则见下。
4. 宿主层面已经保证同日不重试，因此插件不再读写任何本地熔断文件（旧 `~/.antumi/doubao-checkin-state.json` 逻辑删除）。

### 4.3.1 风险提示

纯协议版不启动客户端，而是模拟豆包客户端环境生成签名、上报一次签到点击，并在本机独立 Node 子进程中运行豆包客户端自带的签名代码（从 `biz.pak` 只读提取的 `bdms.js`）生成 `a_bogus`，再直接调用豆包非公开接口。这属于非官方客户端路径的自动化方式：豆包接口或客户端更新后可能失效；可能触发平台风控，导致签到失败或账号受限。该风险无法由插件单方面消除，已在插件 manifest 描述、README 中明确提示（中英文描述开头即写 Windows 与风险，英文控制在 400 字符内避免市场截断），并声明 `access.processes` 包含 `node.exe`；用户可优先选择模拟点击版或手动签到。

### 4.4 启动客户端 + 真实点击版 `claim`

1. 前置核对同 4.2；并确认桌面端状态：
   - 读取注册表 `HKCR/HKCU/HKLM\<scheme>\shell\open\command`（`scheme = doubaoapp`）解析豆包可执行文件路径并检查文件存在；找不到 → `failed`（未点击）。
   - 只要发现任何豆包主进程正在运行（无论是否带辅助访问参数）：返回 `failed` 并提示先完全退出豆包，不介入用户正在使用的实例；脚本启动前也会再检查一次，竞态时返回 `already-running`。
- 无法列出进程 → `failed`，未提交。
2. 锁屏与环境检查：PowerShell 脚本通过 `OpenInputDesktop` + 桌面名是否为 `Default` 判断当前桌面是否锁定；锁屏时返回 `desktop-locked`，不启动、不点击；定时自动签到遇到锁屏不会记失败或暂停（见 4.4.1）。
3. 启动：确认没有正在运行的豆包后，PowerShell `Start-Process` 用 `--force-renderer-accessibility` 启动本次由插件发起的豆包，并记录主进程 PID；不会复用或关闭用户启动的豆包。
4. 等待窗口与点击：PowerShell 内联脚本（`powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command <脚本字符串>`，插件包不能带 `.ps1` 文件）：
   - `SetProcessDpiAwarenessContext(-4)` 保证坐标与 DPI 对齐；
   - `EnumWindows` 找该进程最大的 `Chrome_WidgetWin_1` 主窗口，`ShowWindow(SW_RESTORE)` 恢复隐藏/最小化窗口，临时置顶 + `SetForegroundWindow`（会短暂置顶并把鼠标移到签到按钮，设置说明已告知用户）；
   - 用 `UIAutomationClient` 遍历主窗口控件，仅接受 `ControlType.Button` 且名称完全匹配收紧后的签到文案（`立即签到`、`去签到`、`签到`、`今日签到`、`每日签到`，以及后接「领/得/赢/抽…」短文案；显式排除 `已签到`、`补签`、`签到提醒`、`签到日历`、`签到记录`、`签到规则`、`连续签到` 等），避免匹配历史对话标题；已签到时脚本返回 `already-checked-in`，文案变化找不到时返回 `button-not-found`，不盲点；
   - 点击前用窗口矩形与 `WindowFromPoint` + `GetAncestor(GA_ROOT)` 校验按钮中心点确实属于该豆包主窗口（且未被其他窗口遮挡），否则跳过该候选；
   - 脚本内轮询窗口/按钮直到超时；点击前 `SetCursorPos` 到按钮中心，`mouse_event(LEFTDOWN/UP)` 完成一次真实鼠标点击，点击后恢复原鼠标位置、取消置顶；
   - 脚本返回结果：`desktop-locked` / `already-running` / `app-missing` / `accessibility-unavailable` / `launch-timeout` / `window-timeout` / `button-not-found` / `click-failed` → 明确未点击；`automation-failed`（脚本异常等无法确认是否点击）→ `unconfirmed`；`already-checked-in` → 轮询只读状态确认，确认 `checked_in_today === true` 返回 `done`，否则 `unconfirmed`；脚本结果同时返回本次启动的主进程 PID 列表 `launchedPids`；
   - 正常点击后轮询只读状态（最多 12 次：首次等 700ms，其后每次 1200ms，每次状态请求超时 8 秒）直到 `checked_in_today === true`；
   - 只关闭本次由插件启动的豆包：PowerShell 根据 `launchedPids` 找出这些主进程及其子孙进程（`ParentProcessId` 关系）并 `Stop-Process`，最多等待约 5 秒；不结束其他 `Doubao.exe`；关闭失败不改变已确认的签到结果；无论成功、失败、已签到或结果未确认，只要脚本已启动豆包，都会尝试关闭本次启动的实例，避免残留窗口；
   - 确认超时或取消 → `unconfirmed`（不重试，交给宿主当天锁定与复查）。
5. 返回结果同 4.3 的完成格式（`serviceDay` 取回查的 `last_checkin_date`，`streakDays` 取 `continuous_days`，`reward` 有则带）。

### 4.4.1 定时自动签到（两个版本共用一套触发与状态）

- 复用 Antumi 的 `contributes.schedules`（SDK 0.10+）作为触发源，不写 Windows 计划任务、不留常驻进程；Antumi 停用插件或「停用所有插件」后不再触发。
- 设置项 `autoCheckin` 默认 `false`，必须用户在插件设置里手动打开；关闭时 schedule 处理函数立即返回，不读写状态、不请求网络、不操作桌面/提交。
- 默认时间窗口为本地时间 **13:30–15:30**：manifest 声明 5 个候选点（13:30/14:00/14:30/15:00/15:30），每天第一次触发时用系统随机数在五个点中选一个当天目标（写入插件 `dataDir/auto-checkin.json`），到达目标点后等待 0–8 秒随机抖动再执行；如果目标点执行被跳过（如豆包正在普通使用），同窗口后续触发点可继续尝试。
- 错过 13:30–15:30 窗口时：按维护者评审建议减少补签次数，manifest 声明 15:40、16:00–23:00 每小时整点、23:55 三个补签触发点；当天第一个补签触发点会立即执行（不加延迟），同一天已记录完成/尝试后后续触发点直接返回；每次唤醒约 15 次/天（原为 56 次）。
- 兼容与保护：使用本地时间与本地日期记录当天状态；状态放在 Antumi 分配的每用户 `dataDir`，不写用户目录其他位置；**每次定时触发先读取本地 `auto-checkin.json`**：只要存在 `paused`（任意日期）或当天已有 `result`（含 done/inactive/failed/attempted），就在解密 CLI 登录态前直接返回，不再每次唤醒都执行 DPAPI；同账号当天只尝试一次（点击前先落盘 `attempted`，异常或结果不确定也不重试）；先只读查询状态，已签到/无活动只记录结果不点击；任何豆包进程正在运行（包括带辅助访问参数）、找不到客户端或版本信息时跳过，不打扰用户；点击版锁屏时跳过并保留当天未尝试状态，供后续定时重试；触发次数受每天一次实际签到限制。
- 限制：Antumi schedule 声明是静态的，无法随设置关闭移除，所以插件启用且 Antumi 运行时，即使自动签到关闭，宿主也会按上述时间点唤醒插件进程检查并立即返回；仍只在运行时生效，不补历史天。模拟点击版在点击前保存 attempted 状态并复用点击确认流程；纯协议版先解析桌面端签名配置和指纹，再调用一次协议提交，按提交结果记录 done/inactive/unconfirmed/failed。两个版本同样默认关闭、每天最多一次真正尝试。

#### 失败暂停与恢复

- 共享状态 `auto-checkin.json` 增加可选 `paused: { at, reason, code? }`；只要存在 `paused`，后续每天所有定时/补签触发在读取状态后立即返回，不再查询或操作。
- 真正尝试后的非登录明确失败会写入 `paused` 并通过 `host.call('notify', ...)` 发系统通知说明原因（为避免反复尝试消耗当天领取资格或触发风控）；通知失败不影响暂停状态。模拟点击版的失败包括点击错误、异常和点击后无法确认；协议版包括签名/请求/服务拒绝与结果未确认。
- 登录过期（`auth-expired`）不暂停，只停止当天尝试；缺少客户端/版本/配置、豆包正在正常使用、网络查询失败等未真正尝试的跳过也不暂停。
- 新增命令 `reset-auto-checkin`（「重置定时自动签到」），清除 `paused` 后下一次可执行的定时重新尝试；不会删除当天已有的失败记录。
- manifest 新增 `access.antumi: notify` 权限用于暂停通知，并新增命令声明。
- Antumi 没有应用启动事件、schedules 也不支持一次性延迟，因此“启动 Antumi 后几分钟内精确触发一次”无法纯插件实现；按维护者建议当前改为 13:30–15:30 随机 + 15:40 + 16:00–23:00 每小时检查 + 23:55 的补签。

## 5. 兼容方式与边界

### 5.1 Antumi / 插件宿主兼容

- 最低宿主：Antumi `0.23.4-beta.3`（`PLUGIN_CHECKINS_SINCE`），SDK `0.18.0`；`engines.antumi: ">=0.23.4-beta.3 <1.0.0"`。更早版本无法安装（防止 manifest 中 `checkins` 被静默丢弃）。
- 插件包内 vendored SDK：`vendor/antumi-plugin-sdk-0.18.0.tgz`（由本地主仓库 `packages/plugin-sdk` 打包），当前不依赖 npm 已发布版本；SDK 正式发布后可改为 `^0.18.0`。
- 插件只声明 `contributes.quotas` + `contributes.checkins`，不依赖 `pages`/`views`/`schedules` 等可选能力；旧版插件宿主（不支持 checkins）不会安装此包。
- 插件状态：无跨调用内存；仅暂停通知使用 `host.call('notify', ...)`；失败消息通过 `PluginError` 或 `message` 字段给用户，不输出 Cookie/Token/响应正文。纯协议版在 `access.processes` 中声明 `node.exe` 以匹配签名子进程。
- 同一插件更新或设置变化时，宿主按规则要求用户重新启用签到；更新保持 `subject`（`user_id`）稳定即可继续识别账号。
- 插件展示位置只有桌面端底栏/「设置 → 额度」；手机端不显示，不额外提供页面。
- **不重复**：不修改任何原生账号卡片/额度读取逻辑（主仓库已有）；不自行做当日熔断或跨日检查；不实现登录 UI。

### 5.2 平台兼容

- 仅支持 **Windows**（`process.platform === 'win32'`）：
  - 非 Windows 上 `quotas.doubao` 抛不可用错误；`inspect` 返回 `needs_action`/`unknown` 提示仅支持 Windows；`claim` 返回 `failed`。
- 插件后台运行在 **core 所在机器**：
  - 点击版必须要求 core 在本机 Windows 且用户处于交互式桌面会话（远程 SSH/Linux/macOS 后端无法打开用户面前的豆包）；
  - 纯协议版需要本机存在豆包 CLI 登录文件；读取桌面端 SDK/参数还要求本机安装过豆包桌面端（仅余额可不需要桌面端）。
- 豆包桌面端版本变化：
  - `manifest.json` / 日志读取失败 → 状态不可用（`needs_action`），不发写请求；
  - `biz.pak` DataPack v5 结构变化 → 找不到 `bdms.js` 则 `failed`，不退回其他签名实现；
  - 按钮文案/界面变化 → 点击版找不到按钮返回 `failed`，不盲点。
- 豆包签到活动预计到 2026-12-31：
  - **不写死日期**；活动组为空 / 无 `daily_signin` 任务自动 `inactive`；活动若延期或更换活动组，跟随 `launch` 返回值动态变化。

### 5.3 权限与打包兼容

- manifest `env` 只能用大写变量名：`LOCALAPPDATA`、`USERPROFILE`、`APPDATA`、`SYSTEMROOT`（Windows 上 `process.env` 大小写不敏感；读取时用 `env.SYSTEMROOT ?? env.SystemRoot` 兼容）。
- 插件包限制：不能放 `.ps1` 或原生二进制；PowerShell 脚本只能内联字符串；文件只能是允许扩展名；依赖全部打进 `main.mjs`。
- `access.files` 只读 CLI 登录目录和桌面端目录；`access.network` 只列 `https://www.doubao.com`；`access.processes` 列实际调用的程序；不声明 `access.antumi` 范围（空数组）。
- 市场扫描注意：
  - 纯协议版签名子进程用 `(0, eval)(String(input.sdkSource))` 执行从本机 `biz.pak` 提取的官方 `bdms.js`；市场静态扫描仍可能拦截动态执行，当前按维护者同意的插件方案先本地分发/测试，若上架被拒再调整分发方式。
  - 点击版不涉及签名和风控绕过，主要扫描点是内联 PowerShell、`child_process` 调用与注册表读取，manifest 已如实列出 `processes`（`powershell.exe`、`reg.exe`、`Doubao.exe`）和 `files`。
  - 点击版启动前通过 `reg.exe` 读取 `HKCR/HKCU/HKLM\doubaoapp\shell\open\command`；纯协议版自定义安装目录也通过同一注册表项定位 `biz.pak`。

## 6. 测试与验收计划

### 单元测试（不依赖真实账号）

- 登录态解析：4 字节对齐的 `device` / `session` 二进制、`DCSW1` 校验、Cookie 解析、DPAPI 调用注入 mock。
- 动态版本读取：manifest 版本、日志尾部正则、无日志/无 manifest 时返回 null，不回落常量。
- 只读状态解析：`checked_in_today` true/false、`continuous_days`、回报 reward、`last_checkin_date`、空活动组、缺少 `daily_signin` → `inactive`、登录失效码、HTTP 错误。
- 额度解析：`quota_remaining_amount`（含逗号）、订阅名、`subject` 为 `user_id`。
- 插件 handler 使用 `@antumi/plugin-sdk/testing` 的 `testPlugin`：`quota('doubao')`、`inspectCheckin('daily')`、`claimCheckin('daily', { expectedSubject, expectedDay })`；验证 `expectedSubject`/`expectedDay` 不匹配时不提交、已 `done` 不提交、`unconfirmed` 不重试。
- 点击版 PowerShell 自动化脚本：对脚本字符串做语法/参数检查；注册表路径解析测试（HKCR/HKCU/HKLM、引号/无引号/REG_EXPAND_SZ、失效路径）；按钮匹配与结果映射的纯函数测试。
- 构建：`npm run check` 验证 manifest（含 `checkinEnginesReady`）、typecheck、测试和 ZIP 打包。

### 集成/手动验证（Windows 实机）

- 使用 Antumi 隔离目录（`ANTUMI_HOME=~/.antumi-demo`）安装 `dist/plugin/*.zip` 或开发模式目录；
- 在「设置 → 额度」确认豆包额度卡片、启用签到、点击签到、成功后余额刷新、当日不可重复提交；
- 验证活动结束模拟（fixture 空活动组/无 `daily_signin`）时显示无活动且不报错；
- 点击版验证：未运行豆包时启动并弹出主窗口、UIA 找到按钮、真实点击、确认后只关闭本次启动的豆包进程树；豆包已运行（无论是否带辅助访问参数）时 `inspect` 返回 `needs_action`；锁屏跳过且不暂停；关闭失败/超时的清理。

## 7. 实现与验证状态

1. 已完成：共享模块（`shared/`）与两个插件的 `quotas.doubao`、`checkins.daily.inspect`、`checkins.daily.claim`。
2. 已完成：纯协议版桌面端参数、`biz.pak` 提取、动态指纹、签名子进程与 `landing/get → report（best-effort）→ checkin` 写链路。
3. 已完成：点击版注册表定位、PowerShell UI Automation 点击、只读状态确认与完全退出进程。
4. 已完成：单元测试与 `npm run check` 打包（纯协议 37 项、点击 31 项测试通过）；本地只读冒烟已通过（额度、状态、签名生成、可执行文件探测、脚本语法解析与点击失败路径）。
5. 待用户本地验证：真实点击签到与纯协议写入（当前测试账号当天已签到，状态为 `done`）。之后提交/推送并附 ZIP 发布。
