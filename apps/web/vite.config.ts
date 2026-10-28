import { cpSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const require = createRequire(import.meta.url);
const pdfjsRoot = path.dirname(require.resolve('pdfjs-dist/package.json'));

/**
 * pdf.js의 CMap(한글·CJK 글꼴 매핑)과 표준 글꼴을 /pdfjs/* 로 제공한다.
 * 개발 서버는 node_modules에서 직접 서빙하고, 빌드 시 dist로 복사한다.
 */
function pdfjsAssets(): Plugin {
  const dirs = ['cmaps', 'standard_fonts'] as const;
  return {
    name: 'chakchak-pdfjs-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url?.split('?')[0] ?? '';
        const m = /^\/pdfjs\/(cmaps|standard_fonts)\/([A-Za-z0-9._-]+)$/.exec(url);
        if (!m) return next();
        const file = path.join(pdfjsRoot, m[1]!, m[2]!);
        if (!existsSync(file) || !statSync(file).isFile()) {
          res.statusCode = 404;
          return res.end();
        }
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.end(readFileSync(file));
      });
    },
    closeBundle() {
      const out = path.resolve('dist/pdfjs');
      mkdirSync(out, { recursive: true });
      for (const d of dirs) cpSync(path.join(pdfjsRoot, d), path.join(out, d), { recursive: true });
    },
  };
}

export default defineConfig({
  plugins: [react(), pdfjsAssets()],
  server: {
    port: 5173,
    host: true,
    proxy: { '/api': { target: 'http://localhost:3000', changeOrigin: false, ws: true } },
  },
});
