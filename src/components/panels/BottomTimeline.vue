<template>
  <footer class="bottom-timeline" :class="{ collapsed: !editor.panelState.bottomPanelOpen }">
    <div class="timeline-header">
      <button class="collapse-btn" @click="toggleCollapse">
        <ChevronDownIcon v-if="editor.panelState.bottomPanelOpen" :size="14" />
        <ChevronUpIcon v-else :size="14" />
      </button>
      <div class="title"><ActivityIcon :size="14" /> 仿真控制</div>
      <div class="state-badge" :class="stateClass">{{ stateLabel }}</div>

      <div class="controls">
        <button class="ctrl-btn" :disabled="sim.state === 'RUNNING'" title="开始仿真" @click="onPlay">
          <PlayIcon :size="14" />
        </button>
        <button class="ctrl-btn" :disabled="sim.state !== 'RUNNING'" title="暂停仿真" @click="onPause">
          <PauseIcon :size="14" />
        </button>
        <button class="ctrl-btn" title="重置仿真" @click="onReset">
          <RotateCcwIcon :size="14" />
        </button>
      </div>

      <div class="speed-control">
        <label>速率</label>
        <select :value="sim.timeScale" @change="onSpeedChange">
          <option :value="0.5">0.5×</option>
          <option :value="1">1×</option>
          <option :value="2">2×</option>
          <option :value="4">4×</option>
          <option :value="8">8×</option>
        </select>
      </div>

      <div class="view-switch">
        <button class="view-btn" :class="{ active: evalStore.evalMode === 'VOLUME' }" title="流量热力图" @click="showHeatmap('VOLUME')">
          <BarChart3Icon :size="13" /> 流量/容量
        </button>
        <button class="view-btn" :class="{ active: evalStore.evalMode === 'SPEED' }" title="速度热力图" @click="showHeatmap('SPEED')">
          <GaugeIcon :size="13" /> 速度
        </button>
        <button class="view-btn" :class="{ active: evalStore.evalMode === 'CONGESTION' }" title="拥堵热力图" @click="showHeatmap('CONGESTION')">
          <UsersIcon :size="13" /> 拥堵
        </button>
        <button class="view-btn" :class="{ active: evalStore.evalMode === 'DELAY' }" title="延误热力图" @click="showHeatmap('DELAY')">
          <ClockIcon :size="13" /> 延误
        </button>
        <button class="view-btn" :class="{ active: evalStore.evalMode === 'LOS' }" title="服务水平评级" @click="showHeatmap('LOS')">
          <SignalIcon :size="13" /> LOS
        </button>
        <button class="view-btn" :class="{ active: evalStore.flightLineVisible }" title="OD 轨迹飞线" @click="toggleFlights">
          <NavigationIcon :size="13" /> OD 轨迹
        </button>
        <button class="view-btn" :class="{ active: evalStore.evalMode === 'NONE' && !evalStore.flightLineVisible }" title="隐藏评估视图" @click="setHiddenView">
          <EyeOffIcon :size="13" /> 隐藏
        </button>
      </div>

      <div class="time-display">
        <span class="mono">{{ formatTime(sim.currentTime) }}</span>
        <span class="sep">/</span>
        <span class="mono dim">{{ formatTime(sim.simulatedDuration) }}</span>
      </div>
    </div>

    <div class="timeline-track" title="当前仿真进度">
      <div class="track-bg"></div>
      <div class="track-fill" :style="{ width: `${sim.progress * 100}%` }"></div>
      <div class="track-marker" :style="{ left: `${sim.progress * 100}%` }"></div>
    </div>

    <div v-show="editor.panelState.bottomPanelOpen" class="stats-row">
      <template v-if="sim.state === 'IDLE'">
        <div class="stats-empty">点击 ▶ 开始仿真以查看统计数据</div>
      </template>
      <template v-else>
      <div class="stat">
        <div class="stat-label">已发车</div>
        <div class="stat-value">{{ sim.stats.totalVehicles }}</div>
      </div>
      <div class="stat">
        <div class="stat-label"><CarIcon :size="12" /> 在线车辆</div>
        <div class="stat-value">{{ sim.vehicleCount }}</div>
      </div>
      <div class="stat">
        <div class="stat-label"><CheckCircleIcon :size="12" /> 已到达</div>
        <div class="stat-value">{{ sim.stats.completedVehicles }}</div>
      </div>
      <div class="stat departures">
        <div class="stat-label">未发车</div>
        <div class="stat-value">{{ unservedCount }}</div>
      </div>
      <div v-if="unservedCount" class="reasons">
        <span v-for="(count, reason) in sim.stats.unserved" :key="reason">{{ departureReasons[reason] }} {{ count }}</span>
      </div>
      <div class="stat metric-window">
        <div class="stat-label">评估时段 (s)</div>
        <div class="stat-value">{{ sim.stats.windowEnd ? `${sim.stats.windowEnd - METRIC_WINDOW_SECONDS}–${sim.stats.windowEnd}` : '采集中' }}</div>
      </div>
      <div class="stat">
        <div class="stat-label"><GaugeIcon :size="12" /> 平均车速 (m/s)</div>
        <div class="stat-value">{{ sim.stats.averageSpeed?.toFixed(2) ?? '—' }}</div>
      </div>
      <div class="stat">
        <div class="stat-label"><ClockIcon :size="12" /> 信控延误估计 (秒/车)</div>
        <div class="stat-value" :title="`本窗通过信控口 ${sim.stats.delaySamples} 车次`">{{ sim.stats.averageDelay?.toFixed(1) ?? '—' }}</div>
      </div>
      <div class="stat">
        <div class="stat-label"><UsersIcon :size="12" /> 单道最长队列 (辆)</div>
        <div class="stat-value">{{ sim.stats.windowEnd ? sim.stats.maxQueueLength : '—' }}</div>
      </div>
      <div class="stat">
        <div class="stat-label"><TrendingUpIcon :size="12" /> 到达率 (辆/h)</div>
        <div class="stat-value">{{ sim.stats.windowEnd ? sim.stats.throughput.toFixed(0) : '—' }}</div>
      </div>
      <div v-if="evalStore.networkLOS" class="stat los">
        <div class="stat-label">路网 LOS</div>
        <div class="stat-value los-grade" :data-grade="evalStore.networkLOS">{{ evalStore.networkLOS }}</div>
      </div>
      <button
        v-if="evalStore.segmentMetrics.size > 0 || evalStore.results.size > 0"
        class="export-btn"
        title="导出评估数据 (CSV)"
        @click="evalStore.exportCSV()"
      >
        <DownloadIcon :size="13" /> CSV
      </button>
      <button
        v-if="evalStore.segmentMetrics.size > 0 || evalStore.results.size > 0"
        class="export-btn"
        :class="{ 'is-loading': evalStore.isComputing }"
        :disabled="evalStore.isComputing"
        title="导出评估报告 (PDF)"
        @click="onExportPDF"
      >
        <LoaderIcon v-if="evalStore.isComputing" :size="13" class="spin" />
        <FileTextIcon v-else :size="13" /> PDF
      </button>
      </template>
    </div>
  </footer>
</template>

<script setup lang="ts">
import type { HeatmapMode } from '@/types/evaluation'
import { computed } from 'vue'
import { departureReasons, METRIC_WINDOW_SECONDS } from '@/types/simulation'
import {
  ChevronDownIcon,
  ChevronUpIcon,
  ActivityIcon,
  PlayIcon,
  PauseIcon,
  RotateCcwIcon,
  BarChart3Icon,
  GaugeIcon,
  ClockIcon,
  SignalIcon,
  NavigationIcon,
  EyeOffIcon,
  CarIcon,
  CheckCircleIcon,
  UsersIcon,
  TrendingUpIcon,
  DownloadIcon,
  FileTextIcon,
  LoaderIcon,
} from '@lucide/vue'
import { useSimulationStore } from '@/stores/simulationStore'
import { useEditorStateStore } from '@/stores/editorStateStore'
import { useEvaluationStore } from '@/stores/evaluationStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { useProjectStore } from '@/stores/projectStore'

const sim = useSimulationStore()
const unservedCount = computed(() => Object.values(sim.stats.unserved).reduce((sum, n) => sum + n, 0))
const editor = useEditorStateStore()
const evalStore = useEvaluationStore()
const rules = useTrafficRuleStore()
const project = useProjectStore()

async function onExportPDF(): Promise<void> {
  const projectId = project.currentProject?.id
  if (!projectId) return
  const blob = await evalStore.exportPDF(projectId)
  if (!blob) return
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `评估报告_${projectId}.pdf`
  a.click()
  URL.revokeObjectURL(url)
}

const stateLabel = computed(() => {
  switch (sim.state) {
    case 'IDLE': return '空闲'
    case 'RUNNING': return '运行中'
    case 'PAUSED': return '已暂停'
    case 'FINISHED': return '已结束'
    default: return ''
  }
})

const stateClass = computed(() => ({
  idle: sim.state === 'IDLE',
  running: sim.state === 'RUNNING',
  paused: sim.state === 'PAUSED',
  finished: sim.state === 'FINISHED',
}))

function formatTime(seconds: number): string {
  const s = Math.floor(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = s % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
}

function toggleCollapse(): void {
  editor.setPanelState({ bottomPanelOpen: !editor.panelState.bottomPanelOpen })
}

async function onPlay(): Promise<void> {
  try {
    const input = rules.simulationInput(sim.odMatrix, sim.vehicleMix)
    await sim.start(input.topology, input.rules)
    if (sim.isRunning && editor.viewMode === 'EDIT') editor.setViewMode('SIMULATION')
  } catch (error) {
    editor.setError(error instanceof Error ? '仿真启动失败：' + error.message : '仿真启动失败')
  }
}

async function onPause(): Promise<void> {
  await sim.pause()
}

async function onReset(): Promise<void> {
  await sim.stop()
}

function onSpeedChange(ev: Event): void {
  const v = Number((ev.target as HTMLSelectElement).value)
  sim.setTimeScale(v)
}

function showHeatmap(mode: HeatmapMode): void {
  editor.setViewMode('TRAFFIC_VOLUME')
  evalStore.setEvalMode(mode)
}

function toggleFlights(): void {
  evalStore.toggleFlightLines()
  if (evalStore.flightLineVisible && editor.activeTool !== 'SELECT') editor.setActiveTool('SELECT')
}

function setHiddenView(): void {
  editor.setViewMode('EDIT')
  evalStore.setEvalMode('NONE')
  if (evalStore.flightLineVisible) evalStore.toggleFlightLines()
}
</script>

<style scoped>
.bottom-timeline {
  background: #1f232b;
  border-top: 1px solid #14171c;
  color: #c8cdd5;
  display: flex; flex-direction: column;
  transition: height 200ms ease;
}
.bottom-timeline.collapsed .timeline-track { display: none; }
.timeline-header {
  display: flex; align-items: center; gap: 14px;
  padding: 6px 14px; height: 36px; white-space: nowrap; overflow-x: auto;
  background: #181b21; border-bottom: 1px solid #14171c;
}
.collapse-btn {
  display: flex; align-items: center; justify-content: center;
  width: 24px; height: 24px; background: transparent; border: none;
  color: #8e94a0; cursor: pointer; padding: 0;
}
.title { display: flex; align-items: center; gap: 5px; font-size: 13px; font-weight: 600; color: #d8dde6; }
.state-badge {
  padding: 2px 8px; border-radius: 10px;
  font-size: 11px; font-weight: 600;
  background: #2a2f3a; color: #aab2bf;
}
.state-badge.running { background: #2b7d4f; color: #fff; }
.state-badge.paused { background: #b07d2c; color: #fff; }
.state-badge.finished { background: #4a5160; color: #fff; }
.controls { display: flex; gap: 4px; }
.ctrl-btn {
  display: flex; align-items: center; justify-content: center;
  width: 30px; height: 26px;
  background: #2a2f3a; border: 1px solid #383e4a;
  color: #d8dde6; border-radius: 4px; cursor: pointer; padding: 0;
}
.ctrl-btn:hover:not(:disabled) { background: #313847; }
.ctrl-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.speed-control { display: flex; align-items: center; gap: 6px; font-size: 12px; color: #8e94a0; }
.speed-control select {
  background: #14171c; border: 1px solid #2a2f3a; color: #d8dde6;
  padding: 3px 6px; border-radius: 3px; font-size: 12px;
}
.view-switch { display: flex; align-items: center; gap: 4px; }
.view-btn {
  display: inline-flex; align-items: center; gap: 3px;
  padding: 4px 8px;
  background: #1d2129; border: 1px solid #383e4a; color: #c8cdd5;
  border-radius: 3px; cursor: pointer; font-size: 11px;
}
.view-btn.active { background: #2c5d99; color: #fff; border-color: #4a8cd0; }
.time-display { margin-left: auto; font-size: 13px; }
.mono { font-family: ui-monospace, Menlo, Consolas, monospace; }
.dim { color: #6a7180; }
.sep { margin: 0 6px; color: #6a7180; }
.timeline-track {
  position: relative; height: 16px;
  background: transparent;
}
.track-bg, .track-fill {
  position: absolute; top: 7px; left: 0; height: 2px; border-radius: 2px;
}
.track-bg { width: 100%; background: #2a2f3a; }
.track-fill { background: #4a8cd0; }
.track-marker {
  position: absolute; top: 4px; width: 8px; height: 8px;
  background: #6cb6ff; border-radius: 50%;
  transform: translateX(-4px);
}
.stats-row {
  display: flex; gap: 24px;
  padding: 10px 14px;
  background: #14171c;
  overflow-x: auto;
}
.stat { min-width: 70px; flex-shrink: 0; white-space: nowrap; }
.departures { min-width: 44px; }
.reasons {
  display: grid; grid-template-rows: repeat(2, 1fr); grid-auto-flow: column; gap: 3px 14px;
  font-size: 11px; color: #efbf7d; white-space: nowrap;
}
.stat-label { display: flex; align-items: center; gap: 3px; font-size: 11px; color: #8e94a0; }
.stat-value { font-size: 16px; font-weight: 600; color: #d8dde6; margin-top: 2px; }
.stats-empty { font-size: 12px; color: #6a7180; padding: 6px 0; }
.los-grade { font-family: ui-monospace, Menlo, Consolas, monospace; padding: 1px 6px; border-radius: 3px; display: inline-block; }
.los-grade[data-grade='A'] { background: #2ecc71; color: #fff; }
.los-grade[data-grade='B'] { background: #58c177; color: #fff; }
.los-grade[data-grade='C'] { background: #f1c40f; color: #1f232b; }
.los-grade[data-grade='D'] { background: #e67e22; color: #fff; }
.los-grade[data-grade='E'] { background: #e74c3c; color: #fff; }
.los-grade[data-grade='F'] { background: #c0392b; color: #fff; }
.export-btn {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 4px 10px; margin-left: 8px;
  background: #2a2f3a; border: 1px solid #383e4a; color: #c8cdd5;
  border-radius: 3px; cursor: pointer; font-size: 11px; white-space: nowrap;
}
.export-btn:hover { background: #313847; color: #fff; }
.export-btn.is-loading { opacity: 0.6; cursor: wait; }
.export-btn:disabled { pointer-events: none; }
@keyframes spin { to { transform: rotate(360deg); } }
.spin { animation: spin 1s linear infinite; display: inline-block; }
</style>
