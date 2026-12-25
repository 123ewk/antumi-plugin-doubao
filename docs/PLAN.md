# 设计说明（调研结论）

## 目标

为 Antumi 提供仅 Windows 的豆包每日签到插件，分两个独立插件包：

1. `doubao-checkin-protocol`：纯协议版本。
2. `doubao-checkin-click`：启动豆包桌面端并模拟真实点击版本。

Antumi 已合入原生豆包账号卡片（登录态、余额、只读签到状态）；插件不再实现账号卡片、只读状态展示或「打开豆包」入口等重复功能。

## 依赖的宿主能力

- Antumi ≥ `0.23.4-beta.3`，插件 SDK `0.23.0`，`manifest` 声明 `engines.antumi: ">=0.23.4-beta.3 <1.0.0"` 与 `platforms: ["windows"]`。
- `contributes.quotas`：底栏状态栏和「设置 → 额度」显示豆包额度；返回 `subject`（豆包 CLI 登录态的 `user_id`）、套餐名和额度余额；每 15 分钟及手动刷新时读取。
- `contributes.checkins`：给额度绑定一个每日签到，Antumi 自动渲染「启用签到」确认和「签到」按钮，`timeZone` 为 `Asia/Shanghai`。
  - `inspect`（≤ 28 秒，只读）：返回 `available` / `done` / `inactive` 等，带 `subject`、`serviceDay`、`streakDays`。
  - `claim`（≤ 55 秒，最多提交一次）：先核对 `expectedSubject` 与 `expectedDay`，再执行一次签到；结果不确定返回 `unconfirmed`，不重试。
- 宿主保证：用户启用后才查询；提交前把尝试落盘，同账号当天不会再次提交（`failed` 也一样，次日才可再试）；领取后再次 `inspect`，确认 `done` 才算成功；每天结束前两分钟、服务日与本地日期不一致时不提交。
- 插件进程每次调用都是新 Node 进程，不保留跨调用内存；只读使用 `process.env` 中 `PATH`、`ELECTRON_RUN_AS_NODE` 和 manifest `env` 白名单，使用 `child_process` 调用系统程序需在 `access.processes` 中声明。

## 不重复实现（交给宿主）

- 不实现额度/签到 UI、面板或页面（第一版不需要 `pages`）。
- 不实现自己的当日熔断、尝试记录或跨日检查。
- 不实现登录流程或凭据输入框，只读本机豆包 CLI 登录态。
- 不添加重复的「打开豆包」按钮。

## 两个版本

### `doubao-checkin-protocol`

- 读取 `%LOCALAPPDATA%\doubao_cli\doubao-cli-pc-login` 的 `device` / `<user_id>/session`（`DCSW1` + DPAPI），只在内存保留 Cookie，不写回、不落盘。
- PowerShell 子进程调用 `.NET ProtectedData::Unprotect`（密文与熵走 stdin，不通过命令行参数）。
- 余额：`POST https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/`，只用 CLI 自己的设备号和 Cookie；返回 `subject: user_id`、`plan`、`wallet`。
- 只读状态：`POST /alice/user/launch` → `POST /alice/ug/campaign/v3/detail/`；`launch` 返回活动组为空或 `detail` 无 `daily_signin` 时返回 `inactive`，不使用写死的活动组兜底。
- 签到写入：`landing/get` → `landing/report` → `landing/checkin`（带 `msToken` 与 `a_bogus`），提交一次后回查确认；网络异常/响应不明确返回 `unconfirmed`。
- 风险与发布：签名需要运行时执行从本机桌面端 `biz.pak` 提取的闭源 SDK 并伪造浏览器环境，可能不符合插件市场扫描/审核规则，也不宜打包进仓库；此版本可能仅适合本地/GitHub 自发布，需与维护者确认。

### `doubao-checkin-click`

- `inspect`：只读状态查询，并检测豆包桌面端是否存在/是否可自动化；只要有豆包客户端正在运行（无论是否带辅助访问参数），就返回 `needs_action` 提示先完全退出客户端，避免介入用户正在使用的实例。
- `claim`：
  1. 核对 `expectedSubject` 与 `expectedDay`，若已 `done` 直接返回 `done`；
  2. 从注册表 `HKCR/HKCU/HKLM\<scheme>\shell\open\command` 动态解析可执行文件路径（不写死安装目录）；
  3. 以 `--force-renderer-accessibility` 启动豆包桌面端，恢复/置前可能隐藏或最小化的主窗口；
  4. 用 PowerShell（UIAutomationClient + P/Invoke）找到真实签到按钮，移动鼠标并发送真实按下/抬起事件，随后恢复原鼠标位置；
  5. 轮询只读状态确认 `done` 后，只关闭本次由插件启动的豆包进程树（PowerShell 按记录的 PID 及 `ParentProcessId` 结束本次启动的 `Doubao.exe` 及其子进程，不触碰用户其他实例），返回签到结果；
  6. 超时/取消时清理子进程；状态无法确认返回 `unconfirmed`。
- 限制：仅 Windows 本地交互式桌面；客户端 UI 文案/结构变化可能影响按钮查找；成功关闭客户端时需考虑用户原本已打开豆包的场景（可通过设置控制）。

## 避免硬编码

| 信息 | 获取方式 |
| --- | --- |
| 豆包可执行文件路径 | 从注册表已注册的 `doubaoapp` 协议命令动态解析，无固定路径兜底 |
| `pc_version` / `runtime_version` | 从本机豆包桌面端 `manifest.json` 与最新前端日志动态读取 |
| 设备号 | CLI 登录态里的真实设备号；不编造、不写死兜底 |
| 活动组 | 以 `launch` 返回的 `campaign_group_code` 为准；为空即视为没有活动 |
| 活动截止时间 | 不写死日期（当前活动据知到 12 月 31 日）；以接口返回的活动/任务存在与否为准，结束后返回 `inactive` |
| 账号标识 `subject` | CLI 登录态中的真实 `user_id` |
| 路径/环境 | 通过声明的 `LOCALAPPDATA` / `USERPROFILE` / `APPDATA` / `SYSTEMROOT` 或插件 `dataDir` 获取 |

仅保留协议本身必需的常量（域名、接口路径、`aid` 等协议参数、`doubaoapp` 协议名、UI 按钮匹配文案）。

## Manifest 计划

两个插件各自声明：

- `contributes.quotas`：一份豆包额度（`id: "doubao"`，`title: "豆包额度"`）。
- `contributes.checkins`：`id: "daily"`，`target.quota: "doubao"`，`timeZone: "Asia/Shanghai"`。
- `access.antumi: []`（不需要 Antumi 内部数据）。
- `access.network: ["https://www.doubao.com"]`。
- `access.files`：只读 `~/AppData/Local/doubao_cli/doubao-cli-pc-login`、`~/AppData/Local/Doubao`（按实际使用精简）。
- `access.processes`：
  - 协议版：`powershell.exe`、`reg.exe`；
  - 点击版：`powershell.exe`、`reg.exe`、`Doubao.exe`（退出进程使用 PowerShell `Stop-Process`）。
- `env`：`LOCALAPPDATA`、`USERPROFILE`、`APPDATA`、`SystemRoot`（按实际使用精简）。

## 实现后的约定

- 两个版本均已实现，行为与边界见 `docs/IMPLEMENTATION.md`。
- 成功后点击版会完全退出所有 `Doubao.exe` 进程（包括用户原本打开的豆包；按此前需求）。
- 官方 `checkins` 机制是用户点击触发，不做额外的每日定时自动提交（除非后续单独确认）。
