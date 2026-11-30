import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';

function copyDirRecursive(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function bioTailrStaticCopyPlugin() {
  return {
    name: 'biotailr-static-copy',
    closeBundle() {
      const root = process.cwd();
      const outDir = path.join(root, 'dist');
      copyDirRecursive(path.join(root, 'assets'), path.join(outDir, 'assets'));
      copyDirRecursive(path.join(root, 'downloads'), path.join(outDir, 'downloads'));
      copyDirRecursive(path.join(root, 'node_modules', 'pdfjs-dist', 'cmaps'), path.join(outDir, 'cmaps'));
      copyDirRecursive(path.join(root, 'resume html'), path.join(outDir, 'resume html'));
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [bioTailrStaticCopyPlugin()],
  optimizeDeps: {
    exclude: ['mupdf', '@huggingface/transformers'],
  },
  worker: {
    format: 'es',
  },
  assetsInclude: ['**/*.wasm'],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    chunkSizeWarningLimit: 3500,
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        studio: path.resolve(__dirname, 'studio.html'),
        atsRules: path.resolve(__dirname, 'ats-rules.html'),
        download: path.resolve(__dirname, 'download.html'),
        extension: path.resolve(__dirname, 'extension.html'),
      },
    },
  },
});
