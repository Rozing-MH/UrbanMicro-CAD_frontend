import { useRoadFurniture } from './useRoadFurniture'
import { guideLines, stopLine } from '@/utils/junctionMarkings'
import { clippedSections, type JunctionLayout } from '@/services/junctionGeometry'
import * as THREE from 'three'
import { type Ref } from 'vue'
import type { RoadSegment, RoadNode, MeshData, Point2D } from '@/types/road-network'
import { roadSections, type RoadSection } from '@/services/roadElevation'
import { triangulatePolygon, triangulateRibbon } from '@/adapters/DelaunayTriangulator'
import { createAsphaltTexture, ASPHALT_TILE_METERS } from '@/utils/asphaltTexture'
import { buildMarkingGeometries, type MarkingKind } from '@/utils/roadMarkings'

/** Traffic light lamp state for visual rendering */
export type LampState = 'RED' | 'YELLOW' | 'GREEN' | 'OFF'

/** 标线相对路面抬升高度（米），配合 polygonOffset 消除 z-fighting */
const MARKING_Y_OFFSET = 0.03
/** 路口铺面相对路面抬升高度（米）：略高于路面、低于标线，避免 z-fighting */
const JUNCTION_Y_OFFSET = 0.04

export function useRoadRenderer(
  scene: Ref<THREE.Scene | null>,
  overrides: (segmentId: string) => ReadonlySet<number> | undefined,
  hasCrosswalk: (nodeId: string, segmentId: string) => boolean,
) {
  const furniture = useRoadFurniture()
  const layouts = new Map<string, JunctionLayout>()
  const getSections = (seg: RoadSegment) => clippedSections(seg, layouts)
  const segmentMeshes: Map<string, THREE.Mesh> = new Map()
  /** 每条路段的默认车道标线 mesh（由断面派生，不进入 store） */
  const segmentMarkings: Map<string, THREE.Mesh[]> = new Map()
  const nodeMarkers: Map<string, THREE.Mesh> = new Map()
  const intersectionMeshes: Map<string, THREE.Mesh> = new Map()
  const previewLine: { line: THREE.Line | null } = { line: null }

  // Traffic light 3D models keyed by nodeId
  const trafficLightGroups: Map<string, THREE.Group> = new Map()

  // Shared geometries for traffic lights
  const poleGeometry = new THREE.CylinderGeometry(0.12, 0.12, 4, 8)
  const housingGeometry = new THREE.BoxGeometry(0.5, 1.2, 0.35)
  const lampGeometry = new THREE.CircleGeometry(0.12, 16)

  // Materials
  const poleMaterial = new THREE.MeshStandardMaterial({ color: 0x444444, metalness: 0.6, roughness: 0.4 })
  const housingMaterial = new THREE.MeshStandardMaterial({ color: 0x222222, metalness: 0.3, roughness: 0.5 })
  const lampOffMaterial = new THREE.MeshBasicMaterial({ color: 0x333333 })
  const lampRedMaterial = new THREE.MeshBasicMaterial({ color: 0xff2222 })
  const lampYellowMaterial = new THREE.MeshBasicMaterial({ color: 0xffdd00 })
  const lampGreenMaterial = new THREE.MeshBasicMaterial({ color: 0x00ee44 })

  function getLampMaterial(state: LampState): THREE.MeshBasicMaterial {
    switch (state) {
      case 'RED': return lampRedMaterial
      case 'YELLOW': return lampYellowMaterial
      case 'GREEN': return lampGreenMaterial
      default: return lampOffMaterial
    }
  }

  /** 程序化沥青贴图，UV 由几何创建时按世界尺寸平铺 */
  const asphaltTexture = createAsphaltTexture()

  const roadMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: asphaltTexture,
    roughness: 0.95,
    metalness: 0.0,
  })

  // 标线材质共享；polygonOffset 让标线稳定压在路面之上
  const markingWhiteMaterial = new THREE.MeshBasicMaterial({
    color: 0xe8e8e8,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  })
  const markingYellowMaterial = new THREE.MeshBasicMaterial({
    color: 0xe0bb3a,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  })

  function getMarkingMaterial(kind: MarkingKind): THREE.MeshBasicMaterial {
    return kind === 'YELLOW_SOLID' ? markingYellowMaterial : markingWhiteMaterial
  }

  // 框选及确认删除共用高亮材质。
  const highlightMaterial = new THREE.MeshBasicMaterial({
    color: 0xe64a43,
    side: THREE.DoubleSide,
    // 地面道路与网格底板同高，避免覆盖高亮。
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  })

  const intersectionMaterial = roadMaterial

  const nodeMaterial = new THREE.MeshStandardMaterial({
    color: 0xffeb3b,
    emissive: 0x553300,
  })

  function meshDataToGeometry(data: MeshData): THREE.BufferGeometry {
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(data.positions, 3))
    geo.setAttribute('normal', new THREE.BufferAttribute(data.normals, 3))
    geo.setAttribute('uv', new THREE.BufferAttribute(data.uvs, 2))
    geo.setIndex(new THREE.BufferAttribute(data.indices, 1))
    return geo
  }

  function fallbackSegmentGeometry(seg: RoadSegment): THREE.BufferGeometry {
    // 防御：centerLine 缺失或不足两点时返回空 geometry（不可见但不崩溃）
    if (!seg.centerLine || seg.centerLine.length < 2) {
      return new THREE.BufferGeometry()
    }

    const sections = roadSections(seg.centerLine, seg.elevation ?? { startZ: 0, endZ: 0 })
    return meshDataToGeometry(triangulateRibbon(sections, (seg.profile?.totalWidth ?? 8) / 2))
  }

  // 使用同一世界坐标投影，裁切、改变段长和重建路口均不会重置纹理相位。
  function applyUvTiling(geo: THREE.BufferGeometry): void {
    const p = geo.getAttribute('position')
    if (!p) return
    const uv = new Float32Array(p.count*2)
    for (let i=0; i<p.count; i++) {
      uv[2*i] = p.getX(i)/ASPHALT_TILE_METERS
      uv[2*i+1] = p.getZ(i)/ASPHALT_TILE_METERS
    }
    geo.setAttribute('uv',new THREE.BufferAttribute(uv,2))
  }

  function removeMarkings(segmentId: string): void {
    const meshes = segmentMarkings.get(segmentId)
    if (!meshes) return
    for (const mesh of meshes) {
      scene.value?.remove(mesh)
      mesh.geometry.dispose()
    }
    segmentMarkings.delete(segmentId)
  }

  /** 由断面派生默认车道标线，随路面抬升，材质共享 */
  function addMarkings(seg: RoadSegment, sections?: RoadSection[]): void {
    if (!scene.value || !seg.centerLine || seg.centerLine.length < 2) return
    const meshes: THREE.Mesh[] = []
    for (const { kind, geometry } of buildMarkingGeometries(seg.centerLine, seg.profile, seg.elevation, MARKING_Y_OFFSET, sections, overrides(seg.id))) {
      const mesh = new THREE.Mesh(geometry, getMarkingMaterial(kind))
      mesh.renderOrder = 2
      mesh.userData.segmentId = seg.id
      mesh.userData.isRoadMarking = true
      scene.value.add(mesh)
      meshes.push(mesh)
    }
    if (meshes.length > 0) segmentMarkings.set(seg.id, meshes)
  }

  function refreshMarkings(seg: RoadSegment) {
    if (!segmentMeshes.has(seg.id)) return
    removeMarkings(seg.id)
    addMarkings(seg, getSections(seg))
  }

  function addSegment(seg: RoadSegment, roads: Map<string,RoadSegment>): void {
    if (!scene.value) return

    // 先构建新 geometry，成功后再拆除旧 mesh，避免构建失败时留下无渲染的空洞
    const hasValidMeshData = seg.meshData
      && seg.meshData.positions instanceof Float32Array
      && seg.meshData.positions.length > 0
    const sections = getSections(seg)
    const geo = sections ? meshDataToGeometry(triangulateRibbon(sections, (seg.profile?.totalWidth ?? 8)/2))
      : hasValidMeshData ? meshDataToGeometry(seg.meshData!) : fallbackSegmentGeometry(seg)
    applyUvTiling(geo)

    const existing = segmentMeshes.get(seg.id)
    if (existing) {
      scene.value.remove(existing)
      existing.geometry.dispose()
    }
    removeMarkings(seg.id)

    const mesh = new THREE.Mesh(geo, roadMaterial)
    mesh.receiveShadow = true
    mesh.userData.segmentId = seg.id
    scene.value.add(mesh)
    segmentMeshes.set(seg.id, mesh)
    if (!seg.profile?.lanes || !seg.elevation || !seg.centerLine?.length) {
      furniture.remove(seg.id)
      return
    }
    const samples = sections ?? roadSections(seg.centerLine, seg.elevation)
    addMarkings(seg, samples)
    furniture.rebuild(scene.value,seg,samples,roads)
  }

  function removeSegment(id: string): void {
    if (!scene.value) return
    furniture.remove(id)
    removeMarkings(id)
    const mesh = segmentMeshes.get(id)
    if (mesh) {
      scene.value.remove(mesh)
      mesh.geometry.dispose()
      segmentMeshes.delete(id)
    }
  }

  function addNode(node: RoadNode): void {
    if (!scene.value) return
    const existing = nodeMarkers.get(node.id)
    if (existing) {
      scene.value.remove(existing)
      existing.geometry.dispose()
    }

    const geo = new THREE.SphereGeometry(1.2, 16, 12)
    const mesh = new THREE.Mesh(geo, nodeMaterial)
    mesh.position.set(node.position.x, node.elevation + 0.1, node.position.y)
    mesh.userData.nodeId = node.id
    scene.value.add(mesh)
    nodeMarkers.set(node.id, mesh)
  }

  function removeNode(id: string): void {
    if (!scene.value) return
    const mesh = nodeMarkers.get(id)
    if (mesh) {
      scene.value.remove(mesh)
      mesh.geometry.dispose()
      nodeMarkers.delete(id)
    }
  }

  // 预览线材质（复用，避免每次 showPreview 创建新实例泄漏）
  const previewLineMaterial = new THREE.LineBasicMaterial({ color: 0x00ffaa })

  function showPreview(start: { x: number; y: number }, end: { x: number; y: number }): void {
    if (!scene.value) return
    hidePreview()
    const points = [
      new THREE.Vector3(start.x, 0.5, start.y),
      new THREE.Vector3(end.x, 0.5, end.y),
    ]
    const geo = new THREE.BufferGeometry().setFromPoints(points)
    const line = new THREE.Line(geo, previewLineMaterial)
    scene.value.add(line)
    previewLine.line = line
  }

  function hidePreview(): void {
    if (!scene.value || !previewLine.line) return
    scene.value.remove(previewLine.line)
    previewLine.line.geometry.dispose()
    previewLine.line = null
  }

  /**
   * 重建路口铺面。传空多边形即删除该节点的铺面。
   * elevation 由调用方显式给出（store 中的节点高程），缺省时回退到节点标记高度。
   */
  function updateIntersectionPolygon(nodeId: string, polygon: Point2D[], elevation?: number): void {
    if (!scene.value) return
    // Remove existing intersection mesh
    const existing = intersectionMeshes.get(nodeId)
    if (existing) {
      scene.value.remove(existing)
      clearJunctionDetails(existing)
      existing.geometry.dispose()
      intersectionMeshes.delete(nodeId)
    }
    // Create new mesh if polygon is valid
    if (polygon.length < 3) return
    const marker = nodeMarkers.get(nodeId)
    const baseElevation = Number.isFinite(elevation) ? elevation! : (marker ? marker.position.y : 0)
    const meshData = triangulatePolygon(polygon, baseElevation + JUNCTION_Y_OFFSET)
    if (meshData.positions.length === 0) return
    const geo = meshDataToGeometry(meshData)
    applyUvTiling(geo)
    const mesh = new THREE.Mesh(geo, intersectionMaterial)
    mesh.receiveShadow = true
    mesh.userData.nodeId = nodeId
    mesh.userData.isIntersection = true
    mesh.renderOrder = 3
    scene.value.add(mesh)
    intersectionMeshes.set(nodeId, mesh)
  }

  /** 按路口与道路的共用切口更新曲面 */
  function updateIntersectionSurface(nodeId: string, meshData: MeshData): void {
    if (!scene.value) return
    // Remove existing intersection mesh
    const existing = intersectionMeshes.get(nodeId)
    if (existing) {
      scene.value.remove(existing)
      clearJunctionDetails(existing)
      existing.geometry.dispose()
      intersectionMeshes.delete(nodeId)
    }

    if (meshData.positions.length === 0) return
    const geo = meshDataToGeometry(meshData)
    applyUvTiling(geo)
    geo.computeVertexNormals()
    const mesh = new THREE.Mesh(geo, intersectionMaterial)
    mesh.receiveShadow = true
    mesh.userData.nodeId = nodeId
    mesh.userData.isIntersection = true
    mesh.renderOrder = 3
    scene.value.add(mesh)
    intersectionMeshes.set(nodeId, mesh)
  }

  function clearJunctionDetails(surface: THREE.Mesh) {
    for (const child of surface.children) {
      if (child instanceof THREE.Mesh) child.geometry.dispose()
    }
    surface.clear()
  }

  function updateJunctionDetails(node: RoadNode, segments: Map<string,RoadSegment>) {
    const layout = layouts.get(node.id), surface = intersectionMeshes.get(node.id)
    if (!layout || !surface) return
    clearJunctionDetails(surface)
    const add = (name: string, geometry?: THREE.BufferGeometry) => {
      if (!geometry) return
      const mesh = new THREE.Mesh(geometry,markingWhiteMaterial)
      mesh.name = name
      mesh.renderOrder = 4
      surface.add(mesh)
    }
    furniture.addCorners(surface,layout,segments)
    add('guide',guideLines(node,layout,segments))
    if (node.controlMode !== 'TRAFFIC_LIGHT') return
    for (const arm of layout.arms) {
      const seg = segments.get(arm.id)!
      add('stop',stopLine(seg, getSections(seg)!, arm.start, hasCrosswalk(node.id, seg.id)))
    }
  }

  function highlightSegments(ids: ReadonlySet<string>): void {
    for (const [segId, mesh] of segmentMeshes) {
      if (ids.has(segId)) {
        mesh.material = highlightMaterial
      } else {
        mesh.material = roadMaterial
      }
    }
  }

  /** Add a 3D traffic light model at a node position */
  function addTrafficLight(nodeId: string, position: Point2D, elevation: number): void {
    if (!scene.value) return
    removeTrafficLight(nodeId)
    const group = new THREE.Group()
    group.userData.nodeId = nodeId
    // Pole
    const pole = new THREE.Mesh(poleGeometry, poleMaterial)
    pole.position.set(0, 2, 0)
    group.add(pole)
    // Housing
    const housing = new THREE.Mesh(housingGeometry, housingMaterial)
    housing.position.set(0, 4.6, 0)
    group.add(housing)
    // Three lamps: red (top), yellow (middle), green (bottom)
    const lampOffsets = [5.0, 4.6, 4.2]
    const lampInitialStates: LampState[] = ['RED', 'OFF', 'OFF']
    for (let i = 0; i < 3; i++) {
      const lamp = new THREE.Mesh(lampGeometry, getLampMaterial(lampInitialStates[i]))
      lamp.position.set(0, lampOffsets[i], 0.18)
      lamp.userData.isLamp = true
      lamp.userData.lampIndex = i
      group.add(lamp)
    }
    group.position.set(position.x, elevation, position.y)
    scene.value.add(group)
    trafficLightGroups.set(nodeId, group)
  }

  function removeTrafficLight(nodeId: string): void {
    if (!scene.value) return
    const existing = trafficLightGroups.get(nodeId)
    if (existing) {
      // 子 mesh 全部引用模块级共享 geometry，这里只解除场景引用。
      // 若在此 dispose 会连带销毁其余信号灯的 GPU 缓冲区（删除一个灯导致全部灯不可见）。
      // 共享 geometry 生命周期归 dispose() 统一管理。
      scene.value.remove(existing)
      trafficLightGroups.delete(nodeId)
    }
  }

  /** Update lamp states [red, yellow, green] */
  function updateTrafficLightLamps(nodeId: string, states: LampState[]): void {
    const group = trafficLightGroups.get(nodeId)
    if (!group) return
    let lampIdx = 0
    group.traverse((child) => {
      if (child instanceof THREE.Mesh && child.userData.isLamp) {
        if (lampIdx < states.length) {
          child.material = getLampMaterial(states[lampIdx])
          lampIdx++
        }
      }
    })
  }

  function getTrafficLightGroup(nodeId: string): THREE.Group | undefined {
    return trafficLightGroups.get(nodeId)
  }

  function dispose(): void {
    if (!scene.value) return
    furniture.dispose()
    for (const mesh of segmentMeshes.values()) {
      scene.value.remove(mesh)
      mesh.geometry.dispose()
    }
    for (const segmentId of Array.from(segmentMarkings.keys())) {
      removeMarkings(segmentId)
    }
    for (const mesh of nodeMarkers.values()) {
      scene.value.remove(mesh)
      mesh.geometry.dispose()
    }
    for (const mesh of intersectionMeshes.values()) {
      clearJunctionDetails(mesh)
      scene.value.remove(mesh)
      mesh.geometry.dispose()
    }
    for (const group of trafficLightGroups.values()) {
      // 只移除场景节点；共享 geometry 在下方统一 dispose，避免重复释放
      scene.value.remove(group)
    }
    trafficLightGroups.clear()
    hidePreview()
    segmentMeshes.clear()
    segmentMarkings.clear()
    nodeMarkers.clear()
    intersectionMeshes.clear()
    layouts.clear()
    // 共享 Geometry
    poleGeometry.dispose()
    housingGeometry.dispose()
    lampGeometry.dispose()
    // 共享 Material
    poleMaterial.dispose()
    housingMaterial.dispose()
    lampOffMaterial.dispose()
    lampRedMaterial.dispose()
    lampYellowMaterial.dispose()
    lampGreenMaterial.dispose()
    roadMaterial.dispose()
    asphaltTexture.dispose()
    markingWhiteMaterial.dispose()
    markingYellowMaterial.dispose()
    nodeMaterial.dispose()
    highlightMaterial.dispose()
    previewLineMaterial.dispose()
  }

  return {
    addSegment, layouts, getSections,
    removeSegment,
    addNode,
    removeNode,
    showPreview,
    hidePreview,
    highlightSegments,
    updateIntersectionPolygon,
    updateIntersectionSurface,
    updateJunctionDetails,
    addTrafficLight,
    removeTrafficLight,
    updateTrafficLightLamps,
    getTrafficLightGroup,
    dispose,
    segmentMeshes,
    nodeMarkers,
    intersectionMeshes,
    segmentMarkings, refreshMarkings,
    intersectionMaterial,
    trafficLightGroups,
  }
}
