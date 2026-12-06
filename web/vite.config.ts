import { defineConfig, type Plugin } from 'vite';

const DEFAULT_SITE_URL = 'https://simpnick6703.github.io/Video-Compression/';

/** Normalize a configured site URL to end with a single trailing slash. */
function normalizeSiteUrl(rawUrl: string | undefined): string {
  if (!rawUrl || !rawUrl.trim()) {
    return DEFAULT_SITE_URL;
  }
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`VITE_SITE_URL must use http or https (got ${parsed.protocol})`);
  }
  return parsed.href.endsWith('/') ? parsed.href : `${parsed.href}/`;
}

/** Rewrite absolute metadata/canonical site URLs when building for an alternate host. */
function rewriteSiteUrlPlugin(siteUrl: string): Plugin {
  return {
    name: 'rewrite-site-url',
    transformIndexHtml(html: string): string {
      if (siteUrl === DEFAULT_SITE_URL) {
        return html;
      }
      return html.replaceAll(DEFAULT_SITE_URL, siteUrl);
    },
  };
}

const resolvedSiteUrl = normalizeSiteUrl(process.env.VITE_SITE_URL);

export default defineConfig({
  base: './',
  plugins: [rewriteSiteUrlPlugin(resolvedSiteUrl)],
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    exclude: ['@ffmpeg/ffmpeg', '@ffmpeg/util'],
  },
});
