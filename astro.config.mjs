import { defineConfig } from 'astro/config';
import { blogContentDev } from './scripts/lib/content-dev.mjs';
import react from '@astrojs/react';
import astroBook from '@tcitry/astro-book';
import svelte from '@astrojs/svelte';
import tailwindcss from '@tailwindcss/vite';
import sentry from '@sentry/astro';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rehypeBlogCodeBlocks, rehypeBlogSectionHeadings, remarkBlogCodeSource } from './src/lib/markdown.mjs';
import { loadReaderEnvironment, readProductionReaderConfig, readPreviewReaderConfig } from './scripts/reader-config.mjs';
import { readerBuildIntegration } from './scripts/reader-build.mjs';
import { cloudflareClient } from './scripts/lib/cloudflare-client.mjs';

const production = process.env.PUBLIC_SITE_ENV === 'production';
const readerEnv = loadReaderEnvironment(fileURLToPath(new URL('.', import.meta.url)), process.env, production ? 'production' : 'development');
const cloudflare = process.env.BLOG_BACKEND === 'cloudflare';
const readerConfig = production ? readProductionReaderConfig(readerEnv)
  : cloudflare && process.env.PUBLIC_SITE_ENV === 'preview' ? readPreviewReaderConfig(readerEnv) : {
  clerkPublishableKey: readerEnv.PUBLIC_CLERK_PUBLISHABLE_KEY || '',
  ...(cloudflare ? {backend: 'cloudflare'} : {convexUrl: readerEnv.PUBLIC_CONVEX_URL || readerEnv.CONVEX_URL || ''}),
  aiSearchUrl: readerEnv.AI_SEARCH_PUBLIC_URL || '',
};
if (cloudflare !== (readerConfig.backend === 'cloudflare')) throw Error('Reader backend differs from build target');
const uploadSourceMaps = production && Boolean(readerEnv.SENTRY_AUTH_TOKEN && readerEnv.SENTRY_ORG && readerEnv.SENTRY_PROJECT);
const release = readerEnv.SENTRY_RELEASE || `tcitry-blog@${execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()}`;

export default defineConfig({
  site: 'https://yindongliang.com',
  output: 'static',
  trailingSlash: 'always',
  publicDir: './astro-public',
  build: { format: 'directory' },
  // Keep exact static source; the site's Pro renderer adds highlighting near the viewport.
  markdown: { syntaxHighlight: false },
  integrations: [readerBuildIntegration({ root: fileURLToPath(new URL('.', import.meta.url)), production, readerConfig }), astroBook({
    search: { glob: '{docs,posts,weekly}/**/*.html', rootSelector: 'main' },
    markdown: { code: false, remarkPlugins: [remarkBlogCodeSource], rehypePlugins: [rehypeBlogSectionHeadings, rehypeBlogCodeBlocks] },
  }), react(), svelte(), sentry({
    org: readerEnv.SENTRY_ORG,
    project: readerEnv.SENTRY_PROJECT,
    authToken: readerEnv.SENTRY_AUTH_TOKEN,
    enabled: { client: production, server: false },
    autoInstrumentation: { requestHandler: false },
    telemetry: false,
    unstable_sentryVitePluginOptions: { release: { name: release } },
    sourcemaps: {
      disable: !uploadSourceMaps,
      filesToDeleteAfterUpload: ['./dist/**/*.map'],
    },
  })],
  vite: {
    // The optimizer keeps metadata in memory. Another Astro process replacing
    // its files leaves the running dev server serving 504s for lazy imports.
    cacheDir: `./node_modules/.vite/astro-${process.pid}`,
    // Only expose the PUBLIC_ prefixes the client actually needs. The AI Search
    // endpoint is used only by build scripts and the backend.
    envPrefix: ['PUBLIC_CLERK_', ...(cloudflare ? [] : ['PUBLIC_CONVEX_']), 'PUBLIC_SENTRY_', 'PUBLIC_SITE_'],
    define: {
      'import.meta.env.PUBLIC_SENTRY_RELEASE': JSON.stringify(release),
      'import.meta.env.PUBLIC_CLERK_PUBLISHABLE_KEY': JSON.stringify(readerConfig.clerkPublishableKey),
      ...(cloudflare ? {} : {
        'import.meta.env.PUBLIC_CONVEX_URL': JSON.stringify(readerConfig.convexUrl),
        'import.meta.env.PUBLIC_CONVEX_SITE_URL': JSON.stringify(readerEnv.PUBLIC_CONVEX_SITE_URL ?? ''),
      }),
      'import.meta.env.PUBLIC_SITE_ENV': JSON.stringify(readerEnv.PUBLIC_SITE_ENV ?? ''),
    },
    plugins: [...(cloudflare ? [cloudflareClient()] : []), tailwindcss(), blogContentDev()],
    // These renderers are imported on demand, including on pages without React islands.
    optimizeDeps: { include: ['@heroui-pro/react/code-block', '@heroui-pro/react/command', '@heroui-pro/react/segment', '@heroui-pro/react/empty-state', '@heroui-pro/react/rich-text-editor', '@heroui-pro/react/markdown', '@heroui-pro/react/kpi', '@heroui-pro/react/kpi-group', '@heroui-pro/react/area-chart', '@heroui-pro/react/bar-chart', '@heroui-pro/react/timeline', '@heroui-pro/react/agenda', '@internationalized/date'] },
    resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  },
});
