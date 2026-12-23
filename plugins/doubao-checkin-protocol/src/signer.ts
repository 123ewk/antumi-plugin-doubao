import { execFile } from 'node:child_process'
import { z } from 'zod'
import type { DoubaoFingerprint } from './fingerprint.js'

// Signs a Doubao request URL with `a_bogus` inside a short-lived isolated Node child process so the
// desktop client's minified SDK never runs in the plugin's V8 context or leaks globals into it.

const SIGN_TIMEOUT_MS = 15_000
const SIGN_MAX_BUFFER = 2 * 1024 * 1024
const DOUBAO_AID = 582478

export type BdmsInitConfig = {
  aid: number
  pageId: number
  paths: { include: string[]; exclude: string[] }
  ic: number
  ddrt: number
}

// bdms init contract taken from the verified protocol flow; these are API contract values, not
// machine/environment data.
export const DEFAULT_BDMS_INIT: BdmsInitConfig = {
  aid: DOUBAO_AID,
  pageId: 26930,
  paths: {
    include: ['/alice', '/samantha', '/passport', '/biz', '/chat/completion', '/chat/async/chunk_stream', '/creativity/canvas_workspace/tool/exec'],
    exclude: [
      '/samantha/notice/info',
      '/samantha/user/preference/get',
      '/samantha/user/ab/get',
      '/samantha/plugin/recommend/webtodesktop',
      '/samantha/guidance/get_task',
      '/samantha/guidance/draw_result'
    ]
  },
  ic: 30,
  ddrt: 30
}

export type SignDoubaoRequest = {
  sdkSource: string
  url: string
  body: string
  userAgent: string
  fingerprint: DoubaoFingerprint
  initArgs?: BdmsInitConfig
}

const SignerOutput = z.object({
  url: z.string().optional(),
  error: z.string().optional()
})

// Runs inside a fresh Node child. Reads one JSON payload from stdin and writes one JSON line.
const SIGNER_BOOTSTRAP = String.raw`
'use strict';
const nodeCrypto = require('node:crypto');
const { webcrypto } = nodeCrypto;

console.log = () => {};
console.warn = () => {};
console.error = () => {};

function finish(obj, code) {
  process.stdout.write(JSON.stringify(obj) + '\n');
  process.exit(code || 0);
}

let chunks = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { chunks += chunk; });
process.stdin.on('end', () => {
  let input;
  try {
    input = JSON.parse(chunks);
  } catch (error) {
    return finish({ error: 'invalid input' }, 1);
  }
  const ua = String(input.userAgent || '');
  const uaMajorMatch = /Chrome\/(\d+)/.exec(ua);
  if (!uaMajorMatch) return finish({ error: 'user agent has no Chrome version' }, 1);
  const uaMajor = uaMajorMatch[1];
  const fp = input.fingerprint || {};
  const scrW = Number(fp.screenWidth), scrH = Number(fp.screenHeight);
  const cores = Number(fp.hardwareConcurrency);
  const devMem = Number(fp.deviceMemoryGiB);
  const uptime = Number(fp.uptimeMs);
  if (!(scrW > 0 && scrH > 0 && cores > 0 && devMem > 0 && uptime >= 0)) {
    return finish({ error: 'missing device metrics' }, 1);
  }
  const start = Date.now() - uptime;
  const language = String(fp.language || '');
  const platform = String(fp.platform || '');
  if (!language || !platform) return finish({ error: 'missing locale or platform' }, 1);
  const languages = language === 'zh-CN' ? [language, 'zh'] : [language];
  global.Buffer = Buffer;
  global.window = global;
  global.self = global;
  global.top = global;
  global.parent = global;
  global.frames = global;
  global.innerWidth = scrW;
  global.innerHeight = scrH;
  global.outerWidth = scrW;
  global.outerHeight = scrH;
  global.screenX = 0;
  global.screenY = 0;
  global.pageXOffset = 0;
  global.pageYOffset = 0;
  global.devicePixelRatio = 1;
  global.crypto = webcrypto;
  global.performance = {
    now: () => Date.now() - start,
    timeOrigin: start,
    timing: { navigationStart: start, loadEventEnd: start + 100 },
    getEntriesByType: () => [],
    getEntries: () => [],
    mark() {},
    measure() {}
  };
  Object.defineProperty(global, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      userAgent: ua,
      platform: platform,
      language: language,
      languages: languages,
      hardwareConcurrency: cores,
      deviceMemory: devMem,
      webdriver: false,
      vendor: 'Google Inc.',
      appName: 'Netscape',
      appVersion: '5.0 (Windows)',
      appCodeName: 'Mozilla',
      product: 'Gecko',
      productSub: '20030107',
      cookieEnabled: true,
      onLine: true,
      plugins: { length: 0, item: () => null, namedItem: () => null, refresh() {} },
      mimeTypes: { length: 0 },
      userAgentData: {
        brands: [{ brand: 'Chromium', version: uaMajor }, { brand: 'Not.A/Brand', version: '8' }],
        mobile: false,
        platform: 'Windows'
      }
    }
  });
  global.location = {
    href: 'chrome://doubao-chat/chat',
    protocol: 'chrome:',
    host: 'doubao-chat',
    hostname: 'doubao-chat',
    pathname: '/chat',
    search: '',
    hash: '',
    origin: 'chrome://doubao-chat',
    port: '',
    ancestorOrigins: []
  };
  global.history = { length: 1, state: null, pushState() {}, replaceState() {}, go() {}, back() {}, forward() {} };
  global.screen = { width: scrW, height: scrH, availWidth: scrW, availHeight: scrH, availLeft: 0, availTop: 0, colorDepth: 24, pixelDepth: 24, orientation: { angle: 0, type: 'landscape-primary' } };
  global.localStorage = { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; }, clear() { this._m = {}; }, key() { return null; }, get length() { return Object.keys(this._m).length; } };
  global.sessionStorage = global.localStorage;
  global.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now() - start), 16);
  global.cancelAnimationFrame = (id) => clearTimeout(id);
  global.addEventListener = () => {};
  global.removeEventListener = () => {};
  global.dispatchEvent = () => true;
  global.Image = class Image {
    constructor() { this.width = 0; this.height = 0; this.onload = null; this.onerror = null; this.complete = false; }
    set src(v) { this._src = v; setTimeout(() => { this.complete = true; if (typeof this.onload === 'function') this.onload(); }, 5); }
    get src() { return this._src; }
  };
  global.HTMLCanvasElement = class HTMLCanvasElement {};
  global.CanvasRenderingContext2D = class CanvasRenderingContext2D {};
  global.WebGLRenderingContext = class WebGLRenderingContext {};
  global.Event = class Event { constructor(t, o) { this.type = t; this.bubbles = !!(o && o.bubbles); } };
  global.MouseEvent = class MouseEvent extends global.Event { constructor(t, o) { super(t, o); Object.assign(this, o || {}); } };
  global.CustomEvent = global.Event;
  global.DOMParser = class DOMParser {};
  global.MutationObserver = class MutationObserver { observe() {} disconnect() {} };
  global.IntersectionObserver = class IntersectionObserver { observe() {} disconnect() {} };
  global.ResizeObserver = class ResizeObserver { observe() {} disconnect() {} };
  global.getComputedStyle = () => ({ getPropertyValue: () => '' });
  global.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  global.atob = (s) => Buffer.from(String(s), 'base64').toString('binary');
  global.btoa = (s) => Buffer.from(String(s), 'binary').toString('base64');

  const xhrLog = [];
  class FakeXHR {
    constructor() {
      this.readyState = 0; this.status = 0; this.responseText = ''; this.response = '';
      this._headers = {}; this._listeners = {}; this.withCredentials = false; this.timeout = 0;
    }
    open(method, url) { xhrLog.push({ op: 'open', method, url: String(url) }); this._method = method; this._url = String(url); this.readyState = 1; }
    setRequestHeader(k, v) { this._headers[k] = v; }
    send(body) { xhrLog.push({ op: 'send', url: this._url, body: body == null ? null : String(body) }); this.readyState = 4; this.status = 200; }
    abort() {}
    getAllResponseHeaders() { return ''; }
    getResponseHeader() { return null; }
    addEventListener(t, fn) { (this._listeners[t] = this._listeners[t] || []).push(fn); }
    removeEventListener() {}
    dispatchEvent() { return true; }
  }
  global.XMLHttpRequest = FakeXHR;

  const makeEl = () => ({
    style: {}, tagName: 'DIV', children: [], childNodes: [], attributes: {},
    setAttribute() {}, getAttribute() { return null; }, removeAttribute() {},
    appendChild() {}, removeChild() {}, insertBefore() {}, cloneNode() { return makeEl(); },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
    getBoundingClientRect() { return { x: 0, y: 0, top: 0, left: 0, width: 100, height: 20, right: 100, bottom: 20 }; },
    getContext() { return { fillRect() {}, fillText() {}, measureText: (t) => ({ width: String(t).length * 7 }), getImageData: () => ({ data: new Uint8ClampedArray(4) }), putImageData() {}, drawImage() {}, beginPath() {}, arc() {}, fill() {}, stroke() {}, save() {}, restore() {}, translate() {}, rotate() {}, scale() {}, canvas: { width: 300, height: 150 } }; },
    toDataURL() { return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='; }
  });
  global.document = {
    cookie: '', referrer: '', title: '豆包', readyState: 'complete', visibilityState: 'visible', hidden: false,
    documentElement: Object.assign(makeEl(), { clientWidth: scrW, clientHeight: scrH }),
    body: makeEl(), head: makeEl(),
    createElement() { return makeEl(); }, createElementNS() { return makeEl(); }, createTextNode(t) { return { nodeValue: t }; },
    getElementById() { return null; }, querySelector() { return null; }, querySelectorAll() { return []; }, getElementsByTagName() { return []; },
    addEventListener() {}, removeEventListener() {}, hasFocus() { return true; }
  };

  try {
    (0, eval)(String(input.sdkSource || ''));
  } catch (error) {
    return finish({ error: 'sdk load failed' }, 1);
  }
  if (!global.bdms || typeof global.bdms.init !== 'function') {
    return finish({ error: 'window.bdms.init not found' }, 1);
  }
  try {
    global.bdms.init(input.initArgs);
  } catch (error) {
    return finish({ error: 'bdms init failed' }, 1);
  }
  setTimeout(() => {
    try {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', String(input.url || ''), true);
      xhr.setRequestHeader('Content-Type', 'application/json');
      xhr.send(String(input.body ?? ''));
      const rec = xhrLog.find((r) => r.op === 'send') || xhrLog.find((r) => r.op === 'open');
      if (!rec || !/[?&]a_bogus=/.test(rec.url)) {
        return finish({ error: 'a_bogus not appended' }, 1);
      }
      finish({ url: rec.url }, 0);
    } catch (error) {
      finish({ error: 'sign error' }, 1);
    }
  }, 50);
});
`

export function signDoubaoUrl(request: SignDoubaoRequest, options: { signal?: AbortSignal } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}
    const child = execFile(
      process.execPath,
      ['--input-type=commonjs', '-e', SIGNER_BOOTSTRAP],
      { encoding: 'utf8', env, windowsHide: true, timeout: SIGN_TIMEOUT_MS, maxBuffer: SIGN_MAX_BUFFER, ...(options.signal ? { signal: options.signal } : {}) },
      (error, stdout) => {
        const lines = (stdout || '').trim().split(/\r?\n/).filter(Boolean)
        const last = lines.at(-1)
        if (!last) {
          reject(new Error(error ? 'bdms 签名进程异常' : 'bdms 签名未返回结果'))
          return
        }
        const parsed = SignerOutput.safeParse(JSON.parse(last) as unknown)
        if (!parsed.success || !parsed.data.url || !/[?&]a_bogus=/.test(parsed.data.url)) {
          reject(new Error(parsed.success && parsed.data.error ? `bdms 签名失败: ${parsed.data.error}` : 'bdms 未生成有效签名'))
          return
        }
        resolve(parsed.data.url)
      }
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(JSON.stringify({
      sdkSource: request.sdkSource,
      url: request.url,
      body: request.body,
      userAgent: request.userAgent,
      fingerprint: request.fingerprint,
      initArgs: request.initArgs ?? DEFAULT_BDMS_INIT
    }))
  })
}
