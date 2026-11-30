module.exports = {
  globDirectory: 'dist',
  globPatterns: [
    'index.html',
    'manifest.json',
    'logo.png',
    'fonts/*.ttf',
    'icons/*.png',
    '_expo/static/js/**/*.js',
    '_expo/static/css/**/*.css',
    '_expo/static/media/**/*',
    'vmsg.wasm',
    'mp3-recorder-worker.js',
    'dme-push-sw.js',
  ],
  globIgnores: ['sw.js', 'metadata.json', '_headers'],
  // 运行时请求用绝对路径（如 /fonts/Roboto-Regular.ttf），
  // precache URL 必须同为绝对前缀，否则 lookup 失效无法离线命中
  modifyURLPrefix: { '': '/' },
  maximumFileSizeToCacheInBytes: 20 * 1024 * 1024,
  swDest: 'dist/sw.js',
  navigateFallback: '/index.html',
  skipWaiting: true,
  clientsClaim: true,
  cleanupOutdatedCaches: true,
  // push 处理脚本（iOS 规则：每条 push 必须 showNotification）。
  // ver 单一来源：从 public/dme-push-sw.js 顶部 DME_PUSH_SW_VERSION 读取——
  // 仅改被 importScripts 的文件不会触发 SW 更新，须 bump ver 使 sw.js 内容变化。
  importScripts: [`/dme-push-sw.js?v=${
    (require('fs').readFileSync('public/dme-push-sw.js', 'utf8').match(/DME_PUSH_SW_VERSION = (\d+)/) || [])[1] || 1
  }`],
};
