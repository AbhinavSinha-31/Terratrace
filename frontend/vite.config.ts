import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv, searchForWorkspaceRoot, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Dev server: /api is proxied to the TERRATRACE backend (default 127.0.0.1:8001).
// Override with TT_API_PROXY; it is read here only (not a VITE_ variable), so it never reaches the browser.
const apiTarget = process.env.TT_API_PROXY || 'http://127.0.0.1:8001';
const DEV_PORT = 5173;

/**
 * "localhost" resolves to ::1 first on Windows, but the dev server binds only 127.0.0.1 (binding "::" or 0.0.0.0
 * would expose it to the LAN). This forwards [::1]:5173 to 127.0.0.1:5173 at the TCP level (HMR websockets
 * included), so http://localhost:5173 and http://127.0.0.1:5173 both work and the server stays loopback-only.
 */
function ipv6LoopbackForward(): Plugin {
  return {
    name: 'tt-ipv6-loopback-forward',
    apply: 'serve',
    configureServer(server) {
      const fwd = net.createServer((client) => {
        const upstream = net.connect(DEV_PORT, '127.0.0.1');
        client.pipe(upstream).pipe(client);
        client.on('error', () => upstream.destroy());
        upstream.on('error', () => client.destroy());
      });
      fwd.on('error', (e: NodeJS.ErrnoException) => {
        // IPv6 disabled, or ::1:5173 already taken: 127.0.0.1 still works, so warn and carry on.
        server.config.logger.warn(`[::1]:${DEV_PORT} forward unavailable (${e.code}); use http://127.0.0.1:${DEV_PORT}`);
      });
      fwd.listen(DEV_PORT, '::1');
      server.httpServer?.once('close', () => fwd.close());
    },
  };
}

/**
 * Production builds: link-preview tags need ABSOLUTE URLs, so "/og-image.png" in index.html becomes VITE_SITE_URL +
 * "/og-image.png" (left relative when VITE_SITE_URL is unset). Also warns when no backend URL is configured: the
 * bundle then calls "/api" on its own host, which only works when the backend serves the frontend (single-port mode).
 */
function productionSiteConfig(env: Record<string, string>): Plugin {
  const site = (env.VITE_SITE_URL || '').replace(/\/+$/, '');
  return {
    name: 'tt-production-site-config',
    apply: 'build',
    configResolved(cfg) {
      if (!env.VITE_API_URL && !env.VITE_API_BASE) {
        cfg.logger.warn('[terratrace] VITE_API_URL is not set: the build will call /api on its own host. On Vercel, set VITE_API_URL to the backend URL.');
      }
    },
    transformIndexHtml(html) {
      if (!site) return html;
      return html
        .replaceAll('content="/og-image.png"', `content="${site}/og-image.png"`)
        .replace('<meta property="og:type"', `<meta property="og:url" content="${site}/" />\n    <meta property="og:type"`);
    },
  };
}

/**
 * Production builds leave out every featured area hidden in the repository's shared/published.json (the one flag per
 * area that the backend and src/lib/published.ts read too): its case-study folder (public/case-studies/<id>/ — normally
 * absent, since backend/scripts/export_city_case_studies.py writes a site copy only for published areas; the archival
 * copy is analysis/outputs/city-case-studies/<id>/) is deleted from the output if present, and its entry is removed from the
 * output's data/featured.json (the offline copy of the registry). The build then searches the output and FAILS if any
 * file of a hidden case study is still there. The dev server still serves everything (the app shows
 * "Analysis under review" for hidden areas either way).
 */
function excludeUnpublishedAreas(): Plugin {
  let outDir = '';
  return {
    name: 'tt-exclude-unpublished-areas',
    apply: 'build',
    configResolved(cfg) {
      outDir = path.resolve(cfg.root, cfg.build.outDir);
    },
    closeBundle() {
      const flags: Record<string, boolean> = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../shared/published.json', import.meta.url)), 'utf-8')).areas;
      const featuredPath = path.join(outDir, 'data', 'featured.json');
      const featured = JSON.parse(fs.readFileSync(featuredPath, 'utf-8'));
      const hidden = (featured.items as { id: string; case_study?: string }[]).filter((a) => flags[a.id] === false);
      const studies = hidden.map((a) => a.case_study).filter((c): c is string => !!c);
      for (const id of studies) fs.rmSync(path.join(outDir, 'case-studies', id), { recursive: true, force: true });
      featured.items = featured.items.filter((a: { id: string }) => flags[a.id] !== false);
      fs.writeFileSync(featuredPath, `${JSON.stringify(featured, null, 1)}\n`, 'utf-8');
      // Verify: no file of a hidden case study is left anywhere in the output.
      const left: string[] = [];
      const walk = (dir: string) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, e.name);
          if (e.isDirectory()) walk(p);
          const rel = path.relative(outDir, p).split(path.sep).join('/');
          if (studies.some((id) => rel === `case-studies/${id}` || rel.startsWith(`case-studies/${id}/`))) left.push(rel);
        }
      };
      walk(outDir);
      if (left.length) throw new Error(`[terratrace] hidden case-study files are still in the build: ${left.join(', ')}`);
      console.log(`[terratrace] hidden areas left out of the build: ${hidden.map((a) => a.id).join(', ') || 'none'}${studies.length ? ` (case studies: ${studies.join(', ')})` : ''}`);
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss(), ipv6LoopbackForward(), productionSiteConfig(loadEnv(mode, process.cwd(), 'VITE_')), excludeUnpublishedAreas()],
  server: {
    // IPv4 loopback: Node's default "localhost" can bind only ::1, which refuses http://127.0.0.1:5173.
    host: '127.0.0.1',
    port: DEV_PORT,
    strictPort: true,   // fail loudly if 5173 is taken instead of silently moving to another port
    // The repository's shared/ files (limits.json, published.json; read by the backend too) sit outside this folder: allow the dev server to serve them.
    fs: { allow: [searchForWorkspaceRoot(process.cwd()), fileURLToPath(new URL('../shared', import.meta.url))] },
    proxy: {
      '/api': { target: apiTarget, changeOrigin: true },
    },
  },
  build: {
    chunkSizeWarningLimit: 1600,
    rollupOptions: {
      output: {
        // Only the libraries' own modules go into these chunks. Rollup's shared CommonJS helper gets a tiny chunk of
        // its own: otherwise it lands in the maplibre chunk and the entry imports (and preloads) all of MapLibre.
        manualChunks(id) {
          if (id.includes('commonjsHelpers')) return 'cjs-helpers';
          if (id.includes('/node_modules/maplibre-gl/')) return 'maplibre';
          if (id.includes('/node_modules/echarts/') || id.includes('/node_modules/zrender/')) return 'echarts';
          return undefined;
        },
      },
    },
  },
}));
