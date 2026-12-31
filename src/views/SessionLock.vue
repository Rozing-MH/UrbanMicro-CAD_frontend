<template>
  <dialog ref="dialog" aria-labelledby="session-title" @cancel.prevent @keydown.stop @keyup.stop>
    <h2 id="session-title">工程已锁定</h2>
    <template v-if="ownerId">
      <p>登录已失效或已切换。当前工程和撤销记录仅保留在本页，请勿刷新或关闭。恢复后请核对版本并手动保存。</p>
      <form @submit.prevent="resume">
        <template v-if="!hasSharedLogin">
          <label>用户名<input v-model="username" required autocomplete="username" /></label>
          <label>密码<input v-model="password" required type="password" autocomplete="current-password" /></label>
        </template>
        <p v-if="error" role="alert">{{ error }}</p>
        <button :disabled="busy">{{ hasSharedLogin ? '验证当前登录' : '重新登录' }}</button>
      </form>
    </template>
    <p v-else>登录状态已变化，请返回工作台重新打开工程。</p>
    <button class="exit" :disabled="busy" @click="leave">{{ project.isDirty ? '放弃草稿并离开' : '离开编辑器' }}</button>
  </dialog>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { isAxiosError } from 'axios'
import { authApi } from '@/api/authApi'
import { hasSharedLogin } from '@/api/client'
import { useProjectStore } from '@/stores/projectStore'
import { useEditorStateStore } from '@/stores/editorStateStore'

const project = useProjectStore()
const ownerId = computed(() => project.currentProject?.ownerId)
const dialog = ref<HTMLDialogElement>()
const username = ref('')
const password = ref('')
const busy = ref(false)
const error = ref('')
onMounted(() => dialog.value?.showModal())
watch(hasSharedLogin, () => {
  error.value = ''
  password.value = ''
})

async function resume() {
  if (!ownerId.value || busy.value) return
  busy.value = true
  error.value = ''
  try {
    if (hasSharedLogin.value) await authApi.resume(ownerId.value)
    else await authApi.login({ username: username.value, password: password.value }, ownerId.value)
    useEditorStateStore().showNotification({
      type: 'info', message: '已恢复原账号。请核对工程版本，未保存的修改需手动保存。', durationMs: 6000,
    })
  } catch (err) {
    error.value = isAxiosError(err) ? (err.response?.data?.message || '登录验证失败，请重试')
      : err instanceof Error ? err.message : '登录验证失败'
  } finally {
    password.value = ''
    busy.value = false
  }
}

function leave() {
  // 走整页导航以清除旧账号状态，未保存时仍由编辑器的 beforeunload 保护。
  window.location.replace(hasSharedLogin.value ? '/dashboard' : '/login')
}
</script>

<style scoped>
dialog {
  margin: auto; width: min(400px, 92vw); padding: 28px; border-radius: 10px;
  color: var(--color-text-primary); background: var(--color-bg-panel); border: 1px solid var(--color-border);
}
dialog::backdrop { background: var(--color-bg-page); }
h2 { font-size: 18px; }
p { line-height: 1.7; margin: 14px 0; color: var(--color-text-secondary); }
[role=alert] { color: #f19797; }
label { display: grid; gap: 6px; margin-top: 12px; }
input, button { padding: 9px; }
button { width: 100%; margin-top: 14px; border-radius: 4px; background: #346799; border: 0; color: white; }
.exit { background: transparent; color: var(--color-text-secondary); }
</style>
