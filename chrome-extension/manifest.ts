import { readFileSync } from 'node:fs';
import type { ManifestType } from '@extension/shared';

const packageJson = JSON.parse(readFileSync('./package.json', 'utf8'));

const manifest = {
  manifest_version: 3,
  default_locale: 'en',
  name: '下载视频小助手',
  version: packageJson.version,
  description: '从抖音和哔哩哔哩下载无水印视频',
  host_permissions: ['<all_urls>'],
  permissions: ['storage', 'tabs', 'downloads', 'declarativeNetRequest', 'webRequest', 'scripting', 'offscreen'],
  options_page: 'options/index.html',
  background: {
    service_worker: 'background.js',
    type: 'module',
  },
  action: {
    default_popup: 'popup/index.html',
    default_icon: 'icon-34.png',
  },
  icons: {
    '128': 'icon-128.png',
  },
  content_scripts: [
    {
      // MAIN-world interceptor: must run at document_start, BEFORE Douyin's
      // bundle installs its own fetch/XHR traffic, so we can patch them.
      // Runs in the page's JS realm — required to read window._ROUTER_DATA
      // and to observe real fetch/XHR calls (isolated-world can't).
      // Broad match — there are many Douyin feed paths (/jingxuan, /recommend,
      // /hot, /explore, …) that all host videos. Use a single wildcard and
      // carve out the pages where we have no business running.
      matches: ['https://www.douyin.com/*'],
      exclude_matches: [
        'https://www.douyin.com/search*',
        'https://www.douyin.com/share/*',
        'https://www.douyin.com/im/*',
        'https://www.douyin.com/live/*',
        'https://www.douyin.com/passport/*',
        'https://www.douyin.com/falcon/*',
      ],
      js: ['content/douyin_main.iife.js'],
      run_at: 'document_start',
      world: 'MAIN',
    },
    {
      // Only pages that can host a video — avoid injecting on search /
      // messages / login / live pages so we never slow them down or
      // interact with Douyin's anti-tamper / auth-sensitive surfaces.
      // Broad match — there are many Douyin feed paths (/jingxuan, /recommend,
      // /hot, /explore, …) that all host videos. Use a single wildcard and
      // carve out the pages where we have no business running.
      matches: ['https://www.douyin.com/*'],
      exclude_matches: [
        'https://www.douyin.com/search*',
        'https://www.douyin.com/share/*',
        'https://www.douyin.com/im/*',
        'https://www.douyin.com/live/*',
        'https://www.douyin.com/passport/*',
        'https://www.douyin.com/falcon/*',
      ],
      js: ['content/douyin.iife.js'],
      run_at: 'document_idle',
    },
    {
      matches: ['https://www.bilibili.com/video/*'],
      js: ['content/bilibili.iife.js'],
      run_at: 'document_idle',
    },
    {
      // Broad match — there are many Douyin feed paths (/jingxuan, /recommend,
      // /hot, /explore, …) that all host videos. Use a single wildcard and
      // carve out the pages where we have no business running.
      matches: ['https://www.douyin.com/*'],
      exclude_matches: [
        'https://www.douyin.com/search*',
        'https://www.douyin.com/share/*',
        'https://www.douyin.com/im/*',
        'https://www.douyin.com/live/*',
        'https://www.douyin.com/passport/*',
        'https://www.douyin.com/falcon/*',
      ],
      js: ['content-ui/douyin.iife.js'],
      run_at: 'document_idle',
    },
    {
      matches: ['https://www.bilibili.com/video/*'],
      js: ['content-ui/bilibili.iife.js'],
      run_at: 'document_idle',
    },
  ],
  web_accessible_resources: [
    {
      resources: ['*.js', '*.css', '*.svg', 'icon-128.png', 'icon-34.png'],
      matches: ['*://*/*'],
    },
  ],
} satisfies ManifestType;

export default manifest;
