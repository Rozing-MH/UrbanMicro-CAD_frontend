<template>
  <EditorView v-if="ready" />
  <main v-else class="catalog-status">
    <span v-if="!error">正在加载系统模板…</span>
    <template v-else>
      <p role="alert">{{ error }}</p>
      <button @click="load">重试</button>
      <RouterLink to="/dashboard">返回工作台</RouterLink>
    </template>
  </main>
</template>

<script setup lang="ts">
import { defineAsyncComponent, ref, onBeforeUnmount } from 'vue'
import { useCatalogStore } from '@/stores/catalogStore'

const catalog = useCatalogStore()
onBeforeUnmount(catalog.close)

const EditorView = defineAsyncComponent(()=>import('./EditorView.vue'))
const ready = ref(false)
const error = ref('')

async function load() {
  error.value = ''
  try {
    await catalog.open()
    ready.value = true
  } catch (e) {
    error.value = e instanceof Error ? e.message : '系统模板加载失败'
  }
}

void load()
</script>

<style scoped>
.catalog-status { display:flex; align-items:center; justify-content:center; gap:16px; height:100vh; }
</style>
