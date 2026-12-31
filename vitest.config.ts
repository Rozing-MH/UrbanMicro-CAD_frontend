import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'path'

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  server: { fs: { allow: [__dirname, resolve(__dirname,'../Backend/scripts/catalog')] } },
  test: {
    globals: true,
    setupFiles: ['./src/__tests__/systemSections.ts'],
    environment: 'happy-dom',
    include: ['src/__tests__/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: [
        'src/types/evaluation.ts',
        'src/services/csvExport.ts',
        'src/services/evaluationBridge.ts',
        'src/services/ruleValidation.ts',
        'src/services/topologyHealingService.ts',
        'src/domain/scene-serializer/**/*.ts',
      ],
    },
  },
})
