import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import react from '@astrojs/react';

function replaceApiUrlPlugin() {
  const target = process.env.PUBLIC_API_URL || 'http://localhost:3889';
  return {
    name: 'replace-api-url',
    transform(code, id) {
      if (/\.(md|mdx|tsx|ts|jsx|js|astro)$/.test(id)) {
        return code.replace(/https?:\/\/api\.bergd\.com/g, target);
      }
    },
  };
}

function separateViteCacheByCommand() {
  return {
    name: 'separate-vite-cache',
    hooks: {
      'astro:config:setup': ({ command, updateConfig }) => {
        const subdir = command === 'build' ? './node_modules/.vite-build' : './node_modules/.vite-dev';
        updateConfig({
          vite: {
            cacheDir: new URL(subdir, import.meta.url).pathname,
          },
        });
      },
    },
  };
}

export default defineConfig({
  site: 'https://bergd-api.vercel.app',
  // Code styling: Starlight default (starlight-dark/light): matches the theme.
  vite: {
    // Pre-bundle the animation libs up-front so the dep-optimizer hash stays
    // stable across restarts. Stale chunk hashes otherwise break Spotlight
    // hydration while the dev server is running ("error loading dynamically
    // imported module: motion_react.js?v=…").
    optimizeDeps: {
      include: ["motion", "motion/react"],
    },
    plugins: [replaceApiUrlPlugin()],
  },
  integrations: [
    separateViteCacheByCommand(),
    starlight({
      title: 'bergd-api',
      description: 'Universal Ethiopian Banking & Mobile Money REST API (Telebirr & CBE)',
      logo: {
        src: './src/assets/logo.svg',
        replacesTitle: true,
      },
      customCss: ['./src/styles/custom.css'],
      components: {
        ThemeProvider: './src/components/ThemeProvider.astro',
        Header: './src/components/Header.astro',
        Sidebar: './src/components/Sidebar.astro',
        MarkdownContent: './src/components/MarkdownContent.astro',
        MobileMenuFooter: './src/components/MobileMenuFooter.astro',
        Footer: './src/components/Footer.astro',
      },
      sidebar: [
        {
          label: 'Overview',
          items: [
            { label: 'Introduction', link: '/introduction' },
            { label: 'Authentication', link: '/authenticate' },
            { label: 'Send Money', link: '/money/sending' },
            { label: 'Receive & Verify', link: '/money/receiving' },
          ],
        },
        {
          label: 'Universal API Reference',
          items: [
            { label: 'Get Balance', link: '/reference/api/balance' },
            { label: 'Get Money Quote', link: '/reference/api/money-quote' },
            { label: 'Send Money', link: '/reference/api/money-send' },
            { label: 'Interbank Transfer', link: '/reference/api/money-bank-send' },
            { label: 'Available Banks', link: '/reference/api/banks' },
            { label: 'Verify Bank Account', link: '/reference/api/banks-verify' },
            { label: 'Get History', link: '/reference/api/history' },
            { label: 'Raw Gateway Pass-Through', link: '/reference/api/raw' },
          ],
        },
        {
          label: 'API Conventions',
          items: [
            { label: 'Response, Types & Errors', link: '/response' },
          ],
        },
        {
          label: 'Deployment & Operations',
          items: [
            { label: 'Deployment & Setup', link: '/reference/self-deploy' },
            { label: 'Security & Custody', link: '/reference/security' },
          ],
        },
      ],
    }),
    react(),
  ],
});
