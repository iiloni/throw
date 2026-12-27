import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { tanstackRouter } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import { defaultAllowedOrigins } from 'vite';
import { type ManifestOptions, VitePWA } from 'vite-plugin-pwa';
import { defineConfig } from 'vitest/config';
import { type WebBuild, webBuildSchema } from '../../packages/shared/src/releases.ts';
import { buildChannel } from '../../scripts/build-channel.ts';
import { developmentServerUrl } from '../../scripts/dev-server.ts';
import { e2eSource } from '../../scripts/e2e-source.ts';

const channel = buildChannel(process.env.THROW_CHANNEL);
const webBuild = webBuildSchema.parse({ id: randomUUID() } satisfies WebBuild);

const manifest = {
  name: 'Throw',
  short_name: 'Throw',
  description: 'Self-hosted project management that works offline.',
  theme_color: '#20ae96',
  background_color: '#f7f6f2',
  display: 'standalone',
  // One identity for every icon's manifest, so switching icons keeps the installed app.
  id: '/',
  start_url: '/',
  // Android lists the installed web app in its share menu. The service worker answers (sw.ts).
  share_target: {
    action: '/share',
    method: 'POST',
    enctype: 'multipart/form-data',
    params: {
      title: 'title',
      text: 'text',
      url: 'url',
      files: [{ name: 'files', accept: ['*/*'] }],
    },
  },
  icons: [
    { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
    { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png' },
    { src: '/maskable-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
} satisfies Partial<ManifestOptions>;

// The app icon switcher (lib/appIcon.ts) points the page at one of these.
function iconManifest(icon: 'stable' | 'preview' | 'dev') {
  return {
    ...manifest,
    icons: manifest.icons.map((entry) => ({
      ...entry,
      src: icon === 'stable' ? entry.src : `/${icon}${entry.src}`,
    })),
  };
}

export default defineConfig(({ command }) => ({
  define: {
    'import.meta.env.THROW_CHANNEL': JSON.stringify(channel),
    'import.meta.env.THROW_WEB_BUILD': JSON.stringify(String(command === 'build')),
    'import.meta.env.THROW_BUILD_ID': JSON.stringify(webBuild.id),
    'import.meta.env.THROW_DEV_SERVER_URL': JSON.stringify(
      developmentServerUrl(channel, process.env.THROW_DEV_SERVER_URL),
    ),
  },
  plugins: [
    {
      name: 'web-build-metadata',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'build.json', source: JSON.stringify(webBuild) });
        for (const icon of ['stable', 'preview', 'dev'] as const) {
          this.emitFile({
            type: 'asset',
            fileName: `manifest-${icon}.webmanifest`,
            source: JSON.stringify(iconManifest(icon)),
          });
        }
      },
    },
    {
      name: 'channel-icons',
      transformIndexHtml(html) {
        return html
          .replaceAll('__THROW_CHANNEL__', channel)
          .replace(
            /href="\/(favicon\.ico|favicon-mark\.svg|apple-touch-icon\.png)"/g,
            `href="${channel === 'stable' ? '' : `/${channel}`}/$1"`,
          );
      },
    },
    tanstackRouter({ target: 'react', autoCodeSplitting: true }),
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'prompt',
      injectRegister: false,
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      manifest: iconManifest(channel),
      injectManifest: {
        // This includes the lazy Shiki grammars, language icons and detector for offline editing.
        globPatterns: ['**/*.{js,css,html,svg,png,ico,woff2,webmanifest}'],
      },
    }),
  ],
  build: e2eSource(process.env.E2E_SOURCE, fileURLToPath(new URL('.', import.meta.url))),
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  optimizeDeps: {
    // Scan the source on every start. The cache outlives the container in its volume, and
    // Vite trusts it while the lockfile is unchanged, so a branch that newly imports an
    // installed package is only caught as pages load: Vite then rebuilds the dependencies,
    // fails their pending requests (504 Outdated Optimize Dep) and reloads every page, and
    // one that misses the reload stays blank. A fresh scan finds them before any page does.
    force: true,
    // Its SQLite worker is a file next to it, found through `import.meta.url`; pre-bundling
    // would move the module away from it.
    exclude: ['@tanstack/browser-db-sqlite-persistence'],
  },
  server: {
    // Set by docker-compose.dev.yml so worktree stacks are reachable from the host
    // and over Tailscale.
    host: process.env.THROW_DEV_HOST,
    allowedHosts: process.env.THROW_DEV_ALLOWED_HOSTS?.split(','),
    // Vite answers preflights before the API proxy; native auth sends credentials.
    cors: { origin: [defaultAllowedOrigins, 'capacitor://localhost'], credentials: true },
    proxy: {
      // MCP and its OAuth routes validate the original authority. Keep it through the
      // development proxy too.
      '^/(?:api/oauth/|[.]well-known/oauth-)': {
        target: 'http://localhost:3000',
        changeOrigin: false,
      },
      '^/api/mcp(?:[?]|$)': { target: 'http://localhost:3000', changeOrigin: false },
      '/api': 'http://localhost:3000',
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    // Builds jsdom once per worker instead of once per file, which was most of the run.
    // Each file still gets a fresh module graph and globals.
    pool: 'vmThreads',
    // Worktree stacks often run together; keep test workers within host memory.
    maxWorkers: 2,
  },
}));
