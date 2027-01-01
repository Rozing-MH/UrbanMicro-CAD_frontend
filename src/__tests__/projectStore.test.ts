import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import client from '@/api/client'
import { simulationDefaults } from '@/types/simulation'
import { projectApi } from '@/api/projectApi'
import { templateApi } from '@/api/templateApi'
import { useProjectStore, type ProjectExportData } from '@/stores/projectStore'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useEditorStateStore } from '@/stores/editorStateStore'
import { useSimulationStore } from '@/stores/simulationStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { DEFAULT_PROFILE } from '@/utils/roadProfiles'

const meta = { id: 'p1', name: '原工程', description: '', createdAt: '', updatedAt: '' }

beforeEach(() => {
  vi.restoreAllMocks()
  setActivePinia(createPinia())
  const project = useProjectStore()
  project.setCurrentProject(meta)
  const road = useRoadNetworkStore()
  for (const [id, x] of [['a', 0], ['b', 60]] as const) {
    road.addNode({ id, position: { x, y: 0 }, elevation: 0, controlMode: 'NONE',
      connectedSegmentIds: [], polygonVertices: [] })
  }
  road.addSegment({ id: 's', startNodeId: 'a', endNodeId: 'b', centerLine: [{ x: 0, y: 0 }, { x: 60, y: 0 }],
    profile: DEFAULT_PROFILE, elevation: { mode: 'GROUND', startZ: 0, endZ: 0 }, length: 60, isCurved: false,
    meshData: { positions: new Float32Array(3), indices: new Uint32Array(1), normals: new Float32Array(3), uvs: new Float32Array(2) } })
  road.selectSegment('s')
  road.startDrawing('STRAIGHT', { x: 0, y: 0 }, 'a')
  useTrafficRuleStore().addCrosswalk({ id: 'c', nodeId: 'a', position: 'WEST', isActive: true })
  useSimulationStore().setODMatrix({ pairs: [{ fromNodeId: 'a', toNodeId: 'b', volumePerHour: 10 }] })
  useEditorStateStore().updateHistoryState(0, 2)
  project.markDirty()
})

function exported(): ProjectExportData {
  return JSON.parse(useProjectStore().exportToJson())
}

describe('U77-B 工程写入', () => {
  it('旧档按拓扑优先合并，单侧箭头补齐，方向顺序不影响冲突判断', () => {
    const project = useProjectStore()
    const file = exported()
    const topology = { laneId: 's:lane:1', nodeId: 'a', allowedDirections: ['LEFT', 'RIGHT'] as const, isManualOverride: true }
    const group = file.ruleData.ruleSets.find(set => set.nodeId === 'a')!
    group.laneArrows = [{ ...topology, allowedDirections: ['RIGHT', 'LEFT'] }]
    function read() {
      project.importFromJson(JSON.stringify(file))
      const result = exported()
      expect(result.ruleData.ruleSets.flatMap(set => set.laneArrows)).toEqual(result.topologyData.laneArrows)
      return result.topologyData.laneArrows
    }
    expect(read()).toEqual(group.laneArrows)
    file.topologyData.laneArrows = [{ ...topology, allowedDirections: [...topology.allowedDirections] }]
    expect(read()).toEqual([topology])
    expect(project.arrowWarning).toBe('')
    group.laneArrows[0].isManualOverride = false
    expect(read()).toEqual([topology])
    expect(project.arrowWarning).toContain(topology.laneId)
    group.laneArrows = []
    expect(read()).toEqual([topology])
    expect(project.arrowWarning).toBe('')
  })

  it.each([undefined, { id: 'other', version: 4 }, { id: 'p1', version: 3 }, { id: 'p1', version: 5 }])(
    '拒绝没有明确确认本次版本的保存响应 %j', async data => {
      const project = useProjectStore()
      project.setCurrentProject({ ...meta, version: 3 })
      project.markDirty()
      const before = exported()
      vi.spyOn(client, 'request').mockResolvedValue({ data: { code: 200, data } })
      await expect(project.saveProject()).rejects.toThrow('保存确认')
      expect(project.currentProject?.version).toBe(3)
      expect(project.isDirty).toBe(true)
      expect(project.isSaving).toBe(false)
      expect(exported().ruleData).toEqual(before.ruleData)
    })

  it('未收到响应和重复点击不丢草稿，重试仍使用同一基准版本', async () => {
    const project = useProjectStore()
    project.setCurrentProject({ ...meta, version: 3 })
    project.markDirty()
    const request = vi.spyOn(client, 'request').mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ data: { code: 200, data: { id: meta.id, version: 4 } } })
    const first = project.saveProject()
    await project.saveProject()
    await expect(first).rejects.toThrow('timeout')
    expect(project.isDirty).toBe(true)
    await project.saveProject()
    expect(request.mock.calls.map(([config]) => JSON.parse(String(config.data)).baseVersion)).toEqual([3, 3])
    expect(project.isDirty).toBe(false)
    expect(project.currentProject?.version).toBe(4)
  })

  it('跳过无效个人断面时报告名称并保留其余模板', async () => {
    const report = vi.fn()
    vi.spyOn(client, 'get').mockResolvedValue({ data: { code: 200, data: [
      { name: '缺车道', profile: { lanes: [] } },
      { name: '个人十字', snapshotData: { variants: {} } },
      { name: '系统场景摘要', snapshotData: { key: 'builtin:empty', system: true, counts: [2] } },
      { name: '个人场景摘要', snapshotData: { system: false, counts: [] } },
      { name: '损坏的个人断面', snapshotData: { profile: { lanes: [] }, counts: [2] } },
      { name: '可用', profile: DEFAULT_PROFILE },
    ] } })
    expect(await templateApi.listCustomSections(report)).toEqual([{ ...DEFAULT_PROFILE, name: '可用' }])
    expect(report).toHaveBeenCalledWith(['缺车道', '损坏的个人断面'])
  })

  it('读取内嵌限速和车型，旧工程回退到库预设且不会继承上一工程', () => {
    const file = exported()
    const simulation = file.ruleData.simulation!
    const runtime = simulation.runtime!
    runtime.speedLimit = 37
    runtime.specs.CAR.maxSpeed = 41
    const project = useProjectStore()
    const sim = useSimulationStore()
    project.importFromJson(JSON.stringify(file))
    const input = useTrafficRuleStore().simulationInput(sim.odMatrix, sim.vehicleMix)
    const limits = input.rules.ruleSets.flatMap(s => s.laneRestrictions)
    expect(limits.length).toBeGreaterThan(0)
    expect(limits.every(r => r.restriction.speedLimit === 37)).toBe(true)
    expect(exported().ruleData.simulation?.runtime).toEqual(runtime)
    runtime.specs.CAR.length = 0
    expect(() => project.importFromJson(JSON.stringify(file))).toThrow()
    expect(sim.runtime.specs.CAR.length).toBeGreaterThan(0)
    delete simulation.runtime
    project.importFromJson(JSON.stringify(file))
    expect(project.usesLegacyDefaults).toBe(true)
    expect(sim.runtime.speedLimit).toBe(simulationDefaults().speedLimit)
    expect(sim.runtime.specs).toEqual(simulationDefaults().specs)
  })
})

describe('P03 样例加载', () => {
  it('P04-A 系统断面请求失败或缺少引用时保留正在编辑的工程', async () => {
    const store = useProjectStore()
    const before = exported()
    mockTemplate({counts:[2],variants:{2:{topologyData:{segments:[{profileId:'ramp-1lane'}]}}}})
    const load = vi.spyOn(templateApi, 'listSystemSections')
    load.mockRejectedValueOnce(new Error('连接失败')).mockResolvedValueOnce([DEFAULT_PROFILE])
    await expect(store.loadFromTemplate('builtin:bayi')).rejects.toThrow('连接失败')
    await expect(store.loadFromTemplate('builtin:bayi')).rejects.toThrow('ramp-1lane')
    expect(exported().topologyData).toEqual(before.topologyData)
    expect(exported().ruleData).toEqual(before.ruleData)
  })

  function mockTemplate(snapshotData: unknown) {
    return vi.spyOn(templateApi, 'getTemplate').mockResolvedValue({
      id: 't', name: '样例', category: 'CUSTOM', snapshotData,
    })
  }

  it.each(['旧键', '新键', '混用'])('%s保留 OD、交规和手工边界，重建网格不污染原模板', async kind => {
    const { topologyData: topology, ruleData: rules } = exported()
    topology.nodes[0].polygonVertices = [{x:11,y:13},{x:13,y:13},{x:12,y:15}]
    const source = kind === '旧键' ? { topology, rules } : kind === '混用'
      ? { topologyData: topology, rules } : { topologyData: topology, ruleData: rules }
    const original = structuredClone(source)
    mockTemplate(source)
    const project = useProjectStore()
    project.markSaved()
    expect(await project.loadFromTemplate('t')).toBe(true)
    expect(project.currentProject).toEqual(meta)
    expect(project.isDirty).toBe(true)
    expect(useEditorStateStore().historyLength).toBe(0)
    expect(useRoadNetworkStore().selectedSegmentIds.size).toBe(0)
    expect(useRoadNetworkStore().getSegment('s')?.meshData?.positions.length).toBeGreaterThan(0)
    expect(exported()).toMatchObject({ topologyData: topology, ruleData: rules })
    expect(source).toEqual(original)
  })

  it('损坏的引用和纯断面不能替换现场或清空历史', async () => {
    const project = useProjectStore()
    const { topologyData, ruleData } = exported()
    const request = mockTemplate({ profile: DEFAULT_PROFILE })
    await expect(project.loadFromTemplate('t')).rejects.toThrow(/拓扑/)
    request.mockResolvedValue({id:'t', name:'错误', category:'CUSTOM',
      snapshotData:{ topologyData:{ ...topologyData, nodes:[] } }})
    await expect(project.loadFromTemplate('t')).rejects.toThrow(/端点|连接/)
    expect(exported()).toMatchObject({ topologyData, ruleData })
    expect(useEditorStateStore().historyLength).toBe(2)
    expect(useRoadNetworkStore().selectedSegmentIds.has('s')).toBe(true)
  })

  it('切换工程、重复选样例和请求期间继续编辑都能拦截过期响应', async () => {
    const project = useProjectStore()
    mockTemplate({ topology:{ nodes:[], segments:[] } })
    const stale = project.loadFromTemplate('t')
    const newer = project.loadFromTemplate('t')
    project.markDirty()
    expect(await stale).toBe(false)
    await expect(newer).rejects.toThrow(/有新修改/)
    const leave = project.loadFromTemplate('t')
    project.setCurrentProject(null)
    expect(await leave).toBe(false)
    expect(useRoadNetworkStore().segments.size).toBe(1)
    expect(useEditorStateStore().historyLength).toBe(2)
  })

  it('保留已调整的旧边界并拒绝重复断面车道标识', async () => {
    const project = useProjectStore()
    const { topologyData, ruleData } = exported()
    const boundary = [{x:-15,y:-15},{x:15,y:-15},{x:16,y:15},{x:-15,y:15}]
    const nodes = topologyData.nodes.map(({polygonVertices, ...n}) => ({ ...n, boundary }))
    const topology = { ...topologyData, nodes }
    mockTemplate({ topology, rules:ruleData })
    expect(await project.loadFromTemplate('t')).toBe(true)
    expect(exported().topologyData.nodes[0].polygonVertices).toEqual(boundary)
    const lanes = topology.segments[0].profile.lanes
    lanes[1].id = lanes[0].id
    await expect(project.loadFromTemplate('t')).rejects.toThrow(/重复/)
    expect(exported().topologyData.segments[0].profile.lanes).toEqual(DEFAULT_PROFILE.lanes)
  })
})

describe('P01 local history', () => {
  function historyRequest() {
    const { topologyData, ruleData } = exported()
    return vi.spyOn(projectApi, 'getSnapshot').mockResolvedValue({
      meta, topology: topologyData, rules: ruleData, odMatrix: { pairs: [] },
    })
  }

  it('does not report success or replace the scene after switching projects', async () => {
    const project = useProjectStore()
    const request = historyRequest()
    const pending = project.loadSnapshot(meta.id, 2)
    project.setCurrentProject({ ...meta, id: 'p2' })
    useRoadNetworkStore().clear()
    expect(await pending).toBe(false)
    expect(await project.loadSnapshot(meta.id, 2)).toBe(false)
    expect(request).toHaveBeenCalledTimes(1)
    expect(useRoadNetworkStore().segments.size).toBe(0)
    expect(project.isDirty).toBe(false)
  })

  it('preserves edits made after confirming a history load', async () => {
    const project = useProjectStore()
    historyRequest()
    const pending = project.loadSnapshot(meta.id, 2)
    useRoadNetworkStore().clear()
    project.markDirty()
    await expect(pending).rejects.toThrow(/有新修改/)
    expect(useRoadNetworkStore().segments.size).toBe(0)
    expect(project.isDirty).toBe(true)
  })
})

describe('P02 工程另存和远端校验', () => {
  it('另存提交当前内容，不清除原工程的未保存状态', async () => {
    const store = useProjectStore()
    const copy = { ...meta, id: 'p2', name: '方案 B' }
    const api = vi.spyOn(projectApi, 'saveAs').mockResolvedValue(copy)
    const before = exported()
    expect(await store.saveAs('  方案 B  ')).toEqual(copy)
    expect(api).toHaveBeenCalledWith('p1', copy.name, expect.objectContaining({
      topology: before.topologyData, rules: before.ruleData,
    }))
    expect(store.currentProject).toEqual(meta)
    expect(store.isDirty).toBe(true)
    expect(useEditorStateStore().historyLength).toBe(2)
  })

  it('另存期间继续编辑或切换会话时不打开副本', async () => {
    const store = useProjectStore()
    vi.spyOn(projectApi, 'saveAs').mockResolvedValue({ ...meta, id: 'p2' })
    const pending = store.saveAs('副本')
    store.markDirty()
    await expect(pending).rejects.toThrow(/后续修改/)
    expect(store.isDirty).toBe(true)
    const late = store.saveAs('另一副本')
    store.setCurrentProject(null)
    expect(await late).toBeUndefined()
    expect(store.isSaving).toBe(false)
  })

  it('拒绝损坏的远端历史，保留原图和历史', async () => {
    const store = useProjectStore()
    const before = exported()
    const file = exported()
    file.ruleData.odConfig.pairs[0].fromNodeId = 'gone'
    vi.spyOn(projectApi, 'getSnapshot').mockResolvedValue({
      meta, topology: file.topologyData, rules: file.ruleData, odMatrix: { pairs: [] },
    })
    await expect(store.loadSnapshot(meta.id, 1)).rejects.toThrow(/OD/)
    expect(exported().topologyData).toEqual(before.topologyData)
    expect(exported().ruleData).toEqual(before.ruleData)
    expect(store.isDirty).toBe(true)
    expect(useEditorStateStore().historyLength).toBe(2)
  })
})

describe('R08 local project', () => {
  const corruptions: [string, (data: ProjectExportData) => void][] = [
    ['future format', d => { d.formatVersion = 999 }],
    ['duplicate node', d => { d.topologyData.nodes.push(d.topologyData.nodes[0]) }],
    ['position', d => { d.topologyData.nodes[0].position.x = NaN }],
    ['endpoint', d => { d.topologyData.segments[0].endNodeId = 'missing' }],
    ['incidence', d => { d.topologyData.nodes[0].connectedSegmentIds = [] }],
    ['lane', d => { d.topologyData.lanes[0].segmentId = 'missing' }],
    ['partial lanes', d => { d.topologyData.lanes.pop() }],
    ['edge', d => { d.topologyData.halfEdges[0].twinId = 'missing' }],
    ['profile', d => { d.topologyData.segments[0].profile.lanes[0].width = -1 }],
    ['sidewalk', d => { d.topologyData.segments[0].profile.sidewalk.leftWidth = NaN }],
    ['duplicate crosswalk', d => {
      const set = d.ruleData.ruleSets[0]
      set.crosswalks?.push(...set.crosswalks)
    }],
    ['empty mix', d => { d.ruleData.odConfig.vehicleMix.ratios = [] }],
    ['OD', d => { d.ruleData.odConfig.pairs[0].toNodeId = 'missing' }],
    ['mix', d => { d.ruleData.odConfig.vehicleMix.ratios[0].ratio = NaN }],
    ['crosswalk', d => { d.ruleData.ruleSets[0].crosswalks = JSON.parse('[null]') }],
    ['connector', d => { d.ruleData.ruleSets[0].laneConnectors = JSON.parse('[null]') }],
    ['arrow', d => { d.ruleData.ruleSets[0].laneArrows = JSON.parse('[{"laneId":"s:lane:0","nodeId":"a"}]') }],
  ]
  it.each(corruptions)('rejects %s before replacing any store', (_label, corrupt) => {
    const project = useProjectStore()
    const road = useRoadNetworkStore()
    const original = road.segments.get('s')
    const file = exported()
    file.name = '坏文件'
    corrupt(file)
    expect(() => project.importFromJson(JSON.stringify(file))).toThrow(/无效的工程文件/)
    expect(road.segments.get('s')).toBe(original)
    expect(road.selectedSegmentIds.has('s') && road.isDrawing).toBe(true)
    expect(project.currentProject).toEqual(meta)
    expect(project.isDirty).toBe(true)
    expect(useEditorStateStore().historyLength).toBe(2)
    expect(useTrafficRuleStore().crosswalks.size).toBe(1)
    expect(useSimulationStore().odMatrix.pairs).toHaveLength(1)
  })

  it('omits runtime meshes, restores empty files and drops old drawing state only on success', () => {
    const project = useProjectStore()
    const road = useRoadNetworkStore()
    expect(exported().topologyData.segments[0]).not.toHaveProperty('meshData')
    expect(road.segments.get('s')?.meshData).toBeDefined()
    project.importFromJson(JSON.stringify({ topologyData: { nodes: [], segments: [] }, ruleData: { ruleSets: [] } }))
    expect(road.segments.size).toBe(0)
    expect(road.selectedSegmentIds.size).toBe(0)
    expect(road.isDrawing).toBe(false)
    expect(useEditorStateStore().historyLength).toBe(0)
    expect(project.isDirty).toBe(true)
  })

  it('keeps the legacy OD config when migrating flat rules', () => {
    const file = exported()
    const { odConfig } = file.ruleData
    useProjectStore().importFromJson(JSON.stringify({ ...file, ruleData: { trafficLights: [], odConfig } }))
    expect(exported().ruleData.odConfig).toEqual(odConfig)
  })

  it('ignores late saves after switching projects, including the same id reopened', async () => {
    const project = useProjectStore()
    let finish!: () => void
    vi.spyOn(projectApi, 'save').mockImplementation(() => new Promise(resolve => { finish = () => resolve(7) }))
    const saving = project.saveProject()
    project.setCurrentProject(null)
    project.setCurrentProject(meta)
    project.markDirty()
    finish()
    await saving
    expect(project.isDirty).toBe(true)
    expect(project.currentProject?.version).not.toBe(7)
  })

  it('ignores a stale load after the editor closes', async () => {
    const project = useProjectStore()
    const file = exported()
    vi.spyOn(projectApi, 'get').mockResolvedValue({ meta, topology: file.topologyData, rules: file.ruleData, odMatrix: { pairs: [] } })
    const loading = project.loadProject('p1')
    project.setCurrentProject(null)
    useRoadNetworkStore().clear()
    await loading
    expect(project.currentProject).toBeNull()
    expect(useRoadNetworkStore().segments.size).toBe(0)
  })
})
