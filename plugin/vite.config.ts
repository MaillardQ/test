import { defineConfig } from 'vite'

export default defineConfig({
  base: './', // chemins relatifs, requis pour le paquet .ehpk
  build: { target: 'es2022', outDir: 'dist', emptyOutDir: true },
  esbuild: { target: 'es2022' },
})
