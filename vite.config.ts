import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'path'

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  worker: {
    format: 'es',
  },
  server: {
    port: 5173,
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    proxy: {
      '/api': {
        target: 'http://localhost:8080',
        // 手测启动器会覆盖代理目标。转发到本机时保留浏览器的 Host 和 Origin，
        // 让 Spring 按实际页面端口识别同源请求，异源请求仍由后端校验。
        configure(_proxy, options) {
          if (typeof options.target === 'string' &&
              ['localhost', '127.0.0.1', '[::1]'].includes(new URL(options.target).hostname)) {
            options.changeOrigin = false
          }
        },
      },
    },
  },
  build: {
    target: 'esnext',
    rollupOptions: {
      output: {
        manualChunks: {
          three: ['three'],
          vendor: ['vue', 'pinia', 'vue-router', 'axios'],
        },
      },
    },
  },
  optimizeDeps: {
    include: ['three/examples/jsm/loaders/GLTFLoader.js'],
    exclude: ['comlink'],
  },
})
