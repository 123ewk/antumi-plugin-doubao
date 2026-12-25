# Antumi 豆包签到插件

面向 Antumi 的豆包每日签到插件（仅 Windows）。本仓库独立于 Antumi 主仓库维护，通过公开的 `@antumi/plugin-sdk` 接入，不修改 Antumi 主程序。

## 两个插件版本

| 目录 | 插件 ID | 方式 |
| --- | --- | --- |
| `plugins/doubao-checkin-protocol` | `ewk.doubao-checkin-protocol` | **豆包签到 · 纯协议版**：复用本机豆包 CLI 登录态读取余额与签到状态，签到请求在本地生成签名后直接调用豆包桌面端接口 |
| `plugins/doubao-checkin-click` | `ewk.doubao-checkin-click` | **豆包签到 · 模拟点击版**：启动豆包桌面端，通过 Windows UI 自动化找到真实签到按钮并模拟一次真实鼠标点击；确认成功后完全退出客户端 |

两个插件都只支持 Windows；都依赖 Antumi 的插件机制（`contributes.quotas` + `contributes.checkins`，SDK 0.23.0），并在 manifest 声明 `"platforms": ["windows"]`，支持限制安装的新版市场会标记并阻止在其他系统安装。

支持的 Antumi 版本：**`>=0.23.4-beta.3 <1.0.0`**（更早的版本不认识插件签到，会拒绝安装）。请只安装其中一个，避免底栏出现两份豆包额度和签到。

## 设计约定

- **不重复 Antumi / 插件平台已经提供的能力**：额度卡片和签到 UI 由 Antumi 自动渲染；用户确认启用、同账号同日防重、领取前落盘、领取后复查、跨日/时钟检查全部由 Antumi 宿主保证。插件只实现 `quotas` / `checkins` 的豆包特有逻辑，不额外做账号卡片、自建熔断或重复入口。
- **可选定时自动签到**：两个插件都提供默认关闭的「定时自动签到」设置，手动打开后在 13:30–15:30 随机时间执行，错过窗口时当天 15:40 起每小时检查一次补签（23:55 再检查一次）；定时状态保存在插件 dataDir，每天最多一次真正尝试；当天已完成或已暂停时唤醒会先读本地状态，不再解密登录态。
- **不硬编码**：不写死豆包安装路径、`pc_version` / `runtime_version` / Chromium 版本、设备号、活动组或活动截止日期；从注册表协议命令、桌面端 manifest/日志和接口实际返回中动态获取。
- **活动状态以服务端为准**：豆包当前签到活动据知只到 12 月 31 日；活动结束后 `launch` 不返回活动组或 `detail` 没有 `daily_signin` 时，插件应返回 `inactive`，不报错、不提交，也不以写死的日期判断。
- **Windows only**：非 Windows 上返回不可用状态，不做未验证的跨平台逻辑。
- **纯协议版风险提示**：它模拟豆包客户端环境生成签名、上报一次签到点击，并在本机独立 Node 子进程中运行豆包客户端自带的签名代码，再直接调用豆包非公开接口，属于非官方客户端路径的自动化方式；豆包接口或客户端更新后可能失效，也可能触发平台风控，导致签到失败或账号受限。请自行评估风险，担心账号安全建议使用模拟点击版或手动签到。

详细的设计决策见 [docs/PLAN.md](docs/PLAN.md)。

## 开发

需要 Node ≥ 22.13。两个插件从 npm 安装 `@antumi/plugin-sdk` `^0.23.0`（`npm install` 后即可使用）。

```sh
npm install
npm run check   # 对两个插件分别执行 typecheck、测试、构建
```

构建产物在 `plugins/<插件>/dist/plugin/` 与同名 ZIP；`dist/` 不提交。

## 状态

两个插件已实现并通过 `npm run check`（类型检查、单元测试、ZIP 打包）：

- 共享逻辑在 `shared/`（CLI 登录态与 DPAPI、只读请求、动态客户端版本、只读签到状态、额度）；
- 纯协议版：`plugins/doubao-checkin-protocol/`（桌面端参数与 `biz.pak` 提取、动态指纹、`a_bogus` 签名、`landing/*` 写入链路）；
- 点击版：`plugins/doubao-checkin-click/`（注册表解析可执行文件、PowerShell UI Automation 查找真实签到按钮与真实鼠标点击、只关闭本次由插件启动的豆包进程）。

完整实现逻辑、边界处理和兼容方式见 [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md)。
