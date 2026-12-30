import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, Plugin } from 'vite';

function taizDataSourcePlugin(): Plugin {
  const dataSourceDir = path.resolve(__dirname, 'data/source');

  return {
    name: 'taiz-data-source-static',
    configureServer(server) {
      server.middlewares.use('/data/source', (req, res, next) => {
        const cleanUrl = (req.url ?? '').split('?')[0].replace(/^\/+/, '');
        if (!cleanUrl || cleanUrl.includes('..')) {
          return next();
        }
        const targetFile = path.join(dataSourceDir, cleanUrl);
        if (fs.existsSync(targetFile) && fs.statSync(targetFile).isFile()) {
          res.setHeader('Content-Type', 'application/geo+json; charset=utf-8');
          fs.createReadStream(targetFile).pipe(res);
          return;
        }
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'GeoJSON source not found in data/source/' }));
      });
    },
    writeBundle() {
      if (!fs.existsSync(dataSourceDir)) return;
      const outDir = path.resolve(__dirname, 'dist/data/source');
      fs.mkdirSync(outDir, { recursive: true });
      for (const entry of fs.readdirSync(dataSourceDir)) {
        const src = path.join(dataSourceDir, entry);
        if (fs.statSync(src).isFile()) {
          fs.copyFileSync(src, path.join(outDir, entry));
        }
      }
    },
  };
}

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss(), taizDataSourcePlugin()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
