# Antumi 豆包签到插件

面向 Antumi 的豆包每日签到插件（仅 Windows）。本仓库独立于 Antumi 主仓库维护，通过公开的 `@antumi/plugin-sdk` 接入，不修改 Antumi 主程序。

## 两个插件版本

| 目录 | 插件 ID | 方式 |
| --- | --- | --- |
| `plugins/doubao-checkin-protocol` | `ewk.doubao-checkin-protocol` | 纯协议：复用本机豆包 CLI 登录态读取余额与签到状态，签到请求在本地生成签名后直接调用豆包桌面端接口 |
| `plugins/doubao-checkin-click` | `ewk.doubao-checkin-click` | 启动豆包桌面端，通过 Windows UI 自动化找到真实签到按钮并模拟一次真实鼠标点击；确认成功后完全退出客户端 |

两个插件都只做 Windows；都依赖 Antumi 的插件机制（`contributes.quotas` + `contributes.checkins`，SDK 0.18.0，`engines.antumi: ">=0.23.4-beta.3 <1.0.0"`）。请只安装其中一个，避免底栏出现两份豆包额度和签到。

## 设计约定

- **不重复 Antumi / 插件平台已经提供的能力**：额度卡片和签到 UI 由 Antumi 自动渲染；用户确认启用、同账号同日防重、领取前落盘、领取后复查、跨日/时钟检查全部由 Antumi 宿主保证。插件只实现 `quotas` / `checkins` 的豆包特有逻辑，不额外做账号卡片、自建熔断或重复入口。
- **不硬编码**：不写死豆包安装路径、`pc_version` / `runtime_version` / Chromium 版本、设备号、活动组或活动截止日期；从注册表协议命令、桌面端 manifest/日志和接口实际返回中动态获取。
- **活动状态以服务端为准**：豆包当前签到活动据知只到 12 月 31 日；活动结束后 `launch` 不返回活动组或 `detail` 没有 `daily_signin` 时，插件应返回 `inactive`，不报错、不提交，也不以写死的日期判断。
- **Windows only**：非 Windows 上返回不可用状态，不做未验证的跨平台逻辑。

详细的设计决策见 [docs/PLAN.md](docs/PLAN.md)。

## 状态

当前仓库为初始脚手架：目录结构和设计文档已就绪，两个插件的实现尚未开始。
