<template>
  <div class="editor-page" :inert="sessionLocked" :class="{ locked: sessionLocked }">
    <TopToolbar @save="onSave" @save-as="openCopy" />
    <div v-if="project.arrowWarning" class="arrow-warning" role="alert">
      <span>{{ project.arrowWarning }}</span>
      <button @click="project.dismissArrowWarning">知道了</button>
    </div>
    <dialog ref="copyDialog" class="copy-dialog" aria-labelledby="copy-title" @keydown.stop
      @cancel="project.isSaving && $event.preventDefault()">
      <form @submit.prevent="submitCopy">
        <h2 id="copy-title">另存为新工程</h2>
        <p>包含当前未保存的修改。另存后打开副本，原工程和历史保持不变。</p>
        <label>新工程名称
          <input v-model="copyName" required maxlength="100" autofocus :disabled="project.isSaving" />
        </label>
        <p v-if="copyError" role="alert">{{ copyError }}</p>
        <footer>
          <button type="button" :disabled="project.isSaving" @click="copyDialog?.close()">取消</button>
          <button type="submit" :disabled="!copyName.trim() || project.isSaving">{{ project.isSaving ? '另存中…' : '另存并打开' }}</button>
        </footer>
      </form>
    </dialog>

    <div class="editor-body">
      <LeftAssetPanel />

      <div class="editor-center">
        <div v-if="loading" class="loading-overlay">
          <LoaderIcon :size="28" class="spin" />
          <span>加载项目中…</span>
        </div>
        <div v-else-if="loadError" class="error-overlay">
          <CircleAlertIcon :size="32" class="error-icon" />
          <div class="error-text">{{ loadError }}</div>
          <button class="back-btn" @click="backToDashboard">
            <ArrowLeftIcon :size="14" /> 返回工作台
          </button>
        </div>
        <ThreeViewport v-else ref="viewport" :deletion-preview="deleteDialog?.segmentIds" @request-delete="deleteDialog?.open($event)" />
      </div>

      <RightPropertyPanel @reports="reports?.open()" @request-delete="deleteDialog?.open($event)" />
    </div>

    <BottomTimeline @reports="reports?.open()" />
    <ReportDialog ref="reports" :capture="() => viewport?.captureHeatmap()" />
    <RoadDeleteDialog ref="deleteDialog" />

    <div
      v-if="editor.notification"
      class="toast"
      :class="editor.notification.type"
      :role="editor.notification.type === 'error' ? 'alert' : 'status'"
      @click="editor.dismissNotification(editor.notification.id)"
    >
      <CircleXIcon v-if="editor.notification.type === 'error'" :size="16" />
      <TriangleAlertIcon v-else-if="editor.notification.type === 'warning'" :size="16" />
      <InfoIcon v-else-if="editor.notification.type === 'info'" :size="16" />
      <CheckCircleIcon v-else :size="16" />
      <span class="toast-type">{{ notificationLabel(editor.notification.type) }}</span>
      <span>{{ editor.notification.message }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount } from 'vue'
import { useRoute, useRouter, onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router'
import {
  LoaderIcon,
  CircleAlertIcon,
  ArrowLeftIcon,
  CircleXIcon,
  TriangleAlertIcon,
  InfoIcon,
  CheckCircleIcon,
} from '@lucide/vue'
import TopToolbar from '@/components/toolbar/TopToolbar.vue'
import LeftAssetPanel from '@/components/panels/LeftAssetPanel.vue'
import RightPropertyPanel from '@/components/panels/RightPropertyPanel.vue'
import RoadDeleteDialog from '@/components/panels/RoadDeleteDialog.vue'
import ReportDialog from '@/components/panels/ReportDialog.vue'
import BottomTimeline from '@/components/panels/BottomTimeline.vue'
import ThreeViewport from '@/components/viewport/ThreeViewport.vue'
import { useEditorStateStore, type NotificationType } from '@/stores/editorStateStore'
import { useProjectStore } from '@/stores/projectStore'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { useSimulationStore } from '@/stores/simulationStore'
import { historyStack } from '@/commands/HistoryStack'
import { disposeWorkers } from '@/workers'
import { sessionLocked } from '@/api/client'

const route = useRoute()
const router = useRouter()
const editor = useEditorStateStore()
const project = useProjectStore()
const road = useRoadNetworkStore()
const rules = useTrafficRuleStore()
const sim = useSimulationStore()

const viewport = ref<InstanceType<typeof ThreeViewport>>()
const reports = ref<InstanceType<typeof ReportDialog>>()
const loading = ref(true)
const deleteDialog = ref<InstanceType<typeof RoadDeleteDialog>>()
const loadError = ref('')
let isEditorUnmounted = false
const copyDialog = ref<HTMLDialogElement>()
const copyName = ref('')
const copyError = ref('')
let savedCopyId: string | undefined

function openCopy(): void {
  if (project.isSaving || !project.currentProject) return
  copyName.value = project.currentProject.name.slice(0, 95) + ' - 副本'
  copyError.value = ''
  copyDialog.value?.showModal()
  copyDialog.value?.querySelector('input')?.select()
}

async function submitCopy(): Promise<void> {
  if (project.isSaving) return
  copyError.value = ''
  try {
    const copy = await project.saveAs(copyName.value)
    if (!copy || isEditorUnmounted) return
    savedCopyId = copy.id
    await router.push('/editor/' + copy.id)
  } catch (err) {
    copyError.value = err instanceof Error ? err.message : '另存失败'
  } finally {
    savedCopyId = undefined
  }
}

function resetHistoryState(): void {
  historyStack.clear()
  editor.updateHistoryState(-1, 0)
}

function clearHistorySession(): void {
  const sessionId = editor.historySessionId
  if (sessionId !== null) historyStack.endSession(sessionId)
  editor.setHistorySession(null)
}

onMounted(async () => {
  isEditorUnmounted = false
  clearHistorySession()
  resetHistoryState()
  const sessionId = historyStack.startSession()
  editor.setHistorySession(sessionId)
  historyStack.setOnChange((pointer, length) => editor.updateHistoryState(pointer, length))
  historyStack.setOnMutation(() => {
    if (!loading.value && project.currentProject) {
      project.markDirty()
    }
  })

  const id = route.params.projectId as string
  if (!id) {
    loadError.value = '缺少项目 ID'
    loading.value = false
    return
  }
  try {
    await project.loadProject(id)
    if (isEditorUnmounted) return
  } catch (err) {
    if (isEditorUnmounted) return
    loadError.value = err instanceof Error ? err.message : '加载失败'
  } finally {
    if (!isEditorUnmounted) loading.value = false
  }
  window.addEventListener('keydown', onGlobalKeyDown)
  window.addEventListener('beforeunload', onBeforeUnload)
})

function onBeforeUnload(event: BeforeUnloadEvent): void {
  if (!project.isDirty) return
  event.preventDefault()
  event.returnValue = true
}

function confirmLeave(): boolean {
  return !project.isDirty || confirm('当前项目有未保存的修改，确认离开？')
}

onBeforeRouteLeave(confirmLeave)
onBeforeRouteUpdate((to, from) => to.params.projectId === from.params.projectId ||
  (savedCopyId !== undefined && to.params.projectId === savedCopyId) || confirmLeave())

onBeforeUnmount(() => {
  isEditorUnmounted = true
  window.removeEventListener('keydown', onGlobalKeyDown)
  window.removeEventListener('beforeunload', onBeforeUnload)
  editor.dismissNotification()
  disposeWorkers()
  road.clear()
  rules.clear()
  sim.reset()
  project.setCurrentProject(null)
  clearHistorySession()
  resetHistoryState()
  historyStack.clearCallbacks()
})

function notificationLabel(type: NotificationType): string {
  const labels: Record<NotificationType, string> = {
    error: '错误',
    warning: '警告',
    info: '提示',
    success: '完成',
  }
  return labels[type]
}

async function onSave(): Promise<void> {
  if (!project.currentProject || project.isSaving) return
  try {
    await project.saveProject()
    if (isEditorUnmounted) return
    if (project.isDirty) {
      editor.showNotification({ type: 'warning', message: '已保存提交时的版本，后续修改仍需保存' })
    } else {
      editor.showNotification({ type: 'success', message: '项目已保存', durationMs: 2500 })
    }
  } catch (err) {
    if (!isEditorUnmounted) editor.setError(err instanceof Error ? err.message : '保存失败')
  }
}

function onGlobalKeyDown(event: KeyboardEvent): void {
  if (sessionLocked.value) return
  if ((event.ctrlKey || event.metaKey) && event.key === 's') {
    event.preventDefault()
    void onSave()
  }
}

function backToDashboard(): void {
  void router.push('/dashboard')
}
</script>

<style scoped>
.locked, .locked :deep(dialog) { visibility: hidden; }
.arrow-warning {
  display: flex; align-items: center; justify-content: center; gap: 12px;
  overflow-wrap: anywhere; padding: 6px 12px; background: #433520; color: #ffdc92;
}
.arrow-warning button { flex: none; border: none; background: transparent; color: inherit; text-decoration: underline; }
.copy-dialog {
  margin: auto; padding: 24px; width: min(400px, 92vw); border-radius: 8px;
  background: var(--color-bg-panel); color: var(--color-text-primary); border: 1px solid var(--color-border);
  font-size: 13px;
}
.copy-dialog::backdrop { background: rgb(0 0 0 / 55%); }
.copy-dialog h2 { font-size: 16px; }
.copy-dialog p { color: var(--color-text-muted); margin: 14px 0; line-height: 1.6; }
.copy-dialog p[role=alert] { color: #ff9999; }
.copy-dialog input { display: block; width: 100%; padding: 8px; margin-top: 6px; }
.copy-dialog footer { display: flex; justify-content: flex-end; gap: 10px; margin-top: 20px; }
.copy-dialog button { border-radius: 4px; padding: 7px 14px; background: #4a5160; color: white; }
.copy-dialog button[type=submit] { background: #2c5d99; }
.copy-dialog button:disabled { opacity: .5; }
.editor-page {
  display: flex; flex-direction: column;
  height: 100%; width: 100%;
  background: var(--color-bg-page);
  overflow: hidden;
}
.editor-body {
  flex: 1; display: flex;
  min-height: 0;
}
.editor-center {
  flex: 1; position: relative;
  display: flex;
  background: #0e1115;
  min-width: 0;
}
.loading-overlay,
.error-overlay {
  position: absolute; inset: 0;
  display: flex; flex-direction: column;
  align-items: center; justify-content: center;
  color: var(--color-text-muted);
  font-size: 14px;
  gap: 12px;
}
.loading-overlay .spin { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
.error-icon { color: var(--color-warning); }
.error-text { color: #e89090; }
.back-btn {
  display: inline-flex; align-items: center; gap: 4px;
  margin-top: 6px; padding: 6px 16px;
  background: var(--color-accent-bg); border: none; color: #fff;
  border-radius: var(--radius-md); font-size: 12px;
}
.back-btn:hover { background: #356eb0; }
.toast {
  position: fixed; bottom: 20px; left: 50%;
  display: flex; align-items: center; gap: 8px;
  transform: translateX(-50%);
  max-width: min(640px, calc(100vw - 32px));
  padding: 9px 18px;
  color: #fff; font-size: 12px;
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-md);
  cursor: pointer; z-index: 1000;
  animation: slideUp var(--duration-normal) var(--ease-out);
}
.toast.error { background: rgba(161, 60, 60, 0.95); }
.toast.warning { background: rgba(194, 128, 38, 0.96); }
.toast.info { background: rgba(44, 93, 153, 0.96); }
.toast.success { background: rgba(55, 132, 91, 0.96); }
.toast-type {
  font-weight: 700;
  white-space: nowrap;
}
@keyframes slideUp {
  from { transform: translate(-50%, 20px); opacity: 0; }
  to { transform: translate(-50%, 0); opacity: 1; }
}
</style>
