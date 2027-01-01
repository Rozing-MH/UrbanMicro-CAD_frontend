<template>
  <aside class="left-panel" :class="{ collapsed: !editor.panelState.leftPanelOpen }">
    <div class="panel-tabs">
      <button
        v-for="tab in tabs"
        :key="tab.id"
        class="tab-btn"
        :class="{ active: activeTab === tab.id }"
        :title="tab.title"
        @click="activeTab = tab.id"
      >
        <component :is="tab.icon" :size="14" />
        <span class="tab-label">{{ tab.label }}</span>
      </button>
      <button class="collapse-btn" @click="toggleCollapse" title="收起面板">
        <ChevronLeftIcon :size="14" />
      </button>
    </div>

    <div class="panel-search">
      <SearchIcon :size="14" class="search-icon" />
      <input v-model="search" type="text" placeholder="搜索…" />
    </div>

    <div v-if="activeTab === 'sections'" class="panel-content">
      <div class="editor-toggle-row">
        <button class="toggle-editor-btn" @click="toggleEditor">
          <component :is="csEditor.isEditing ? ChevronUpIcon : PlusCircleIcon" :size="14" />
          {{ csEditor.isEditing ? '收起编辑器' : '自定义断面' }}
        </button>
      </div>
      <CrossSectionEditor
        v-if="csEditor.isEditing"
        @close="csEditor.reset()"
      />
      <p v-if="sectionError" class="lane-hint" role="alert">{{ sectionError }}</p>
      <div v-if="loading" class="placeholder">
        <LoaderIcon :size="20" class="spin" />
        <span>加载中…</span>
      </div>
      <div v-else-if="filteredProfiles.length === 0" class="placeholder">
        <LayersIcon :size="20" />
        <span>暂无横断面模板</span>
      </div>
      <template v-else>
      <div v-if="filteredProfiles.some(p=>approachPlan(p))" class="approach-direction">
        <label>偏心进口朝向
          <select class="lane-select" aria-label="偏心进口朝向" :value="atStart?'start':'end'" @change="flipApproach">
            <option value="end">终点是路口</option>
            <option value="start">起点是路口</option>
          </select>
        </label>
        <small>转向按进口从中线到路缘排列</small>
      </div>
      <ul class="asset-list">
        <li
          v-for="profile in filteredProfiles"
          :key="profile.id"
          class="asset-item"
          :class="{ active: editor.activeProfileId === profile.id }"
          draggable="true"
          @click="onSelectProfile(profile)"
          @dragstart="onDragStart($event, profile.id)"
        >
          <div class="asset-thumb">
            <div v-if="approachPlan(profile)" class="section-preview approach-preview">
              <span v-for="lane in [...profile.lanes].reverse()" :key="lane.id" :class="lane.direction">
                {{ lane.direction==='FORWARD'?'↑':'↓' }}
              </span>
            </div>
            <div v-else class="section-preview">
              <div
                v-for="(lane, i) in profile.lanes"
                :key="i"
                class="lane-strip"
                :style="laneStyle(lane)"
              ></div>
            </div>
          </div>
          <div class="asset-info">
            <div class="asset-name">{{ profile.name }}</div>
            <div v-if="approachPlan(profile)" class="turn-plan">{{ turnPlan(profile) }}</div>
            <div class="asset-meta">{{ Number(profile.totalWidth.toFixed(2)) }} m · {{ profile.lanes.length }} 车道<span v-if="isRampProfile(profile)"> · 单向</span></div>
          </div>
        </li>
      </ul>
      </template>
    </div>

    <div v-else-if="activeTab === 'assets'" class="panel-content">
      <label v-if="laneOptions.length" class="lane-count">
        主线车道数
        <select v-model="mainLanes" class="lane-select" aria-label="样例主线车道数">
          <option v-for="n in laneOptions" :key="n" :value="n">{{ n }} 车道</option>
        </select>
      </label>
      <p v-if="laneOptions.length" class="lane-hint">只切换标有车道数的样例。其余样例使用各自的固定配置。</p>
      <p v-if="assetsError" class="lane-hint" role="alert">{{ assetsError }}</p>
      <button v-if="assetsError || assets.some(a=>a.counts?.length===0)" class="toggle-editor-btn"
        :disabled="loadingAssets" @click="reloadCatalog">刷新目录</button>
      <p v-if="sectionError" class="lane-hint" role="alert">{{ sectionError }}</p>
      <!-- Category filter -->
      <div v-if="assetCategories.length > 1" class="category-filter">
        <select v-model="selectedCategory" class="category-select" aria-label="样例分类">
          <option value="">全部分类</option>
          <option v-for="cat in assetCategories" :key="cat" :value="cat">{{ categoryName(cat) }}</option>
        </select>
      </div>
      <div v-if="loadingAssets" class="placeholder">
        <LoaderIcon :size="20" class="spin" />
        <span>加载中…</span>
      </div>
      <div v-else-if="filteredAssets.length === 0" class="placeholder">
        <PackageIcon :size="20" />
        <span>暂无匹配样例</span>
      </div>
      <ul v-else class="asset-grid">
        <li v-for="a in filteredAssets" :key="a.id" class="asset-card">
          <button class="asset-load-btn" :title="'加载到当前工程 · ' + a.name" :disabled="!!optionError(a)" @click="onLoadAsset(a)">
            <svg v-if="previews[a.id]" class="bridge-preview" :viewBox="previews[a.id].box" aria-hidden="true">
              <polygon v-if="previews[a.id].river" :points="previews[a.id].river" fill="#155779" stroke="none" />
              <polyline v-for="line in previews[a.id].lines" :key="line.id" :points="line.points"
                :class="{main:line.main,bike:line.bike}" vector-effect="non-scaling-stroke" />
            </svg>
            <span class="asset-card-info">
              <span class="asset-card-name">{{ a.name }}</span>
              <span v-if="a.roads" class="asset-card-meta">{{ a.roads }}</span>
              <span v-if="a.detail || a.name !== categoryName(a.category)" class="asset-card-meta">{{ a.detail ?? categoryName(a.category) }}</span>
              <span v-if="optionError(a)" class="asset-card-meta">{{ optionError(a) }}</span>
            </span>
            <span v-if="a.counts && a.counts.length>1 && sampleLanes(a)" class="lane-badge">{{ sampleLanes(a) }} 车道</span>
            <LoaderIcon v-if="pendingAsset === a.id" :size="16" class="spin" />
            <PlusIcon v-else :size="16" />
          </button>
        </li>
      </ul>
    </div>

    <div v-else-if="activeTab === 'layers'" class="panel-content">
      <ul class="layer-list">
        <li v-for="layer in layers" :key="layer.id" class="layer-row">
          <label>
            <input type="checkbox" :checked="layer.visible" @change="toggleLayer(layer.id)" />
            {{ layer.label }}
          </label>
        </li>
      </ul>
    </div>

    <div v-else-if="activeTab === 'simulation'" class="panel-content">
      <DirectionalFlow @configured="showMatrix = false" />
      <details class="od-details" :open="showMatrix" @toggle="showMatrix = ($event.target as HTMLDetailsElement).open">
        <summary>手动 OD 矩阵 · {{ sim.odMatrix.pairs.length }} 组</summary>
        <div v-if="sim.odMatrix.pairs.length === 0" class="placeholder small">
          <MapPinIcon :size="16" />
          <span>未配置 OD，按每个路网入口 {{ sim.defaultFlow }} 辆/小时随机发车</span>
        </div>
        <div v-for="(pair, index) in sim.odMatrix.pairs" :key="index" class="od-row">
          <input :value="pair.fromNodeId" placeholder="起点节点" @change="onODChange(index, 'fromNodeId', $event)" />
          <input :value="pair.toNodeId" placeholder="终点节点" @change="onODChange(index, 'toNodeId', $event)" />
          <input :value="pair.volumePerHour" type="number" min="0" step="10" placeholder="流量/时" @change="onODChange(index, 'volumePerHour', $event)" />
          <button class="od-remove-btn" title="删除" @click="onRemoveODPair(index)">
            <Trash2Icon :size="12" />
          </button>
        </div>
        <button class="wide-btn" @click="onAddODPair()">
          <PlusIcon :size="14" /> 添加 OD
        </button>

      </details>
      <div class="section-title"><SettingsIcon :size="13" /> IDM / MOBIL</div>
      <label class="param-row">
        <span>期望速度 (m/s)</span>
        <input type="number" step="0.5" :value="sim.idmParams.desiredSpeed" @change="onIDMChange('desiredSpeed', $event)" />
      </label>
      <label class="param-row">
        <span>安全时距 (s)</span>
        <input type="number" step="0.1" :value="sim.idmParams.safeTimeHeadway" @change="onIDMChange('safeTimeHeadway', $event)" />
      </label>
      <label class="param-row">
        <span>最小间距 (m)</span>
        <input type="number" step="0.1" :value="sim.idmParams.minGap" @change="onIDMChange('minGap', $event)" />
      </label>
      <label class="param-row">
        <span>最大加速度 (m/s²)</span>
        <input type="number" step="0.1" :value="sim.idmParams.maxAcceleration" @change="onIDMChange('maxAcceleration', $event)" />
      </label>
      <label class="param-row">
        <span>舒适减速度 (m/s²)</span>
        <input type="number" step="0.1" :value="sim.idmParams.comfortableDeceleration" @change="onIDMChange('comfortableDeceleration', $event)" />
      </label>
      <label class="param-row">
        <span>MOBIL 礼让因子</span>
        <input type="number" step="0.05" :value="sim.mobilParams.politenessFactor" @change="onMOBILChange('politenessFactor', $event)" />
      </label>
      <label class="param-row">
        <span>安全减速度 (m/s²)</span>
        <input type="number" step="0.1" :value="sim.mobilParams.bSafe" @change="onMOBILChange('bSafe', $event)" />
      </label>
      <label class="param-row">
        <span>变道阈值</span>
        <input type="number" step="0.05" :value="sim.mobilParams.threshold" @change="onMOBILChange('threshold', $event)" />
      </label>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { catalogPreview, type CatalogScene } from '@/domain/scene-serializer/template-scene'
import { useCatalogStore } from '@/stores/catalogStore'
import { sessionGeneration } from '@/api/client'
import type { AssetSummary } from '@/api/templateApi'
import { ref, shallowRef, computed, watch, onMounted, onBeforeUnmount, type Component } from 'vue'
import {
  ChevronLeftIcon,
  ChevronUpIcon,
  SearchIcon,
  PlusCircleIcon,
  PlusIcon,
  LoaderIcon,
  LayersIcon,
  PackageIcon,
  MapPinIcon,
  SettingsIcon,
  Trash2Icon,
  RoadIcon,
  BoxIcon,
  EyeIcon,
  GaugeIcon,
} from '@lucide/vue'
import { useEditorStateStore } from '@/stores/editorStateStore'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useSimulationStore } from '@/stores/simulationStore'
import { useCrossSectionEditorStore } from '@/stores/crossSectionEditorStore'
import { templateApi } from '@/api/templateApi'
import { storeEventBus } from '@/stores/storeEventBus'
import { useProjectStore } from '@/stores/projectStore'
import { DEFAULT_PROFILE, isRampProfile, approachPlan, registerCrossSectionProfiles, getProfileById } from '@/utils/roadProfiles'
import { turnLabel } from '@/services/laneMovements'
import type { CrossSectionProfile, LaneDef } from '@/types/road-network'
import DirectionalFlow from './DirectionalFlow.vue'
import CrossSectionEditor from './CrossSectionEditor.vue'
import type { IDMParams, MOBILParams, ODPair } from '@/types/simulation'
import { historyStack } from '@/commands/HistoryStack'
import { AddODPairCommand, RemoveODPairCommand, UpdateODPairCommand, SetIDMParamsCommand, SetMOBILParamsCommand } from '@/commands/simulationCommands'

const editor = useEditorStateStore()
const road = useRoadNetworkStore()
const sim = useSimulationStore()
const csEditor = useCrossSectionEditorStore()

type TabId = 'sections' | 'assets' | 'layers' | 'simulation'
interface TabDef { id: TabId; icon: Component; label: string; title: string }
const tabs: TabDef[] = [
  { id: 'sections',   icon: RoadIcon,   label: '横断面', title: '横断面模板' },
  { id: 'assets',     icon: BoxIcon,    label: '样例',   title: '项目资源' },
  { id: 'layers',     icon: EyeIcon,    label: '图层',   title: '图层可见性' },
  { id: 'simulation', icon: GaugeIcon,  label: '仿真',   title: '仿真参数' },
]
const activeTab = ref<TabId>('sections')
const showMatrix = ref(sim.odMatrix.pairs.length < 6)
watch(activeTab, () => {
  csEditor.stopPreview()
  search.value = ''
})
const search = ref('')

const profiles = ref<CrossSectionProfile[]>([])
const loading = ref(false)
const assets = ref<AssetSummary[]>([])
const previews = shallowRef<Record<string,ReturnType<typeof catalogPreview>>>({})
const sectionError = ref('')
const loadingAssets = ref(false)
const catalog = useCatalogStore()
const assetCategories = computed(()=>[...new Set(assets.value.map(a=>a.category).filter(Boolean))])
const laneOptions = computed(()=>[...new Set(assets.value.flatMap(a=>
  a.counts && a.counts.length>1 ? a.counts : []))].sort((a,b)=>a-b))
const mainLanes = ref<number>()
watch(laneOptions, options=>{
  if (options.length && (!mainLanes.value || !options.includes(mainLanes.value))) mainLanes.value = options[0]
})
function sampleLanes(asset:AssetSummary) {
  const counts = asset.counts
  if (!counts || counts.length<=1) return counts?.[0]
  return mainLanes.value && counts.includes(mainLanes.value) ? mainLanes.value : undefined
}
function optionError(asset:AssetSummary) {
  if (!asset.counts || sampleLanes(asset)!==undefined) return ''
  return asset.counts.length ? '可选主线：'+asset.counts.join('、')+' 车道' : '缺少可用的主线选项，请检查样例目录'
}
const selectedCategory = ref('')
const pendingAsset = ref('')
let assetRequest = 0
const assetsError = ref('')
const categories: Record<string, string> = {
  BRIDGE_INTERCHANGE:'桥头立交',
  BASIC_INTERSECTION: '基础路口', ROUNDABOUT: '环岛', CLOVERLEAF: '苜蓿叶立交',
  DIAMOND: '菱形立交', TURBINE: '涡轮立交', VIADUCT:'城市高架', CUSTOM: '自定义与其他',
}
const categoryName = (category: string) => categories[category] ?? category

interface LayerToggle { id: string; label: string; visible: boolean }
const layers = ref<LayerToggle[]>([
  { id: 'roads', label: '道路网络', visible: true },
  { id: 'lanes', label: '车道分隔线', visible: true },
  { id: 'signals', label: '信号灯', visible: true },
  { id: 'labels', label: '标签 / ID', visible: false },
  { id: 'grid', label: '辅助网格', visible: true },
  { id: 'heatmap', label: '热力图', visible: true },
])

function toggleLayer(id: string): void {
  const layer = layers.value.find(l => l.id === id)
  if (layer) layer.visible = !layer.visible
}

const atStart = ref(false)
watch(()=>editor.activeProfileId,id=>{
  const plan=approachPlan(getProfileById(id))
  if (plan) atStart.value=plan.atStart
},{immediate:true})
function flipApproach(event:Event) {
  atStart.value=(event.target as HTMLSelectElement).value==='start'
  const active=approachPlan(getProfileById(editor.activeProfileId))
  if (!active) return
  const opposite=profiles.value.find(p=>p.name===active.profile.name && approachPlan(p)?.atStart===atStart.value)
  if (opposite) onSelectProfile(opposite)
}
function turnPlan(p:CrossSectionProfile) {
  return approachPlan(p)?.turns.map(d=>d.map(t=>turnLabel[t][0]).join('')).join(' · ')
}
const filteredProfiles = computed(() => {
  const q = search.value.trim().toLowerCase()
  return profiles.value.filter(p => {
    const plan=approachPlan(p)
    return (!plan || plan.atStart===atStart.value) && p.name.toLowerCase().includes(q)
  })
})

const filteredAssets = computed(() => {
  const q = search.value.trim().toLowerCase()
  return assets.value.filter(a => {
    const matchSearch = !q || (a.name+(a.detail??'')+(a.roads??'')).toLowerCase().includes(q)
    const matchCategory = !selectedCategory.value || a.category === selectedCategory.value
    return matchSearch && matchCategory
  })
})

function laneStyle(lane: LaneDef): Record<string, string> {
  const palette: Record<string, string> = {
    CAR: '#4a5160',
    BIKE: '#3b8d56',
    BUS: '#a13c3c',
    TRAM: '#5c5750',
  }
  const color = palette[lane.type] ?? '#4a5160'
  return {
    flex: String(lane.width),
    background: color,
  }
}

function toggleEditor(): void {
  if (csEditor.isEditing) {
    csEditor.reset()
  } else {
    const selected = road.selectedSegmentIds.size === 1
      ? road.getSegment([...road.selectedSegmentIds][0]) : undefined
    csEditor.startEditing(selected?.profile ?? getProfileById(editor.activeProfileId), selected?.id)
  }
}

function onSelectProfile(profile: CrossSectionProfile): void {
  csEditor.stopPreview()
  editor.setActiveProfile(profile.id)
  road.setActiveCrossSection(profile.id)
}

function onDragStart(ev: DragEvent, id: string): void {
  ev.dataTransfer?.setData('application/x-cross-section', id)
}

const projectStore = useProjectStore()

async function onLoadAsset(asset:AssetSummary): Promise<void> {
  const templateId = asset.id
  const count = sampleLanes(asset)
  if (optionError(asset)) return
  const templateName = asset.name + (asset.counts && asset.counts.length>1 ? ' · '+count+' 车道' : '')
  if (pendingAsset.value === templateId) return
  const confirmed = window.confirm(`加载模板「${templateName}」将替换当前场景，未保存的修改将丢失。是否继续？`)
  if (!confirmed) return
  const request = ++assetRequest
  pendingAsset.value = templateId
  try {
    if (!await projectStore.loadFromTemplate(templateId,count)) return
    editor.showNotification({ type: 'success', message: `已加载模板「${templateName}」` })
  } catch (err) {
    if (request === assetRequest) {
      editor.showNotification({ type: 'error', message: err instanceof Error ? err.message : '模板加载失败' })
    }
  } finally {
    if (request === assetRequest) pendingAsset.value = ''
  }
}

function toggleCollapse(): void {
  editor.setPanelState({ leftPanelOpen: !editor.panelState.leftPanelOpen })
}

function eventNumber(ev: Event): number {
  return Number((ev.target as HTMLInputElement).value)
}

function eventString(ev: Event): string {
  return (ev.target as HTMLInputElement).value
}

function onODChange(index: number, field: keyof ODPair, ev: Event): void {
  const value = field === 'volumePerHour' ? eventNumber(ev) : eventString(ev)
  const sessionId = editor.historySessionId
  if (!sessionId) return
  historyStack.execute(new UpdateODPairCommand(index, { [field]: value } as Partial<ODPair>), sessionId)
}

function onAddODPair(): void {
  const sessionId = editor.historySessionId
  if (!sessionId) return
  historyStack.execute(new AddODPairCommand(), sessionId)
}

function onRemoveODPair(index: number): void {
  const sessionId = editor.historySessionId
  if (!sessionId) return
  historyStack.execute(new RemoveODPairCommand(index), sessionId)
}

function onIDMChange(field: keyof IDMParams, ev: Event): void {
  const sessionId = editor.historySessionId
  if (!sessionId) return
  const input = ev.target as HTMLInputElement
  const value = input.valueAsNumber
  if (!Number.isFinite(value) || value <= 0) {
    input.value = String(sim.idmParams[field])
    return
  }
  historyStack.execute(new SetIDMParamsCommand({ [field]: value }), sessionId)
}

function onMOBILChange(field: keyof MOBILParams, ev: Event): void {
  const sessionId = editor.historySessionId
  if (!sessionId) return
  const input = ev.target as HTMLInputElement
  const value = input.valueAsNumber
  if (!Number.isFinite(value) || value < 0) {
    input.value = String(sim.mobilParams[field])
    return
  }
  historyStack.execute(new SetMOBILParamsCommand({ [field]: value }), sessionId)
}

function onTemplateSaved({ profile }: { profile: CrossSectionProfile }): void {
  profiles.value = [...profiles.value.filter(p => p.id !== profile.id), profile]
  search.value = ''
}

onMounted(() => storeEventBus.on('cross-section:template-saved', onTemplateSaved))

async function reloadCatalog() {
  loadingAssets.value = true
  try {
    await catalog.open()
  } catch (error) {
    assetsError.value = error instanceof Error ? error.message : '目录刷新失败'
    loadingAssets.value = false
  }
}

watch(sessionGeneration, async () => {
  catalog.close()
  assets.value = []
  profiles.value = []
  previews.value = {}
  try {
    await catalog.open()
  } catch {
    sectionError.value = assetsError.value = '登录后目录加载失败，请刷新重试'
  }
})

watch(()=>catalog.directory, async (dir,previous,onCleanup)=>{
  if (!dir) return
  let stale = false
  onCleanup(()=>{ stale=true })
  if (!previous || editor.activeProfileId===previous.settings.defaultProfileId ||
      previous.profiles.some(p=>p.id===editor.activeProfileId) && !dir.profiles.some(p=>p.id===editor.activeProfileId)) {
    editor.setActiveProfile(DEFAULT_PROFILE.id)
    road.setActiveCrossSection(DEFAULT_PROFILE.id)
  }
  loading.value = loadingAssets.value = true
  assets.value = []
  previews.value = {}
  sectionError.value = assetsError.value = ''
  profiles.value = []
  const skipped = [...dir.skipped]
  const personal = await templateApi.listCustomSections(names=>skipped.push(...names)).catch(()=>{
    if (!stale) sectionError.value = '个人横断面加载失败，请刷新重试'
    return []
  })
  if (stale) return
  if (skipped.length) sectionError.value += ' 以下横断面格式无效，未载入：' + skipped.join('、')
  const merged = new Map(dir.profiles.map(p=>[p.id,p]))
  for (const p of [...personal,...profiles.value]) {
    if (merged.has(p.id)) {
      if (dir.profiles.some(system=>system.id===p.id)) sectionError.value += ' 个人断面标识与系统重复，未载入：'+p.name
    } else merged.set(p.id,p)
  }
  profiles.value = [...merged.values()]
  registerCrossSectionProfiles(personal)
  loading.value = false
  try {
    const list = await catalog.list(dir)
    if (stale) return
    assets.value = list
    if (!assetCategories.value.includes(selectedCategory.value)) selectedCategory.value = ''
    loadingAssets.value = false
    await Promise.all(list.filter(a=>a.viewBox && a.counts?.length).map(async a=>{
      try {
        const template = await catalog.detail(dir,a)
        if (!stale) previews.value = {...previews.value,[a.id]:catalogPreview(template.snapshotData as CatalogScene,dir.profiles)}
      } catch {
        if (!stale) assetsError.value = '部分样例预览不可用，请检查断面和模板数据'
      }
    }))
  } catch {
    if (!stale) assetsError.value = '在线样例加载失败，请刷新目录'
  } finally {
    if (!stale) loadingAssets.value = false
  }
},{immediate:true})

onBeforeUnmount(() => {
  assetRequest++
  csEditor.reset()
  storeEventBus.off('cross-section:template-saved', onTemplateSaved)
})
</script>

<style scoped>
.lane-count { display:grid; grid-template-columns:auto 1fr; gap:10px; align-items:center; font-size:12px; }
.lane-hint { color:#a3b1c5; font-size:11px; line-height:1.5; margin:6px 0 10px; }
.lane-badge { font-size:11px; color:#9dceff; white-space:nowrap; }
.left-panel {
  width: 280px;
  background: #1f232b;
  border-right: 1px solid #14171c;
  display: flex; flex-direction: column;
  color: #c8cdd5;
  transition: width 200ms ease;
  overflow: hidden;
}
.left-panel.collapsed { width: 0; border-right: none; }
.panel-tabs { display: flex; align-items: center; height: 36px; background: #181b21; border-bottom: 1px solid #14171c; }
.tab-btn {
  display: flex; align-items: center; justify-content: center; gap: 3px;
  flex: 1; padding: 8px 0; background: transparent; border: none;
  color: #8e94a0; cursor: pointer; font-size: 12px;
}
.tab-btn.active { color: #fff; border-bottom: 2px solid #4a8cd0; }
.tab-label { font-size: 11px; }
.collapse-btn {
  display: flex; align-items: center; justify-content: center;
  width: 28px; height: 100%; background: transparent; border: none;
  color: #8e94a0; cursor: pointer; padding: 0;
}
.panel-search { position: relative; padding: 8px; }
.search-icon { position: absolute; left: 16px; top: 50%; transform: translateY(-50%); color: #6a7180; pointer-events: none; }
.panel-search input {
  width: 100%; box-sizing: border-box;
  padding: 5px 8px 5px 28px; background: #14171c; border: 1px solid #2a2f3a;
  border-radius: 4px; color: #d8dde6; font-size: 12px;
}
.panel-content { flex: 1; overflow-y: auto; padding: 4px 8px 12px; }
.placeholder {
  display: flex; flex-direction: column; align-items: center; gap: 8px;
  padding: 20px 8px; color: #6a7180; text-align: center; font-size: 12px;
}
.placeholder.small { flex-direction: row; gap: 4px; padding: 8px; }
.section-title {
  display: flex; align-items: center; gap: 5px;
  margin: 10px 0 6px; color: #6cb6ff; font-size: 12px; font-weight: 600;
}
.od-details summary { cursor:pointer; color:#9dceff; font-size:12px; padding:8px 0; }
.od-row { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1fr) 68px 24px; gap: 4px; margin-bottom: 5px; }
.od-row input,
.param-row input {
  min-width: 0;
  padding: 4px 6px; background: #14171c; border: 1px solid #2a2f3a;
  color: #d8dde6; border-radius: 3px; font-size: 11px;
}
.od-remove-btn {
  display: flex; align-items: center; justify-content: center;
  background: #2a2f3a; border: 1px solid #383e4a; color: #e06c6c;
  border-radius: 3px; cursor: pointer; padding: 0;
}
.od-remove-btn:hover { background: #3a1f1f; }
.wide-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  width: 100%; padding: 6px; margin: 4px 0 10px;
  background: #2a2f3a; border: 1px solid #383e4a; color: #d8dde6;
  border-radius: 3px; cursor: pointer; font-size: 11px;
}
.wide-btn:hover { background: #313847; }
.param-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 6px; font-size: 12px; color: #aab2bf; }
.param-row input { width: 90px; }
.asset-list { list-style: none; padding: 0; margin: 0; }
.asset-item {
  display: flex; gap: 8px; padding: 6px;
  border-radius: 5px; cursor: pointer;
  margin-bottom: 4px;
  border: 1px solid transparent;
}
.asset-item:hover { background: #262b35; }
.asset-item.active { background: #2c5d99; border-color: #4a8cd0; color: #fff; }
.asset-thumb { width: 70px; height: 40px; background: #14171c; border-radius: 3px; overflow: hidden; }
.section-preview { display: flex; height: 100%; }
.approach-direction { margin:8px 0; padding:7px; background:#191f29; border-radius:4px; }
.approach-direction label { display:flex; align-items:center; gap:10px; font-size:12px; white-space:nowrap; }
.approach-direction small { display:block; margin-top:5px; color:#aab6c8; font-size:11px; }
.approach-preview span { flex:1; min-width:0; display:grid; place-content:center; background:#384759; color:#d6e1f1; font:11px Arial; }
.approach-preview .FORWARD { background:#23537c; color:#aee1ff; }
.approach-preview .BACKWARD + .FORWARD { border-left:2px solid #e7b653; }
.turn-plan { color:#80ccff; font-size:11px; margin:2px 0; }
.asset-item.active .asset-meta { color:#d8e6f7; }
.lane-strip { height: 100%; }
.asset-info { flex: 1; display: flex; flex-direction: column; justify-content: center; }
.asset-name { font-size: 13px; font-weight: 600; }
.asset-meta { font-size: 11px; color: #8e94a0; }
.asset-grid { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; }
.asset-card { min-width: 0; }
.bridge-preview { width:62px; height:56px; padding:3px; border-radius:4px; background:#121c28; fill:none; stroke:#f6b761; stroke-linecap:round; }
.bridge-preview .main { stroke:#77beff; stroke-width:1.8px; }
.bridge-preview .bike { stroke:#65dfbd; }
.asset-load-btn { width: 100%; padding: 9px 10px; border-radius: 5px; background: #262b35; border: 1px solid #343b49; color: #6cb6ff; cursor: pointer; display: flex; align-items: center; text-align: left; gap: 8px; }
.asset-load-btn:disabled { cursor: not-allowed; opacity: .7; }
.asset-load-btn:hover, .asset-load-btn:focus-visible { background: #2d3548; border-color: #6cb6ff; }
.asset-card-info { flex: 1; min-width: 0; }
.asset-card-name { display: block; color: #e2e8f0; font-size: 13px; overflow-wrap: anywhere; }
.asset-card-meta { display: block; font-size: 11px; color: #a8b4c9; margin-top: 3px; }
.category-filter { margin-bottom: 8px; }
.lane-select, .category-select { width: 100%; background: #262b35; color: #c8cdd5; border: 1px solid #3d4455; border-radius: 4px; padding: 5px 8px; font-size: 12px; outline: none; }
.lane-select:focus, .category-select:focus { border-color: #6cb6ff; }
.layer-list { list-style: none; padding: 0; margin: 0; }
.layer-row { padding: 6px 4px; font-size: 13px; }
.layer-row label { display: flex; align-items: center; gap: 8px; cursor: pointer; }
.editor-toggle-row { margin-bottom: 6px; }
.toggle-editor-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  width: 100%; padding: 6px; background: #2c5d99; border: none;
  color: #fff; border-radius: 3px; cursor: pointer; font-size: 12px;
}
.toggle-editor-btn:hover { background: #3a6eaa; }
@keyframes spin { to { transform: rotate(360deg); } }
.spin { animation: spin 1s linear infinite; }
</style>
