/**
 * @file DecalRenderer 组合式函数 — 对齐设计文档 §4.3 DecalRenderer 类
 * 沿切口后的路面断面布置箭头、人行横道及标线
 */
import * as THREE from 'three'
import { roadSections, type RoadSection } from '@/services/roadElevation'
import { triangulateRibbon } from '@/adapters/DelaunayTriangulator'
import { interval } from '@/utils/junctionMarkings'
import { laneLayout } from '@/utils/roadProfiles'
import { isWhiteDivider } from '@/utils/roadMarkings'
import { crosswalkDepth } from '@/services/crosswalks'
import type { Ref } from 'vue'
import type { TurnDirection, RoadSegment } from '@/types/road-network'
import type { LaneMarkingType } from '@/types/traffic-rule'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import {
  getArrowTexture,
  getCrosswalkTexture,
  getMarkingTexture,
} from './decalTextures'

// ─── 贴花 Z-fighting 防护常量 ────────────────────────────────

/** 贴花投影器 Y 偏移量（防止 Z-fighting） */
const DECAL_Y_OFFSET = 0.05
/** 标线贴花单段最大长度 */
const MARKING_SEGMENT_LEN = 10
/** 标线贴花宽度 */
const MARKING_WIDTH = 0.2

/** 计算车道横向偏移量（从路中心到车道中心） */
function computeLaneOffset(
  segmentId: string,
  laneIndex: number,
): number | null {
  const roadStore = useRoadNetworkStore()
  const segment = roadStore.getSegment(segmentId)
  if (!segment) return null
  return laneLayout(segment.profile).centers[laneIndex] ?? null
}

/** 创建贴花材质（共享参数） */
function createDecalMaterial(
  texture: THREE.CanvasTexture,
): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  })
}

// ─── 组合式函数 ──────────────────────────────────────────────

export function useDecalRenderer(
  scene: Ref<THREE.Scene | null>,
  segmentMeshes: Map<string, THREE.Mesh>,
  getSections: (segment: RoadSegment) => RoadSection[] | undefined,
) {
  const decalMeshes: Map<string, THREE.Mesh> = new Map()
  const textureCache: Map<string, THREE.CanvasTexture> = new Map()
  const materialCache: Map<string, THREE.MeshBasicMaterial> = new Map()

  // ─── 工具：获取或创建材质 ──────────────────────────────

  function getOrCreateMaterial(
    cacheKey: string,
    texture: THREE.CanvasTexture,
  ): THREE.MeshBasicMaterial {
    const cached = materialCache.get(cacheKey)
    if (cached) return cached
    const mat = createDecalMaterial(texture)
    materialCache.set(cacheKey, mat)
    return mat
  }

  // ─── 工具：添加贴花 mesh ──────────────────────────────

  function addDecal(key: string, segmentId: string, geometry: THREE.BufferGeometry, material: THREE.MeshBasicMaterial): void {
    const s = scene.value
    if (!s) return

    // 先清除同 key 的旧贴花
    removeDecal(key)

    const mesh = new THREE.Mesh(geometry, material)
    mesh.name = key
    mesh.userData.decalSegmentId = segmentId
    mesh.renderOrder = 1
    s.add(mesh)
    decalMeshes.set(key, mesh)
  }

  function removeDecal(key: string): void {
    const s = scene.value
    const mesh = decalMeshes.get(key)
    if (!mesh) return
    s?.remove(mesh)
    mesh.geometry.dispose()
    decalMeshes.delete(key)
  }

  // ─── renderArrow ─────────────────────────────────────

  function renderArrow(laneId: string, nodeId: string, directions: TurnDirection[]): void {
    const roadStore = useRoadNetworkStore()
    const lane = roadStore.lanes.get(laneId)
    if (!lane) return
    const segment = roadStore.getSegment(lane.segmentId)
    if (!segment) return
    if (!segmentMeshes.has(segment.id) || segment.centerLine.length < 2) return
    const atEnd = segment.endNodeId === nodeId
    if (!atEnd && segment.startNodeId !== nodeId) return
    const offset = computeLaneOffset(segment.id,lane.index)
    if (offset === null) return

    // 路口中心已被切掉，按剩余路段里程在停止线前贴箭头。短段为另一端预留一半长度。
    const sections = getSections(segment) ?? roadSections(segment.centerLine,segment.elevation)
    const total = sections[sections.length-1].arc
    const inset = 1.4 + (useTrafficRuleStore().crossings.get(nodeId)?.has(segment.id) ? crosswalkDepth(total) : 0)
    const length = Math.min(2.5,total/2-inset)
    if (length < .4) return
    const from = atEnd ? total-inset-length : inset
    const samples = interval(sections,from,from+length)
    const ribbon = triangulateRibbon(samples,Math.min(1.25,lane.width*.42),offset,DECAL_Y_OFFSET)
    samples.forEach(({arc},i) => {
      const v = (arc-from)/length
      ribbon.uvs.set(atEnd ? [1,v,0,v] : [0,1-v,1,1-v],i*4)
    })
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position',new THREE.BufferAttribute(ribbon.positions,3))
    geometry.setAttribute('uv',new THREE.BufferAttribute(ribbon.uvs,2))
    geometry.setIndex(new THREE.BufferAttribute(ribbon.indices,1))
    const texture = getArrowTexture(textureCache, directions)
    const matKey = `arrow:${[...directions].sort().join('+')}`
    const material = getOrCreateMaterial(matKey, texture)

    const key = `arrow:${nodeId}:${laneId}`
    addDecal(key, segment.id, geometry, material)
  }

  // ─── renderCrosswalk ─────────────────────────────────

  function renderCrosswalk(nodeId: string): void {
    const roadStore = useRoadNetworkStore()
    const ruleStore = useTrafficRuleStore()
    clearDecals(`crosswalk:${nodeId}:`)
    const arms = ruleStore.crossings.get(nodeId)
    if (!arms) return
    const material = getOrCreateMaterial('crosswalk', getCrosswalkTexture(textureCache))
    for (const [id, cw] of arms) {
      const seg = roadStore.getSegment(id)
      if (!seg || !segmentMeshes.has(id)) continue
      const sections = getSections(seg) ?? roadSections(seg.centerLine, seg.elevation)
      const total = sections[sections.length - 1].arc
      const depth = crosswalkDepth(total)
      const from = seg.startNodeId === nodeId ? 0 : total - depth
      const samples = interval(sections, from, from + depth)
      const { start, end } = laneLayout(seg.profile)
      const ribbon = triangulateRibbon(samples, (end - start) / 2, (start + end) / 2, DECAL_Y_OFFSET)
      samples.forEach(({ arc }, i) => {
        const v = (arc - from) / depth
        ribbon.uvs.set([1, v, 0, v], i * 4)
      })
      const geometry = new THREE.BufferGeometry()
      geometry.setAttribute('position', new THREE.BufferAttribute(ribbon.positions, 3))
      geometry.setAttribute('uv', new THREE.BufferAttribute(ribbon.uvs, 2))
      geometry.setIndex(new THREE.BufferAttribute(ribbon.indices, 1))
      addDecal(`crosswalk:${nodeId}:${cw.position}`, id, geometry, material)
    }
  }

  // ─── renderMarking ───────────────────────────────────

  function renderMarking(laneId: string, markingType: LaneMarkingType): void {
    if (markingType === 'NONE') return
    const roadStore = useRoadNetworkStore()
    const lane = roadStore.lanes.get(laneId)
    if (!lane) return
    const segment = roadStore.getSegment(lane.segmentId)
    if (!segment) return

    if (!segmentMeshes.has(segment.id) || segment.centerLine.length < 2) return
    const laneOffset = computeLaneOffset(lane.segmentId, lane.index)
    if (laneOffset === null) return

    const key = `marking:${segment.id}:${laneId}`
    removeDecal(key)
    if (isWhiteDivider(segment.profile,lane.index,markingType)) return
    const texture = getMarkingTexture(textureCache, markingType)
    texture.wrapS = THREE.RepeatWrapping
    const material = getOrCreateMaterial(`marking:${markingType}`, texture)

    // 纹理横轴沿里程平铺，避免水平投影盒裁掉坡面，或点数少于分段数时贴花挤在起点。
    const sections = getSections(segment) ?? roadSections(segment.centerLine, segment.elevation)
    const layout = laneLayout(segment.profile)
    const edge = lane.index + 1 === layout.medianIndex || lane.index === segment.profile.lanes.length - 1
    const offset = laneOffset + layout.order * (lane.width/2 - (edge ? MARKING_WIDTH/2 : 0))
    const ribbon = triangulateRibbon(sections, MARKING_WIDTH / 2, offset, DECAL_Y_OFFSET)
    sections.forEach(({ arc }, i) => ribbon.uvs.set([arc / MARKING_SEGMENT_LEN, 0, arc / MARKING_SEGMENT_LEN, 1], i * 4))
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(ribbon.positions, 3))
    geometry.setAttribute('uv', new THREE.BufferAttribute(ribbon.uvs, 2))
    geometry.setIndex(new THREE.BufferAttribute(ribbon.indices, 1))
    addDecal(key, segment.id, geometry, material)
  }

  // ─── clearDecals ─────────────────────────────────────

  function clearDecals(prefix: string): void {
    const keysToRemove: string[] = []
    for (const key of decalMeshes.keys()) {
      if (key.startsWith(prefix)) {
        keysToRemove.push(key)
      }
    }
    for (const key of keysToRemove) {
      removeDecal(key)
    }
  }

  // ─── syncAllDecals ───────────────────────────────────

  function syncAllDecals(changed?: ReadonlySet<string>): void {
    const ruleStore = useTrafficRuleStore()
    const road = useRoadNetworkStore()
    const needsLane = (id: string) => !changed || changed.has(road.lanes.get(id)?.segmentId ?? '')

    // 断面替换后旧车道可能不再存在，按绘制时的路段归属清理。
    for (const [key, mesh] of decalMeshes) {
      if (!changed || changed.has(mesh.userData.decalSegmentId)) removeDecal(key)
    }

    // 渲染所有车道箭头
    for (const arrow of ruleStore.movements.arrows) {
      if (arrow.allowedDirections.length > 0 && needsLane(arrow.laneId)) {
        renderArrow(arrow.laneId, arrow.nodeId, arrow.allowedDirections)
      }
    }

    // 渲染所有人行横道（按节点分组）
    for (const [nodeId, arms] of ruleStore.crossings) {
      if (changed && ![...arms.keys()].some(id => changed.has(id))) continue
      renderCrosswalk(nodeId)
    }

    // 渲染所有车道标线
    for (const restriction of ruleStore.laneRestrictions.values()) {
      if (restriction.markingType !== 'NONE' && needsLane(restriction.laneId)) {
        renderMarking(restriction.laneId, restriction.markingType)
      }
    }
  }

  function clearAllDecals(): void {
    const s = scene.value
    for (const [, mesh] of decalMeshes) {
      s?.remove(mesh)
      mesh.geometry.dispose()
    }
    decalMeshes.clear()
  }

  // ─── dispose ─────────────────────────────────────────

  function dispose(): void {
    clearAllDecals()
    // 释放共享材质
    for (const [, mat] of materialCache) {
      mat.dispose()
    }
    materialCache.clear()
    // 释放缓存纹理
    for (const [, tex] of textureCache) {
      tex.dispose()
    }
    textureCache.clear()
  }

  return {
    renderArrow,
    renderCrosswalk,
    renderMarking,
    clearDecals,
    syncAllDecals,
    dispose,
    decalMeshes,
  }
}
