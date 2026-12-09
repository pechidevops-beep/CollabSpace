import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react-swc';

const proxyTarget = process.env.VITE_DEV_PROXY_TARGET || 'http://localhost:4000';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: proxyTarget,
        changeOrigin: true,
      },
      '/health': {
        target: proxyTarget,
        changeOrigin: true,
      },
      '/runtimes': {
        target: proxyTarget,
        changeOrigin: true,
      },
    },
  },
});
