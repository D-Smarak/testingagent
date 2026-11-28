import {defineConfig} from 'vite';
import tailwindcss from '@tailwindcss/vite';

// M9 9F: Tailwind v4 compiled at build time and bundled locally (no CDN fonts/scripts; loopback CSP stays strict).
export default defineConfig({plugins: [tailwindcss()], build: {outDir: 'dist', emptyOutDir: true}});
