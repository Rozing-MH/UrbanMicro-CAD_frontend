<template>
  <div class="top-toolbar">
    <div class="toolbar-row">
      <div class="toolbar-section brand">
        <div class="logo"><MapIcon :size="18" /> UrbanMicro-CAD</div>
        <div v-if="project.currentProject" class="project-name">
          {{ project.currentProject.name }}
          <span v-if="project.isDirty" class="dirty-dot" title="未保存修改">●</span>
        </div>
      </div>

      <div class="toolbar-section tools">
        <button
          v-for="tool in toolList"
          :key="tool.id"
          class="tool-btn"
          :class="{ active: editor.activeTool === tool.id }"
          :title="tool.title"
          :aria-label="tool.label"
          @click="editor.setActiveTool(tool.id)"
        >
          <component :is="tool.icon" :size="16" class="tool-icon" />
          <span class="label">{{ tool.label }}</span>
        </button>
      </div>

      <div class="toolbar-section history">
        <button class="icon-btn" :disabled="!editor.canUndo" title="撤销 (Ctrl+Z)" @click="onUndo">
          <Undo2Icon :size="16" />
        </button>
        <button class="icon-btn" :disabled="!editor.canRedo" title="重做 (Ctrl+Y)" @click="onRedo">
          <Redo2Icon :size="16" />
        </button>
      </div>
    </div>
    <div class="toolbar-row">
      <div class="toolbar-section snap">
        <label class="snap-toggle" title="网格吸附 (F5)">
          <input type="checkbox" :checked="editor.snapToGrid" @change="editor.toggleSnap()" />
          网格吸附
        </label>
        <label class="snap-toggle" title="道路吸附 (F6)">
          <input type="checkbox" :checked="editor.snapToRoad" @change="editor.toggleRoadSnap()" />
          道路吸附
        </label>
        <label class="snap-toggle" title="显示网格 (F7)">
          <input type="checkbox" :checked="editor.showGrid" @change="editor.toggleGrid()" />
          显示网格
        </label>
        <label class="snap-toggle" title="显示自动背景和手绘街区、河道。显隐不影响工程保存">
          <input type="checkbox" :checked="editor.showNeighborhood" @change="editor.toggleNeighborhood()" />
          街区背景
        </label>
        <label class="snap-toggle" title="连续绘制 (Q)">
          <input type="checkbox" :checked="editor.continuousDrawing" @change="editor.toggleContinuousDrawing()" />
          连续绘制 (Q)
        </label>
        <div v-if="editor.activeTool === 'ROAD_DRAW'" class="draw-mode-group">
          <button
            v-for="m in drawModes"
            :key="m.id"
            class="draw-mode-btn"
            :class="{ active: roadStore.drawingContext.mode === m.id }"
            :title="m.title"
            @click="roadStore.setDrawingMode(m.id)"
          >{{ m.label }}</button>
        </div>
        <div v-if="editor.activeTool === 'NODE_ADJUST'" class="draw-mode-group">
          <button
            v-for="m in gizmoModes"
            :key="m.id"
            class="draw-mode-btn"
            :class="{ active: nodeAdjustStore.gizmoMode === m.id }"
            :title="m.title"
            @click="nodeAdjustStore.setGizmoMode(m.id)"
          >
            <component :is="m.icon" :size="13" />
            {{ m.label }}
          </button>
        </div>
      </div>

      <div class="toolbar-section view-mode">
        <button
          v-for="mode in viewModes"
          :key="mode.id"
          class="mode-btn"
          :class="{ active: editor.viewMode === mode.id }"
          @click="editor.setViewMode(mode.id)"
        >
          <component :is="mode.icon" :size="14" />
          {{ mode.label }}
        </button>
      </div>

      <div class="toolbar-section actions">
        <button class="action-btn validate-btn" title="检查规则" @click="onValidateRules">
          <ShieldCheckIcon :size="14" /> 检查规则
        </button>
        <button class="action-btn" :disabled="project.isSaving || !project.currentProject" title="保存项目 (Ctrl+S)" @click="emit('save')">
          <SaveIcon :size="14" />
          {{ project.isSaving ? '保存中…' : '保存' }}
        </button>
        <button class="action-btn secondary" :disabled="project.isSaving || !project.currentProject" title="另存为" @click="emit('saveAs')">
          <CopyIcon :size="14" /> 另存为
        </button>
        <button class="action-btn secondary" title="历史版本" @click="showSnapshotDialog = true">
          <HistoryIcon :size="14" /> 历史版本
        </button>
        <button class="action-btn secondary" title="导入工程" @click="onImport">
          <UploadIcon :size="14" /> 导入
        </button>
        <button class="action-btn secondary" title="导出工程" @click="onExport">
          <DownloadIcon :size="14" /> 导出
        </button>
        <button class="action-btn" title="退出编辑器" @click="onExit">
          <LogOutIcon :size="14" /> 退出
        </button>
      </div>
    </div>

    <SnapshotListDialog
      :visible="showSnapshotDialog"
      @close="showSnapshotDialog = false"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, type Component } from 'vue'
import { useRouter } from 'vue-router'
import {
  MapIcon,
  MousePointer2Icon,
  PencilIcon,
  ArrowUpIcon,
  GitForkIcon,
  Trash2Icon,
  Edit3Icon,
  HexagonIcon,
  TrafficConeIcon,
  RouteIcon,
  PaintbrushIcon,
  CornerUpRightIcon,
  NavigationIcon,
  MapPinIcon,
  RulerIcon,
  HandIcon,
  TreesIcon,
  Undo2Icon,
  Redo2Icon,
  MoveIcon,
  RotateCwIcon,
  Maximize2Icon,
  PenToolIcon,
  PlayIcon,
  BarChart3Icon,
  ShieldCheckIcon,
  SaveIcon,
  CopyIcon,
  HistoryIcon,
  UploadIcon,
  DownloadIcon,
  LogOutIcon,
} from '@lucide/vue'
import { useEditorStateStore, type ToolMode, type ViewMode } from '@/stores/editorStateStore'
import { useNodeAdjustmentStore, type GizmoMode } from '@/stores/nodeAdjustmentStore'
import { useProjectStore } from '@/stores/projectStore'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { historyStack } from '@/commands/HistoryStack'
import { useRuleValidation } from '@/composables/useRuleValidation'
import SnapshotListDialog from '@/components/panels/SnapshotListDialog.vue'

const router = useRouter()
const editor = useEditorStateStore()
const project = useProjectStore()
const roadStore = useRoadNetworkStore()
const nodeAdjustStore = useNodeAdjustmentStore()
const { runValidation } = useRuleValidation()

const emit = defineEmits<{ save: []; saveAs: [] }>()
const showSnapshotDialog = ref(false)

interface ToolDef { id: ToolMode; icon: Component; label: string; title: string }
const toolList: ToolDef[] = [
  { id: 'SELECT',           icon: MousePointer2Icon,    label: '选择',   title: '选择工具 (V)' },
  { id: 'ROAD_DRAW',        icon: PencilIcon,           label: '画路',   title: '绘制道路 (D)' },
  { id: 'ROAD_UPGRADE',     icon: ArrowUpIcon,          label: '升级',   title: '道路升级刷 (U)' },
  { id: 'PARALLEL_ROAD',    icon: GitForkIcon,          label: '平行',   title: '平行路 (P)' },
  { id: 'BULLDOZER',        icon: Trash2Icon,           label: '删除',   title: '推土机 (B)' },
  { id: 'ROAD_EDIT',        icon: Edit3Icon,            label: '编辑',   title: '编辑道路、增删节点、排列、调坡和连接 (E)' },
  { id: 'NODE_ADJUST',      icon: HexagonIcon,          label: '边界',   title: '路口边界编辑 (N)' },
  { id: 'TRAFFIC_LIGHT',    icon: TrafficConeIcon,  label: '信号灯', title: '放置信号灯 (T)' },
  { id: 'LANE_CONNECTOR',   icon: RouteIcon,            label: '车道',   title: '车道连接 (L)' },
  { id: 'LANE_RESTRICTION', icon: PaintbrushIcon,       label: '标线',   title: '车道限制与标线 (R)' },
  { id: 'LANE_ARROW',       icon: CornerUpRightIcon,    label: '箭头',   title: '车道转向箭头 (A)' },
  { id: 'TURN_RESTRICTION', icon: NavigationIcon,       label: '转向',   title: '转向限制 (G)' },
  { id: 'OD_MARKER',        icon: MapPinIcon,           label: 'OD',     title: 'OD 标记 (O)' },
  { id: 'ENVIRONMENT',      icon: TreesIcon,            label: '环境',   title: '涂绘街区与河道、命名或擦除' },
  { id: 'MEASURE',          icon: RulerIcon,            label: '测量',   title: '距离测量 (M)' },
  { id: 'PAN',              icon: HandIcon,             label: '平移',   title: '平移视图 (H)' },
]

interface ViewModeDef { id: ViewMode; icon: Component; label: string }
const viewModes: ViewModeDef[] = [
  { id: 'EDIT',       icon: PenToolIcon,   label: '编辑' },
  { id: 'SIMULATION', icon: PlayIcon,      label: '仿真' },
  { id: 'EVALUATION', icon: BarChart3Icon, label: '评估' },
]

interface DrawModeDef { id: 'STRAIGHT' | 'CURVE' | 'FREE'; label: string; title: string }
const drawModes: DrawModeDef[] = [
  { id: 'STRAIGHT', label: '直线', title: '直线绘路 (C 切换)' },
  { id: 'CURVE', label: '曲线', title: '二次贝塞尔曲线绘路 (C 切换)' },
  { id: 'FREE', label: '自由', title: '按住左键自由手绘 (C 切换)' },
]

interface GizmoModeDef { id: GizmoMode; icon: Component; label: string; title: string }
const gizmoModes: GizmoModeDef[] = [
  { id: 'TRANSLATE', icon: MoveIcon,      label: '平移', title: '平移模式 (W)' },
  { id: 'ROTATE',    icon: RotateCwIcon,  label: '旋转', title: '旋转模式 (E)' },
  { id: 'SCALE',     icon: Maximize2Icon, label: '缩放', title: '缩放模式 (R)' },
]

async function onUndo(): Promise<void> {
  const sessionId = editor.historySessionId
  if (sessionId === null) return
  try {
    await historyStack.undo(sessionId)
  } catch (err) {
    editor.setError(err instanceof Error ? err.message : '撤销失败')
  }
}

async function onRedo(): Promise<void> {
  const sessionId = editor.historySessionId
  if (sessionId === null) return
  try {
    await historyStack.redo(sessionId)
  } catch (err) {
    editor.setError(err instanceof Error ? err.message : '重做失败')
  }
}


function onValidateRules(): void {
  editor.setPanelState({ rightPanelOpen: true, propertiesTab: 'validation' })
  const result = runValidation()
  if (result.issues.length === 0) {
    editor.showNotification({ type: 'success', message: '所有规则验证通过', durationMs: 3000 })
  } else {
    const e = result.issues.filter(i => i.severity === 'error').length
    const w = result.issues.filter(i => i.severity === 'warning').length
    editor.showNotification({
      type: e > 0 ? 'error' : 'warning',
      message: `发现 ${e} 个错误，${w} 个警告`,
      durationMs: 4000,
    })
  }
}


function onExport(): void {
  if (!project.currentProject) return
  try {
    const jsonStr = project.exportToJson()
    const blob = new Blob([jsonStr], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    const now = new Date()
    const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    a.download = `${project.currentProject.name}_${dateStr}.json`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
    editor.showNotification({ type: 'success', message: '已导出工程文件', durationMs: 2500 })
  } catch (err) {
    editor.setError(err instanceof Error ? err.message : '导出失败')
  }
}

function onImport(): void {
  if (!project.currentProject) return
  if (project.isDirty && !confirm('导入将覆盖当前所有数据，未保存的修改将丢失。确认继续？')) return
  const target = project.currentProject
  const revision = project.editRevision
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = '.json'
  input.onchange = async () => {
    const file = input.files?.[0]
    if (!file) return
    try {
      const json = await file.text()
      if (target !== project.currentProject) return
      if (revision !== project.editRevision) {
        editor.setError('读取期间工程已修改，请重新导入')
        return
      }
      project.importFromJson(json)
      editor.showNotification({ type: 'success', message: '已导入工程数据', durationMs: 3000 })
    } catch (err) {
      if (target === project.currentProject) editor.setError(err instanceof Error ? err.message : '读取文件失败')
    }
  }
  input.click()
}

function onExit(): void {
  void router.push('/dashboard')
}
</script>

<style scoped>
.top-toolbar {
  flex: none;
  background: linear-gradient(180deg, #2a2f3a 0%, #232831 100%);
  border-bottom: 1px solid #14171c;
  color: #d8dde6;
  user-select: none;
}
.toolbar-row {
  display: flex;
  gap: 14px;
  align-items: center;
  padding: 6px 12px;
  overflow-x: auto;
  scrollbar-width: thin;
  white-space: nowrap;
}
.toolbar-row + .toolbar-row { background: #202631; border-top: 1px solid #343c4b; }
.toolbar-section { display: flex; flex: none; align-items: center; gap: 6px; }
.history { margin-left: auto; }
.snap { gap: 12px; }
.toolbar-section + .toolbar-section { border-left: 1px solid #383e4a; padding-left: 12px; }
.brand .logo { display: flex; align-items: center; gap: 6px; font-weight: 700; letter-spacing: 0.5px; color: #6cb6ff; }
.project-name { max-width: 120px; overflow: hidden; text-overflow: ellipsis; margin-left: 6px; font-size: 13px; color: #aab2bf; }
.dirty-dot { color: #e3a857; margin-left: 4px; font-size: 10px; }
.tool-btn {
  display: flex; align-items: center; gap: 4px;
  padding: 4px 9px; border-radius: 5px;
  background: transparent; border: 1px solid transparent;
  color: #c8cdd5; cursor: pointer; font-size: 12px;
  white-space: nowrap;
}
.tool-btn:hover { background: #313847; }
.tool-btn.active { background: #2c5d99; border-color: #4a8cd0; color: #fff; }
.tool-btn .tool-icon { flex-shrink: 0; }
.icon-btn {
  display: flex; align-items: center; justify-content: center;
  width: 30px; height: 30px;
  background: transparent; border: 1px solid #383e4a; border-radius: 4px;
  color: #c8cdd5; cursor: pointer; padding: 0;
}
.icon-btn:hover:not(:disabled) { background: #313847; }
.icon-btn:disabled { opacity: 0.35; cursor: not-allowed; }
.snap-toggle { display: flex; align-items: center; gap: 4px; font-size: 12px; color: #aab2bf; cursor: pointer; }
.draw-mode-group { display: flex; order: -1; }
.draw-mode-btn {
  display: flex; align-items: center; gap: 3px;
  padding: 5px 12px; font-size: 12px;
  background: #1d2129; border: 1px solid #383e4a;
  color: #aab2bf; cursor: pointer;
}
.draw-mode-btn:first-child { border-radius: 3px 0 0 3px; }
.draw-mode-btn:last-child { border-radius: 0 3px 3px 0; }
.draw-mode-btn.active { background: #2c5d99; color: #fff; border-color: #4a8cd0; }
.mode-btn {
  display: flex; align-items: center; gap: 4px;
  padding: 5px 12px;
  background: #1d2129; border: 1px solid #383e4a; color: #c8cdd5;
  cursor: pointer; font-size: 12px;
}
.mode-btn:first-child { border-radius: 5px 0 0 5px; }
.mode-btn:last-child { border-radius: 0 5px 5px 0; }
.mode-btn.active { background: #2c5d99; color: #fff; border-color: #4a8cd0; }
.actions { margin-left: auto; }
.action-btn {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 5px 14px; border-radius: 4px;
  background: #2c5d99; border: none; color: #fff;
  cursor: pointer; font-size: 12px; white-space: nowrap;
}
.action-btn + .action-btn { background: #4a5160; margin-left: 6px; }
.action-btn.secondary { background: #4a5160; }
.action-btn.secondary:hover { background: #5a6170; }
.validate-btn { background: #3a6e45; }
.validate-btn:hover { background: #468352; }
.action-btn:disabled { opacity: 0.5; cursor: not-allowed; }
@media (max-width: 1600px) {
  .toolbar-row { gap: 8px; padding-inline: 8px; }
  .toolbar-section + .toolbar-section { padding-left: 8px; }
  .tools { gap: 2px; }
  .tool-btn { padding-inline: 5px; }
  .mode-btn, .action-btn, .draw-mode-btn { padding-inline: 8px; }
  .action-btn + .action-btn { margin-left: 0; }
  .project-name { max-width: 84px; }
}
@media (max-width: 1200px) {
  .tools .tool-btn:not(.active) .label { display: none; }
}
</style>
