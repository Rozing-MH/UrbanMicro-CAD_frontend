import { defineStore } from 'pinia'
import { ref, shallowRef } from 'vue'
import type { SceneSettings } from '@/services/sceneSettings'
import { defaultEnvironment, type Environment } from '@/services/environment'
import type { TopologyData } from '@/types/road-network'
import type { RuleData } from '@/types/traffic-rule'
import type { MainLaneCount } from '@/utils/roadProfiles'
import type { ODMatrix } from '@/types/simulation'
import { readCatalogScene, readTemplateScene, type CatalogScene } from '@/domain/scene-serializer/template-scene'
import { buildSegmentGeometry } from '@/utils/roadGeometry'
import { useCrossSectionEditorStore } from './crossSectionEditorStore'
import { projectApi } from '@/api/projectApi'
import { templateApi } from '@/api/templateApi'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { useSimulationStore } from '@/stores/simulationStore'
import { useEditorStateStore } from '@/stores/editorStateStore'
import { storeEventBus } from '@/stores/storeEventBus'
import { historyStack } from '@/commands/HistoryStack'
import { SceneSerializer } from '@/domain/scene-serializer'
import { EXPORT_FORMAT_VERSION, readProjectData, readProjectFile } from '@/domain/scene-serializer/project-file'
import type { ProjectPayload, SceneRebuildResult } from '@/domain/scene-serializer'

export interface ProjectMeta {
  version?: number
  id: string
  name: string
  description: string
  createdAt: string
  updatedAt: string
  ownerId?: string
  thumbnail?: string
}

export interface ProjectSnapshot {
  meta: ProjectMeta
  topology: TopologyData
  rules: RuleData
  odMatrix: ODMatrix
}

export interface ProjectDTO {
  id: string
  name: string
  description: string
  topologyData: TopologyData
  ruleData: RuleData
  version: number
  createdAt: string
  updatedAt: string
  ownerId?: string
  thumbnailUrl?: string
}

/** 快照摘要信息 */
export interface SnapshotInfo {
  id: string
  projectId: string
  version: number
  description: string
  createdAt: string
}

/** 本地导入/导出的 JSON 结构 */
export interface ProjectExportData {
  name: string
  description: string
  exportedAt: string
  formatVersion: number
  topologyData: TopologyData
  ruleData: RuleData
}

/** SceneSerializer 单例 */
const serializer = new SceneSerializer()

/** 仅远端允许初始化空对象和旧版空箭头表。校验成功后才替换本地场景。 */
function readRemote(snapshot: ProjectSnapshot): SceneRebuildResult {
  const empty = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length
  const topology = snapshot.topology
  const topologyData = empty(topology) ? { nodes: [], segments: [] }
    : empty(topology.laneArrows) ? { ...topology, laneArrows: [] } : topology
  const ruleData = empty(snapshot.rules) ? { ruleSets: [] } : snapshot.rules
  return readProjectData({ topologyData, ruleData }, serializer).scene
}

export const useProjectStore = defineStore('project', () => {
  const sceneSettings = shallowRef<SceneSettings>({})
  const environment = shallowRef(defaultEnvironment)
  function setEnvironment(value:Environment = defaultEnvironment) {
    environment.value = value
  }
  const currentProject = ref<ProjectMeta | null>(null)
  const isDirty = ref(false)
  const lastSavedAt = ref<string | null>(null)
  const projectList = ref<ProjectMeta[]>([])
  const isLoadingList = ref(false)

  // ---- 快照列表状态 ----
  const usesLegacyDefaults = ref(false)
  const arrowWarning = ref('')
  function dismissArrowWarning() { arrowWarning.value = '' }
  const snapshots = ref<SnapshotInfo[]>([])
  const snapshotsTotal = ref(0)
  const isLoadingSnapshots = ref(false)

  const isSaving = ref(false)
  let projectSession = 0
  const editRevision = ref(0)
  let restoreGeneration = 0

  function setCurrentProject(meta: ProjectMeta | null): void {
    dismissArrowWarning()
    if (!meta) {
      sceneSettings.value = {}
      setEnvironment()
    }
    clearSnapshots()
    projectSession++
    restoreGeneration++
    isSaving.value = false
    currentProject.value = meta
    isDirty.value = false
    lastSavedAt.value = meta ? new Date().toISOString() : null
  }

  function markDirty(): void {
    editRevision.value++
    isDirty.value = true
  }

  function markSaved(): void {
    dismissArrowWarning()
    isDirty.value = false
    lastSavedAt.value = new Date().toISOString()
  }

  function setProjectList(list: ProjectMeta[]): void {
    projectList.value = list
  }

  function setLoadingList(loading: boolean): void {
    isLoadingList.value = loading
  }

  function updateProjectMeta(patch: Partial<ProjectMeta>): void {
    if (!currentProject.value) return
    currentProject.value = { ...currentProject.value, ...patch, updatedAt: new Date().toISOString() }
    markDirty()
  }

  /**
   * 将 SceneSerializer 反序列化结果应用到各 Store。
   * 提取公共逻辑，避免 3 处重复。
   */
  function applySceneResult(result: SceneRebuildResult): void {
    const [first] = result.arrowConflicts
    arrowWarning.value = first
      ? `拓扑与规则箭头冲突（${result.arrowConflicts.length} 处），已采用拓扑箭头。请核对节点 ${first.nodeId}、车道 ${first.laneId}，保存时将同步两处。`
      : ''
    sceneSettings.value = result.sceneSettings
    setEnvironment(result.environment)
    restoreGeneration++
    const editor = useEditorStateStore()
    editor.setActiveTool('SELECT')
    editor.setViewMode('EDIT')
    const roadStore = useRoadNetworkStore()
    roadStore.clearSelection()
    roadStore.setHoveredSegment(null)
    roadStore.cancelDrawing()
    roadStore.restoreNetwork(result.network)

    // 路由 legacy 规则中的车道箭头到 roadNetworkStore
    for (const arrow of result.pendingLaneArrows) {
      roadStore.setLaneArrow(arrow)
    }

    const ruleStore = useTrafficRuleStore()
    ruleStore.selectLight(null)
    ruleStore.restoreRules(result.ruleSets)

    const simStore = useSimulationStore()
    simStore.reset()
    simStore.restoreOptions(result.simulation)
    usesLegacyDefaults.value = !result.simulation?.runtime && result.network.segments.size > 0
    simStore.setODMatrix(result.odMatrix)
    simStore.setVehicleMix(result.vehicleMix)

    // 通知需要重建 mesh
    if (result.requiresMeshRebuild) {
      storeEventBus.emit('scene:mesh-rebuild-needed', {})
    }
  }

  /**
   * 清除命令历史栈并重置编辑器历史状态。
   * 在 loadProject / loadSnapshot / importFromJson 后调用，
   * 防止旧命令的 undo 产生不一致状态。
   */
  function resetHistoryAfterRestore(): void {
    historyStack.clear()
    const editor = useEditorStateStore()
    editor.updateHistoryState(-1, 0)
  }

  /** 退出、切换或替换工程后丢弃旧请求，反序列化成功才切换元数据。 */
  async function loadProject(projectId: string): Promise<void> {
    const gen = ++restoreGeneration
    const snapshot = await projectApi.get(projectId)
    if (gen !== restoreGeneration) return
    const result = readRemote(snapshot)
    setCurrentProject(snapshot.meta)
    applySceneResult(result)
    resetHistoryAfterRestore()
    if (usesLegacyDefaults.value) useEditorStateStore().showNotification({
      type: 'warning', message: '旧工程未记录默认限速和车型规格，暂用当前系统预设，保存后固定', durationMs: 6000,
    })
  }

  function serializeCurrentScene(): ProjectPayload {
    const road = useRoadNetworkStore()
    const sim = useSimulationStore()
    const rules = useTrafficRuleStore().serialize(sim.odMatrix, sim.vehicleMix)
    const payload = serializer.serialize(road, rules.ruleSets, sim.odMatrix, sim.vehicleMix)
    payload.ruleData.simulation = sim.options()
    payload.topologyData.sceneSettings = structuredClone(sceneSettings.value)
    const layer = environment.value
    if (layer.spans.length || !layer.autoBuildings || !layer.autoRiver) payload.topologyData.environment = layer
    return payload
  }

  async function saveProject(): Promise<void> {
    await submitScene()
  }

  async function saveAs(name: string): Promise<ProjectMeta | undefined> {
    if (!name.trim()) throw new Error('工程名称不能为空')
    return submitScene(name.trim())
  }

  async function submitScene(copyName?: string): Promise<ProjectMeta | undefined> {
    if (!currentProject.value) throw new Error('未加载工程')
    if (isSaving.value) return
    const session = projectSession
    const revision = editRevision.value
    isSaving.value = true
    try {
      const payload = serializeCurrentScene()
      const snapshot = {
        meta: currentProject.value,
        topology: payload.topologyData,
        rules: payload.ruleData,
        odMatrix: { pairs: payload.ruleData.odConfig.pairs },
      }
      if (copyName) {
        const copy = await projectApi.saveAs(snapshot.meta.id, copyName, snapshot)
        if (session !== projectSession) return
        if (revision !== editRevision.value) {
          throw new Error('副本已创建，后续修改仍在当前工程，请单独保存')
        }
        return copy
      }
      const version = await projectApi.save(snapshot.meta.id, snapshot)
      if (session !== projectSession) return
      currentProject.value.version = version
      // 旧请求只确认提交时的版本，不能清除随后编辑或重新打开工程的未保存状态。
      if (revision === editRevision.value) markSaved()
    } finally {
      if (session === projectSession) isSaving.value = false
    }
  }

  /**
   * 获取工程快照版本列表。
   * 对齐设计文档 FR5.3：GET /api/projects/{id}/snapshots
   */
  async function fetchSnapshots(projectId: string, page: number = 1, size: number = 20): Promise<void> {
    isLoadingSnapshots.value = true
    try {
      const result = await projectApi.listSnapshots(projectId, page, size)
      if (currentProject.value?.id !== projectId) return
      snapshots.value = result.items
      snapshotsTotal.value = result.total
    } finally {
      isLoadingSnapshots.value = false
    }
  }

  /**
   * 加载指定版本快照并恢复所有 Store。
   * 对齐设计文档 FR5.3：GET /api/projects/{id}/snapshots/{version}
   * 只替换本地场景，返回是否成功应用，避免过期请求提示加载成功。
   */
  async function loadSnapshot(projectId: string, version: number): Promise<boolean> {
    if (projectId !== currentProject.value?.id) return false
    const gen = ++restoreGeneration
    const revision = editRevision.value
    const snapshot = await projectApi.getSnapshot(projectId, version)
    if (gen !== restoreGeneration) return false
    if (revision !== editRevision.value) throw new Error('加载期间工程有新修改，请重新选择历史版本')

    const result = readRemote(snapshot)
    applySceneResult(result)
    resetHistoryAfterRestore()

    markDirty()
    return true
  }

  /**
   * 导出当前工程为 JSON 字符串。
   * 对齐设计文档 FR5：本地 JSON 导出完整工程快照
   */
  function exportToJson(): string {
    if (!currentProject.value) throw new Error('No project loaded')

    const payload = serializeCurrentScene()

    const exportData: ProjectExportData = {
      name: currentProject.value.name,
      description: currentProject.value.description,
      exportedAt: new Date().toISOString(),
      formatVersion: EXPORT_FORMAT_VERSION,
      topologyData: payload.topologyData,
      ruleData: payload.ruleData,
    }

    return JSON.stringify(exportData, null, 2)
  }

  /**
   * 从 JSON 字符串导入工程数据并恢复所有 Store。
   * 对齐设计文档 FR5：本地 JSON 导入完整工程快照
   * 使用运行时验证确保导入数据结构完整。
   */
  function importFromJson(jsonStr: string): void {
    const { scene, name, description } = readProjectFile(jsonStr, serializer)
    applySceneResult(scene)
    resetHistoryAfterRestore()
    if (currentProject.value) {
      updateProjectMeta({
        name: name ?? currentProject.value.name,
        description: description ?? currentProject.value.description,
      })
    } else {
      markDirty()
    }
  }

  /**
   * 从模板一键加载到当前工程。
   * 对齐设计文档 FR5：样例库一键加载
   * 获取模板的 snapshotData，通过 SceneSerializer 反序列化后恢复到各 Store。
   */
  async function loadFromTemplate(templateId: string, count: MainLaneCount = 2): Promise<boolean> {
    if (!currentProject.value) throw new Error('未加载工程')
    const gen = ++restoreGeneration
    const revision = editRevision.value
    const template = await templateApi.getTemplate(templateId)
    if (gen !== restoreGeneration) return false
    if (!template) throw new Error('模板不存在')
    const catalog = template.snapshotData as CatalogScene | undefined
    const result = catalog?.variants
      ? readCatalogScene(catalog,count,await templateApi.listSystemSections(),serializer)
      : readTemplateScene(template.snapshotData, template.name, serializer)
    if (gen !== restoreGeneration) return false
    // 先准备完整网格，再一次替换，避免每返回一段都触发全场景重绘。
    await Promise.all(Array.from(result.network.segments.values(), async s => {
      s.meshData = await buildSegmentGeometry(s.centerLine, s.profile, s.elevation)
    }))
    if (gen !== restoreGeneration) return false
    if (revision !== editRevision.value) throw new Error('加载期间工程有新修改，请重新选择模板')
    useCrossSectionEditorStore().reset()
    applySceneResult({ ...result, requiresMeshRebuild: false })
    resetHistoryAfterRestore()
    markDirty()
    storeEventBus.emit('scene:fit-template', {viaduct:template.category==='VIADUCT'})
    return true
  }

  function clearSnapshots(): void {
    snapshots.value = []
    snapshotsTotal.value = 0
  }

  return {
    currentProject, isDirty, isSaving, editRevision, lastSavedAt, projectList, isLoadingList,
    sceneSettings, environment, setEnvironment,
    usesLegacyDefaults, arrowWarning, dismissArrowWarning, snapshots, snapshotsTotal, isLoadingSnapshots,
    setCurrentProject, markDirty, markSaved, setProjectList, setLoadingList, updateProjectMeta,
    loadProject, saveProject, saveAs,
    fetchSnapshots, loadSnapshot, clearSnapshots,
    exportToJson, importFromJson, loadFromTemplate,
  }
})
