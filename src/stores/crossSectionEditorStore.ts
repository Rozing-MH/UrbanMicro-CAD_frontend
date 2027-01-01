import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import type { CrossSectionProfile, LaneDef, MedianDef, SidewalkDef, LaneType, LaneDirection } from '@/types/road-network'
import { templateApi } from '@/api/templateApi'
import { buildSegmentGeometry } from '@/utils/roadGeometry'
import { DEFAULT_PROFILE, sectionWidth, registerCrossSectionProfiles } from '@/utils/roadProfiles'
import { storeEventBus } from '@/stores/storeEventBus'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useEditorStateStore } from '@/stores/editorStateStore'
import { SetCrossSectionCommand } from '@/commands/roadCommands'
import { historyStack } from '@/commands/HistoryStack'

export const useCrossSectionEditorStore = defineStore('crossSectionEditor', () => {
  const targetSegmentId = ref<string | null>(null)
  const profile = ref<CrossSectionProfile | null>(null)
  const previewDirty = ref(false)
  const profileName = ref('')
  const oneWay = ref(false)
  let sourceProfile: CrossSectionProfile | null = null
  let laneSequence = 0

  const isEditing = computed(() => targetSegmentId.value !== null || profile.value !== null)

  const forwardLaneCount = computed(() =>
    profile.value?.lanes.filter(l => l.direction === 'FORWARD' || l.direction === 'BOTH').length ?? 0,
  )

  const backwardLaneCount = computed(() =>
    profile.value?.lanes.filter(l => l.direction === 'BACKWARD' || l.direction === 'BOTH').length ?? 0,
  )

  function getForwardLaneCount(): number {
    return forwardLaneCount.value
  }

  function getBackwardLaneCount(): number {
    return backwardLaneCount.value
  }

  const directionValid = computed(() => oneWay.value
    ? (forwardLaneCount.value === 0) !== (backwardLaneCount.value === 0)
    : forwardLaneCount.value > 0 && backwardLaneCount.value > 0)

  function setOneWay(value: boolean): void {
    oneWay.value = value
  }

  function stopPreview(): void {
    previewDirty.value = false
  }

  function startEditing(initialProfile: CrossSectionProfile | null, segmentId?: string): void {
    targetSegmentId.value = segmentId ?? null
    sourceProfile = segmentId ? initialProfile : null
    const base = initialProfile ?? DEFAULT_PROFILE
    profile.value = {
      ...base,
      id: `custom-${Date.now().toString(36)}`,
      lanes: base.lanes.map(l => ({ ...l })),
      median: { ...DEFAULT_PROFILE.median, ...base.median },
      sidewalk: { ...DEFAULT_PROFILE.sidewalk, ...base.sidewalk },
    }
    if (segmentId) {
      const segment = useRoadNetworkStore().getSegment(segmentId)
      if (segment?.furniture && segment.profile === initialProfile) profile.value.furniture = segment.furniture
    }
    laneSequence = base.lanes.length
    profileName.value = initialProfile?.name ?? ''
    oneWay.value = forwardLaneCount.value === 0 || backwardLaneCount.value === 0
    recalcTotalWidth()
    previewDirty.value = false
  }

  function reset(): void {
    sourceProfile = null
    targetSegmentId.value = null
    profile.value = null
    profileName.value = ''
    previewDirty.value = false
  }

  function addLane(direction: LaneDirection = 'BACKWARD', type: LaneType = 'CAR', width: number = 3.5): void {
    if (!profile.value) return
    let id: string
    do { id = 'cl' + laneSequence++ } while (
      profile.value.lanes.some(l => l.id === id) || sourceProfile?.lanes.some(l => l.id === id)
    )
    const lanes = [...profile.value.lanes, { id, width, type, direction }]
    updateLanes(lanes)
  }

  function removeLane(index: number): void {
    if (!profile.value) return
    const target = profile.value.lanes[index]
    if (!target) return

    const remaining = profile.value.lanes.filter((_, i) => i !== index)
    const fwd = remaining.filter(l => l.direction === 'FORWARD' || l.direction === 'BOTH').length
    const bwd = remaining.filter(l => l.direction === 'BACKWARD' || l.direction === 'BOTH').length
    if (!remaining.length) throw new Error('至少保留一条车道')
    if (!oneWay.value && (fwd < 1 || bwd < 1)) {
      throw new Error('至少保留1条正向车道和1条反向车道')
    }

    if (remaining.length === 1) updateMedian({ type: 'NONE' })
    updateLanes(remaining)
  }

  function updateLane(index: number, updates: Partial<LaneDef>): void {
    if (!profile.value || index < 0 || index >= profile.value.lanes.length) return
    const lanes = profile.value.lanes.map((l, i) => i === index ? { ...l, ...updates } : l)
    updateLanes(lanes)
  }

  function updateMedian(patch: Partial<MedianDef>): void {
    if (!profile.value) return
    const median = { ...profile.value.median, ...patch }
    median.width = median.type === 'NONE' ? 0 : Math.min(5, Math.max(0.5, median.width))
    profile.value = { ...profile.value, median }
    previewDirty.value = true
    recalcTotalWidth()
  }

  function updateSidewalk(patch: Partial<SidewalkDef>): void {
    if (!profile.value) return
    profile.value = { ...profile.value, sidewalk: { ...profile.value.sidewalk, ...patch } }
    previewDirty.value = true
    recalcTotalWidth()
  }

  function setProfileName(name: string): void {
    profileName.value = name
  }

  function buildProfile(): CrossSectionProfile | null {
    if (!profile.value) return null
    if (!directionValid.value) throw new Error(oneWay.value ? '单向路须保持同一方向' : '请保留正向和反向车道')
    return {
      ...profile.value,
      lanes: profile.value.lanes.map(l => ({ ...l })),
      sidewalk: { ...profile.value.sidewalk },
      median: { ...profile.value.median },
      name: profileName.value.trim() || '自定义断面',
      totalWidth: sectionWidth(profile.value),
    }
  }

  async function applyToSegment(segmentId: string): Promise<void> {
    const p = buildProfile()
    if (!p) throw new Error('无可应用的断面')
    const editorState = useEditorStateStore()
    const roadStore = useRoadNetworkStore()
    const sessionId = editorState.historySessionId
    if (!sessionId) throw new Error('无活跃编辑会话')
    const segment = roadStore.getSegment(segmentId)
    if (!segment) throw new Error('目标路段不存在')
    const editingOriginal = segmentId === targetSegmentId.value
    if (editingOriginal && sourceProfile !== segment.profile) throw new Error('断面已变化，请重新打开编辑器')
    const draft = profile.value
    const mesh = await buildSegmentGeometry(segment.centerLine, p, segment.elevation)
    if (!historyStack.isSessionActive(sessionId) || draft !== profile.value ||
      roadStore.getSegment(segmentId) !== segment || !roadStore.selectedSegmentIds.has(segmentId)) return
    try {
      await historyStack.execute(new SetCrossSectionCommand(segmentId, p, mesh, editingOriginal), sessionId)
    } catch (error) {
      previewDirty.value = false
      throw error
    }
    if (!historyStack.isSessionActive(sessionId)) return
    registerCrossSectionProfiles([p])
    editorState.setActiveProfile(p.id)
    roadStore.setActiveCrossSection(p.id)
    storeEventBus.emit('cross-section:profile-changed', { profileId: p.id, segmentId })
    editorState.clearError()
    reset()
  }

  async function saveAsTemplate(name: string): Promise<void> {
    const p = buildProfile()
    if (!p) throw new Error('无可保存的断面')

    const saved: CrossSectionProfile = {
      ...p,
      id: `user-${Date.now().toString(36)}`,
      name: name.trim(),
    }

    const editorState = useEditorStateStore()
    const sessionId = editorState.historySessionId
    await templateApi.saveCrossSection({
      name: saved.name,
      category: 'CUSTOM',
      profile: saved,
    })

    if (editorState.historySessionId !== sessionId) return
    registerCrossSectionProfiles([saved])

    storeEventBus.emit('cross-section:template-saved', { profile: saved })
    editorState.showNotification({ type: 'success', message: '已保存模板「' + saved.name + '」', durationMs: 2500 })
    editorState.setActiveProfile(saved.id)

    const roadStore = useRoadNetworkStore()
    roadStore.setActiveCrossSection(saved.id)
  }

  function updateLanes(lanes: LaneDef[]): void {
    if (!profile.value) return
    const previous = profile.value
    // 改宽度、名称保留配对。增删或反向后，旧序号可能指向另一条分界。
    const changed = lanes.length !== previous.lanes.length ||
      lanes.some((lane,i) => lane.direction !== previous.lanes[i].direction)
    profile.value = { ...previous, lanes }
    if (changed) delete profile.value.junctionGuides
    previewDirty.value = true
    recalcTotalWidth()
  }

  function recalcTotalWidth(): void {
    if (!profile.value) return
    profile.value = { ...profile.value, totalWidth: sectionWidth(profile.value) }
  }

  return {
    oneWay, setOneWay, directionValid, stopPreview,
    targetSegmentId, profile, previewDirty, profileName, isEditing,
    forwardLaneCount, backwardLaneCount,
    startEditing, reset, addLane, removeLane, updateLane,
    updateMedian, updateSidewalk, setProfileName,
    buildProfile, applyToSegment, saveAsTemplate,
    getForwardLaneCount, getBackwardLaneCount,
  }
})
