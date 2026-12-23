import { describe, expect, it } from 'vitest'
import { signDoubaoUrl } from './signer.js'

const fingerprint = {
  screenWidth: 1920,
  screenHeight: 1080,
  hardwareConcurrency: 4,
  deviceMemoryGiB: 8,
  platform: 'Win32',
  language: 'zh-CN',
  uptimeMs: 1000
}

const fakeSdk = `
window.bdms = {
  init() {
    const original = window.XMLHttpRequest.prototype.open;
    window.XMLHttpRequest.prototype.open = function(method, url) {
      return original.call(this, method, String(url) + '&a_bogus=fake-signature');
    };
  }
};
`

describe('Doubao request signer', () => {
  it('runs the SDK in an isolated child and returns a URL with a_bogus', async () => {
    const signed = await signDoubaoUrl({
      sdkSource: fakeSdk,
      url: 'https://www.doubao.com/alice/ug/campaign/landing/checkin?aid=582478',
      body: '{}',
      userAgent: 'Mozilla/5.0 Chrome/999.0.0.0 SamanthaDoubao/3.2.1',
      fingerprint
    })
    expect(signed).toContain('a_bogus=fake-signature')
  })

  it('rejects when the SDK does not append a signature', async () => {
    await expect(signDoubaoUrl({
      sdkSource: 'window.bdms={init(){}};',
      url: 'https://www.doubao.com/alice/user/launch?aid=582478',
      body: '{}',
      userAgent: 'Mozilla/5.0 Chrome/999.0.0.0',
      fingerprint
    })).rejects.toThrow()
  })
})
