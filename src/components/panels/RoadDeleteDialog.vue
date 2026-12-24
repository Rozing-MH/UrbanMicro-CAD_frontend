<template>
  <dialog ref="dialog" aria-labelledby="delete-title" class="delete-dialog"
    @keydown.stop @keydown.ctrl.s.prevent @keydown.meta.s.prevent
    @contextmenu.prevent="cancel" @close="pending = null">
    <template v-if="pending">
      <h2 id="delete-title"><Trash2Icon :size="19" /> 确认删除所选内容？</h2>
      <p class="totals">将删除 {{ pending.impact.segments }} 条路段、{{ pending.impact.lanes }} 条车道、{{ pending.impact.nodes }} 个节点</p>
      <p v-if="pending.impact.connected" class="warning">
        其中 {{ pending.impact.connected }} 条路段因连接所选节点而一并删除，可能延伸到选框外。
      </p>
      <div v-if="removed.length" class="impacts">
        <h3>一并移除</h3>
        <ul>
          <li v-for="item in removed" :key="item.label">{{ item.label }} × {{ item.count }}</li>
        </ul>
      </div>
      <p v-else>没有需要移除的关联规则或 OD。</p>
      <p v-if="pending.impact.changedLights">将调整 {{ pending.impact.changedLights }} 组信控的相位或传感器。</p>
      <p v-if="pending.impact.rebuilt">将重算 {{ pending.impact.rebuilt }} 个相邻节点的边界。</p>
      <footer>
        <span>可用 Ctrl+Z 撤销</span>
        <button autofocus @click="cancel">取消</button>
        <button class="confirm" @click="commit">确认删除</button>
      </footer>
    </template>
  </dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, shallowRef } from 'vue'
import { Trash2Icon } from '@lucide/vue'
import { BatchDeleteCommand, type DeleteImpact, type DeleteTargets } from '@/commands/deleteRoadCommand'
import { historyStack, type HistorySessionId } from '@/commands/HistoryStack'
import { useEditorStateStore } from '@/stores/editorStateStore'

const editor = useEditorStateStore()
const dialog = ref<HTMLDialogElement>()
const pending = shallowRef<{
  command: BatchDeleteCommand
  impact: DeleteImpact
  session: HistorySessionId
} | null>(null)
const removed = computed(() => {
  const impact = pending.value?.impact
  if (!impact) return []
  return [
    { label: '车道连接器', count: impact.connectors },
    { label: '车道限制', count: impact.restrictions },
    { label: '车道箭头', count: impact.arrows },
    { label: '转向限制', count: impact.turns },
    { label: '信号灯', count: impact.lights },
    { label: '人行横道', count: impact.crosswalks },
    { label: 'OD 对', count: impact.pairs },
  ].filter(item => item.count > 0)
})

async function open({ segmentIds, nodeIds }: DeleteTargets): Promise<void> {
  const session = editor.historySessionId
  if (pending.value || session === null || (!segmentIds.length && !nodeIds.length)) return
  try {
    const command = new BatchDeleteCommand(segmentIds, nodeIds)
    pending.value = { command, session, impact: command.preview() }
    await nextTick()
    if (historyStack.isSessionActive(session)) dialog.value?.showModal()
    else pending.value = null
  } catch (err) {
    pending.value = null
    editor.setError(err instanceof Error ? err.message : '无法预览删除范围')
  }
}

function cancel(): void {
  dialog.value?.close()
}

async function commit(): Promise<void> {
  const request = pending.value
  if (!request || !dialog.value?.open) return
  dialog.value.close()
  try {
    await historyStack.execute(request.command, request.session)
    if (historyStack.isSessionActive(request.session)) editor.clearError()
  } catch (err) {
    editor.setError(err instanceof Error ? err.message : '删除失败')
  }
}

const segmentIds = computed(() => pending.value?.impact.segmentIds)
defineExpose({ open, segmentIds })
</script>

<style scoped>
.delete-dialog {
  margin: auto;
  width: min(360px, 90vw);
  border: 1px solid #424955;
  border-radius: 10px;
  padding: 20px;
  background: #1f232b;
  color: #e5e9f0;
  box-shadow: 0 12px 40px #0006;
  font-size: 13px;
}
@media (min-width: 950px) {
  .delete-dialog { margin-left: 18px; }
}
.delete-dialog::backdrop { background: #05090f55; }
h2, footer { display: flex; align-items: center; gap: 10px; }
h2 { margin: 0 0 14px; font-size: 16px; }
h2 svg { color: #ff817e; }
p { margin: 6px 0; color: #adb8c8; line-height: 1.6; }
.totals { color: #f3f5fa; font-weight: 500; }
.warning { color: #ffd092; }
.impacts { margin: 12px 0; padding: 12px; background: #171b21; border-radius: 6px; }
h3 { margin: 0 0 8px; font-size: 12px; color: #adb8c8; }
ul { margin: 0; padding: 0; list-style: none; display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
footer { margin-top: 18px; flex-wrap: wrap; }
footer span { flex: 1; font-size: 12px; color: #a4afbe; }
button { border: none; border-radius: 5px; padding: 7px 14px; background: #343c49; color: white; cursor: pointer; }
button:focus-visible { outline: 2px solid #86bdff; outline-offset: 2px; }
button:hover { filter: brightness(1.15); }
.confirm { background: #bd3a3d; }
</style>
