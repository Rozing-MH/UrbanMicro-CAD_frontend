<template>
  <dialog ref="dialog" aria-labelledby="report-title" @keydown.stop @cancel="busy && $event.preventDefault()">
    <header>
      <h2 id="report-title">评估导出与归档</h2>
      <button :disabled="busy" @click="dialog?.close()">关闭</button>
    </header>
    <section v-if="end">
      <h3>最近完整时段 · {{ end - METRIC_WINDOW_SECONDS }}–{{ end }} 秒</h3>
      <p>单独下载 CSV 只保存在本机。导出 PDF 会一并归档本窗轨迹、指标、仿真参数和热力图。路段估算不计入信控评级。</p>
      <div class="actions">
        <button :disabled="busy" @click="run(() => save('trajectory'))">车辆轨迹 CSV</button>
        <button :disabled="busy" @click="run(() => save('metrics'))">评估指标 CSV</button>
        <button class="primary" :disabled="busy" @click="run(() => save('pdf'))">导出 PDF 并归档</button>
      </div>
    </section>
    <p v-else>仿真满 {{ METRIC_WINDOW_SECONDS }} 秒后可导出本次结果。</p>
    <p v-if="error" role="alert">
      {{ error.message }}
      <button v-if="!(error instanceof ArchiveSizeError)" :disabled="busy" @click="run(retry)">重试</button>
    </p>
    <p v-else-if="busy" role="status">正在处理…</p>
    <p v-else-if="notice" role="status">{{ notice }}</p>
    <header>
      <h3>工程归档 · {{ total }}</h3>
      <button :disabled="busy" @click="run(() => refresh(1))">刷新</button>
    </header>
    <p v-if="!rows.length && !busy && !error">暂无归档</p>
    <div v-for="row in rows" :key="row.id" class="entry">
      <div>
        <strong>{{ row.projectVersion ? 'v'+row.projectVersion+' · '+(row.windowEnd-METRIC_WINDOW_SECONDS)+'–'+row.windowEnd+' 秒' : '旧版' }}</strong>
        · {{ row.networkLOS ? 'LOS '+row.networkLOS+' · '+row.averageDelay?.toFixed(1)+' 秒/车' : '无评级' }}
        <small>{{ new Date(row.createdAt).toLocaleString() }}</small>
      </div>
      <button v-if="row.trajectoryCount" :disabled="busy" @click="run(() => reopenTrajectory(row))">轨迹 CSV</button>
      <button v-if="row.projectVersion" :disabled="busy" @click="run(() => reopen(row,false))">指标 CSV</button>
      <button :disabled="busy" @click="run(() => reopen(row,true))">下载 PDF</button>
    </div>
    <footer v-if="total > 5">
      <button :disabled="busy || page === 1" @click="run(() => refresh(page-1))">上一页</button>
      {{ page }} / {{ Math.ceil(total/5) }}
      <button :disabled="busy || page*5 >= total" @click="run(() => refresh(page+1))">下一页</button>
    </footer>
  </dialog>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import { ArchiveSizeError, reportApi, type ReportSummary } from '@/api/reportApi'
import { useProjectStore } from '@/stores/projectStore'
import { useSimulationStore } from '@/stores/simulationStore'
import { useEvaluationStore } from '@/stores/evaluationStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { downloadBlob, metricsCsv, trajectoryCsv } from '@/services/csvExport'
import { METRIC_WINDOW_SECONDS } from '@/types/simulation'

const props = defineProps<{capture: () => {image: string; legend: string} | undefined}>()
const project = useProjectStore()
const sim = useSimulationStore()
const evaluation = useEvaluationStore()
const rules = useTrafficRuleStore()
const end = computed(() => sim.stats.windowEnd)
const dialog = ref<HTMLDialogElement>()
const rows = ref<ReportSummary[]>([])
const total = ref(0)
const page = ref(1)
const busy = ref(false)
const error = shallowRef<Error>()
const notice = ref('')
let retry: () => Promise<void>

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = undefined
  notice.value = ''
  retry = action
  try {
    await action()
  } catch (e) {
    error.value = e instanceof ArchiveSizeError ? e :
      new Error('操作失败，' + (e instanceof Error ? e.message : '请检查网络连接'))
  } finally {
    busy.value = false
  }
}

async function refresh(target: number) {
  const id = project.currentProject?.id
  if (!id) return
  const result = await reportApi.list(id,target)
  rows.value = result.items
  total.value = result.total
  page.value = target
}

function open() {
  rows.value = []
  total.value = 0
  dialog.value?.showModal()
  void run(async () => {
    if (sim.isRunning) await sim.pause()
    await refresh(1)
  })
}
defineExpose({open})

async function save(kind: 'trajectory' | 'metrics' | 'pdf') {
  const input = rules.simulationInput(sim.odMatrix,sim.vehicleMix)
  if (!sim.matchesInput(input.topology,input.rules)) throw Error('场景已变化，请重新运行仿真')
  const meta = project.currentProject
  const context = {
    projectId: meta?.id ?? '本地', projectVersion: project.isDirty ? null : meta?.version ?? null,
    windowEnd: end.value,
  }
  const suffix = '_' + context.projectId + '_' + context.windowEnd + 's'
  if (kind === 'trajectory') {
    const samples = await sim.trajectory(context.windowEnd)
    if (!samples.length) throw Error('本窗无车辆轨迹，请选择有车的时段')
    downloadBlob(trajectoryCsv(context,samples),'车辆轨迹'+suffix+'.csv')
    return
  }
  const data = evaluation.reportMetrics()
  if (!data.laneMetrics.length || data.laneMetrics.some(l => l.windowEnd !== context.windowEnd)) {
    throw Error('统计时段已变化，请重新运行仿真')
  }
  if (kind === 'metrics') {
    downloadBlob(metricsCsv(context,data),'评估指标'+suffix+'.csv')
    return
  }
  if (!context.projectVersion || project.isSaving) throw Error('请先保存工程再归档')
  const shot = props.capture()
  if (!shot?.image) throw Error('无法截取热力图')
  const samples = await sim.trajectory(context.windowEnd)
  if (project.isDirty || project.currentProject?.id!==context.projectId ||
      project.currentProject?.version!==context.projectVersion) throw Error('工程已变化，请重新运行仿真')
  const file = await reportApi.exportReport(context,data,shot.image,shot.legend,
    {samples,stats:sim.stats,options:sim.options()})
  downloadBlob(file,'评估报告'+suffix+'.pdf')
  notice.value = '报告及本时段仿真结果已归档'
  // 刷新失败时只重读列表，避免重复归档。
  retry = () => refresh(1)
  await refresh(1)
}

async function reopenTrajectory(row:ReportSummary) {
  const samples = await reportApi.trajectory(row.id)
  downloadBlob(trajectoryCsv(row,samples),'车辆轨迹_'+row.id+'.csv')
}

async function reopen(row: ReportSummary, pdf: boolean) {
  if (pdf) downloadBlob(await reportApi.downloadPdf(row.id),'评估报告_'+row.id+'.pdf')
  else downloadBlob(metricsCsv(row,await reportApi.metrics(row.id)),'评估指标_'+row.id+'.csv')
}
</script>

<style scoped>
dialog { width: min(540px, 88vw); padding: 22px; background: #202630; color: #e1e8f2; border: 1px solid #465368; border-radius: 10px; font-size: 13px; }
dialog::backdrop { background: #080c13aa; }
header, .actions, .entry, footer { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
header { justify-content: space-between; }
h2, h3 { margin: 0; font-size: 16px; }
h3 { font-size: 14px; }
section { margin: 18px 0; padding: 16px; background: #161c25; border-radius: 6px; }
p, small { color: #adbdd1; line-height: 1.6; }
small { display: block; margin-top: 3px; }
button { background: #2e3948; color: inherit; border-radius: 5px; padding: 6px 10px; border: 1px solid #465368; cursor: pointer; }
button:hover:not(:disabled), .primary { background: #1764ae; }
button:disabled { opacity: .55; cursor: default; }
.entry { border-top: 1px solid #364254; margin-top: 10px; padding-top: 10px; }
.entry div { flex: 1; }
[role=alert] { color: #ffb1a2; }
footer { margin-top: 12px; justify-content: center; }
</style>
