import { PluginError, type PluginCheckins, type PluginQuotas } from '@antumi/plugin-sdk'

// 插件逻辑尚未接入：保持 scaffold 可构建、可安装，接入实现见 docs/IMPLEMENTATION.md。
export function createHandlers(): { quotas: PluginQuotas; checkins: PluginCheckins } {
  const pending = (): never => {
    throw new PluginError('豆包签到插件尚未实现')
  }
  return {
    quotas: {
      async doubao() {
        return pending()
      }
    },
    checkins: {
      daily: {
        async inspect() {
          return pending()
        },
        async claim() {
          return pending()
        }
      }
    }
  }
}
