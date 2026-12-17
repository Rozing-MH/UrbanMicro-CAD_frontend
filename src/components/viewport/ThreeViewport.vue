<template>
  <div ref="containerRef" class="three-viewport" :style="{ cursor: drawCursorStyle }">
    <div v-if="hint" class="viewport-hint">{{ hint }}</div>
    <div
      v-if="drawHud"
      class="draw-hud"
      :class="{ 'hud-invalid': drawHud.invalid, 'hud-shake': hudShake }"
    >
      <div class="hud-line hud-snap">{{ drawHud.snapLabel }}</div>
      <div v-if="drawHud.metrics" class="hud-line hud-metrics">{{ drawHud.metrics }}</div>
      <div v-if="drawHud.reason" class="hud-line hud-reason">禁止确认：{{ drawHud.reason }}</div>
    </div>
    <div v-if="evaluationStore.evalMode !== 'NONE'" class="viewport-legend">
      <div class="legend-title">{{ legendTitle }}</div>
      <template v-if="evaluationStore.evalMode === 'LOS'">
        <div class="legend-los">
          <span v-for="g in ['A','B','C','D','E','F']" :key="g" class="los-cell" :data-grade="g">{{ g }}</span>
        </div>
      </template>
      <template v-else>
        <div class="legend-bar"></div>
        <div class="legend-labels">
          <span>低</span><span>中</span><span>高</span>
        </div>
      </template>
    </div>
    <LaneArrowPicker
      :visible="arrowPickerVisible"
      :position="arrowPickerPosition"
      :lane-id="arrowPickerLaneId"
      :node-id="arrowPickerNodeId"
      :current-directions="arrowPickerDirections"
      @apply="onArrowPickerApply"
      @cancel="onArrowPickerCancel"
    />
    <Teleport to="body">
      <div v-if="trPickerVisible" class="tr-picker" :style="{ left: trPickerPosition.x + 'px', top: trPickerPosition.y + 'px' }">
        <div class="tr-picker-title">转向限制</div>
        <div class="tr-picker-row">
          <label>来向路段</label>
          <select v-model="trPickerFromSegId">
            <option v-for="s in trPickerConnectedSegs" :key="s.id" :value="s.id">{{ s.label }}</option>
          </select>
        </div>
        <div class="tr-picker-row">
          <label>去向路段</label>
          <select v-model="trPickerToSegId">
            <option v-for="s in trPickerConnectedSegs" :key="s.id" :value="s.id">{{ s.label }}</option>
          </select>
        </div>
        <div class="tr-picker-row">
          <label>限制类型</label>
          <select v-model="trPickerRestriction">
            <option v-for="opt in restrictionOpts" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
        </div>
        <div class="tr-picker-actions">
          <button @click="onTurnRestrictionApply">确认</button>
          <button @click="onTurnRestrictionCancel">取消</button>
        </div>
      </div>
    </Teleport>
    <!-- Box selection overlay for BULLDOZER batch delete -->
    <div
      v-if="boxSelectActive && boxSelectStart && boxSelectEnd"
      class="box-select-rect"
      :style="{
        left: Math.min(boxSelectStart.x, boxSelectEnd.x) + 'px',
        top: Math.min(boxSelectStart.y, boxSelectEnd.y) + 'px',
        width: Math.abs(boxSelectEnd.x - boxSelectStart.x) + 'px',
        height: Math.abs(boxSelectEnd.y - boxSelectStart.y) + 'px',
      }"
    />
    <div v-if="boxSelectActive && boxSelectedSegmentIds.size > 0" class="box-select-info">
      已选中 {{ boxSelectedSegmentIds.size }} 条路段
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, shallowRef, computed, onMounted, onBeforeUnmount, watch, type Ref } from 'vue'
import * as THREE from 'three'
import { useThreeRenderer } from '@/composables/useThreeRenderer'
import { useRoadRenderer, type LampState } from '@/composables/useRoadRenderer'
import { useVehicleRenderer } from '@/composables/useVehicleRenderer'
import { useCameraControls } from '@/composables/useCameraControls'
import { useGizmoControls } from '@/composables/useGizmoControls'
import { useNodeAdjustmentStore, type GizmoMode } from '@/stores/nodeAdjustmentStore'
import { getTangentHandleWorldPosition, buildSubPatchCurves } from '@/services/tangentHandleService'
import { getGeometryWorker } from '@/workers'
import { useHeatmap } from '@/composables/useHeatmap'
import { useFlightLines } from '@/composables/useFlightLines'
import { buildFlightLines } from '@/services/flightLineService'
import { useLOSBadges } from '@/composables/useLOSBadges'
import { useGroundGrid } from '@/composables/useGroundGrid'
import { useDecalRenderer } from '@/composables/useDecalRenderer'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useEditorStateStore, type ToolMode } from '@/stores/editorStateStore'
import { useSimulationStore } from '@/stores/simulationStore'
import { useEvaluationStore } from '@/stores/evaluationStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { useCrossSectionEditorStore } from '@/stores/crossSectionEditorStore'
import { storeEventBus } from '@/stores/storeEventBus'
import { historyStack, type HistorySessionId } from '@/commands/HistoryStack'
import {
  DrawRoadCommand,
  AddTrafficLightCommand,
  CreateParallelSegmentCommand,
  DeleteSegmentCommand,
  MoveNodeCommand,
  MoveVertexCommand,
  SetLaneArrowCommand,
  SetLaneConnectorCommand,
  SetTangentDirectionCommand,
  SetTurnRestrictionCommand,
  UpgradeSegmentCommand,
  BatchDeleteCommand,
} from '@/commands/roadCommands'
import { buildSegmentGeometry, createSegmentFromPoints, rebuildCurvedCenterLine } from '@/utils/roadGeometry'
import { getProfileById } from '@/utils/roadProfiles'
import { buildQuadraticCenterLine, approximateCurveLength } from '@/adapters/BezierJsAdapter'
import { smartSnap, buildViewTransform, snapAngle, type SnapResult, type GuideLine } from '@/services/snapService'
import { healOnSegmentAdd, recalculateBoundary, splitSegmentAtPoint, type SplitResult } from '@/services/topologyHealingService'
import {
  adjustElevation,
  classifyPointerGesture,
  estimateRoadCost,
  headingDegrees,
  polylineLength,
  resolveDrawSnap,
  slopePercent,
  validateSegment,
  ELEVATION_STEP_COARSE,
  ELEVATION_STEP_FINE,
  ELEVATION_WHEEL_COARSE,
  ELEVATION_WHEEL_FINE,
  MIN_SEGMENT_LENGTH,
  SNAP_KIND_LABEL,
  type DrawSnapTarget,
  type PointerSample,
} from '@/services/drawingInteractionService'
import LaneArrowPicker from '@/components/panels/LaneArrowPicker.vue'
import type { Lane, LaneConnector, Point2D, Point3D, RoadSegment, RoadNode, CrossSectionProfile, MeshData, TurnDirection, ElevationMode, DrawingMode, AngleAnnotation } from '@/types'
import { SLOPE_LIMITS } from '@/types/road-network'
import { calculateAngleAnnotation, segmentDirectionAtNode } from '@/services/angleAnnotationService'
import { MeasurementCommand } from '@/commands/MeasurementCommand'
import type { MeasurementResult } from '@/commands/MeasurementCommand'
import type { TurnRestriction as TurnRestrictionType } from '@/types/traffic-rule'

const DEFAULT_PROFILE: CrossSectionProfile = {
  id: 'default-2lane',
  name: '默认双车道',
  lanes: [
    { id: 'l1', width: 3.5, type: 'CAR', direction: 'FORWARD' },
    { id: 'l2', width: 3.5, type: 'CAR', direction: 'BACKWARD' },
  ],
  median: { width: 0, type: 'NONE' },
  sidewalk: { leftWidth: 1.5, rightWidth: 1.5, hasCurb: true },
  totalWidth: 8,
}

const KNOWN_PROFILES: Record<string, CrossSectionProfile> = {
  [DEFAULT_PROFILE.id]: DEFAULT_PROFILE,
  'arterial-4lane-bus': {
    id: 'arterial-4lane-bus',
    name: '四车道公交干道',
    lanes: [
      { id: 'l1', width: 3.5, type: 'BUS', direction: 'FORWARD' },
      { id: 'l2', width: 3.5, type: 'CAR', direction: 'FORWARD' },
      { id: 'l3', width: 3.5, type: 'CAR', direction: 'BACKWARD' },
      { id: 'l4', width: 3.5, type: 'BUS', direction: 'BACKWARD' },
    ],
    median: { width: 1.5, type: 'GRASS' },
    sidewalk: { leftWidth: 2, rightWidth: 2, hasCurb: true },
    totalWidth: 19.5,
  },
}

const containerRef = ref<HTMLDivElement | null>(null)
const roadStore = useRoadNetworkStore()
const editorStore = useEditorStateStore()
const simStore = useSimulationStore()
const evaluationStore = useEvaluationStore()
const trafficRuleStore = useTrafficRuleStore()
const csEditor = useCrossSectionEditorStore()

// Pass containerRef at construction — renderer auto-inits via its own onMounted
const renderer = useThreeRenderer(containerRef)

// Derive reactive scene/camera refs from renderer state
const sceneRef = computed(() => renderer.state.value?.scene ?? null) as Ref<THREE.Scene | null>
const cameraRef = computed(() => renderer.state.value?.camera ?? null) as Ref<THREE.PerspectiveCamera | null>

// Pass scene/camera refs to all dependant composables
const roadRenderer = useRoadRenderer(sceneRef)
const decalRenderer = useDecalRenderer(sceneRef, roadRenderer.segmentMeshes, roadRenderer.intersectionMeshes)
const vehicleRenderer = useVehicleRenderer(sceneRef)
const cameraControls = useCameraControls(cameraRef, containerRef)
const nodeAdjustStore = useNodeAdjustmentStore()
const gizmoControls = useGizmoControls(
  cameraRef, containerRef, sceneRef, computed(() => nodeAdjustStore.gizmoMode),
  () => { cameraControls.state.isDragging = false; cameraControls.state.isOrbiting = false },
  commitGizmoDrag,
)
const heatmap = useHeatmap(sceneRef)
const flightLines = useFlightLines(sceneRef)
/** LOS badges — initialized in onMounted after scene is created */
const losBadges = shallowRef<ReturnType<typeof useLOSBadges> | null>(null)
const groundGrid = useGroundGrid(sceneRef)

function genId(): string {
  return Math.random().toString(36).slice(2, 11) + Date.now().toString(36)
}

function isCurrentHistorySession(sessionId: HistorySessionId): boolean {
  return editorStore.historySessionId === sessionId && historyStack.isSessionActive(sessionId)
}

async function executeHistoryCommand(
  command: Parameters<typeof historyStack.execute>[0],
  sessionId: HistorySessionId,
): Promise<void> {
  if (!isCurrentHistorySession(sessionId)) return
  await historyStack.execute(command, sessionId)
}

const hint = computed(() => {
  switch (editorStore.activeTool) {
    case 'ROAD_DRAW': {
      const ctx = roadStore.drawingContext
      if (ctx.mode === 'CURVE' && curveEndPoint.value) return '移动鼠标调整曲线弧度，左键确认，右键取消'
      if (ctx.mode === 'FREE') {
        return ctx.state === 'IDLE'
          ? '按住左键拖拽手绘道路，松开确认，Backspace 删除最后一点'
          : '松开左键确认手绘段，Backspace 删除最后一点，右键取消'
      }
      if (ctx.state !== 'IDLE') {
        return '左键点击确认终点并连续绘制 · 右键/Esc 取消当前段 · PageUp/PageDown 调整高程 · Shift 角度约束'
      }
      return '左键点击设置起点 · 右键/Esc 退出 · Shift 角度约束 · Alt 禁用吸附 · Ctrl 临时切换网格吸附'
    }
    case 'ROAD_UPGRADE': return '点击路段，使用左侧当前断面原位升级'
    case 'PARALLEL_ROAD': return '点击路段，按当前断面宽度生成平行路'
    case 'BULLDOZER': return '点击删除路段，或拖拽框选批量删除'
    case 'ROAD_EDIT': return '左键选择节点拖动调整'
    case 'NODE_ADJUST': return isDraggingVertex.value ? '拖拽顶点调整边界，Esc 取消' : '点击选择路口，拖拽顶点调整边界形状'
    case 'TRAFFIC_LIGHT': return '点击交叉口添加信号灯'
    case 'LANE_CONNECTOR': return selectedLaneAnchor.value ? '点击目标车道完成连接，Esc 取消' : '点击源车道锚点开始连接'
    case 'LANE_ARROW': return '点击车道锚点设置转向箭头'
    case 'TURN_RESTRICTION': return '点击交叉口节点设置转向限制'
    case 'MEASURE': return '依次点击起点和终点测量距离'
    default: return ''
  }
})

const legendTitle = computed(() => {
  switch (evaluationStore.evalMode) {
    case 'LOS': return 'LOS 服务水平'
    case 'SPEED': return '平均车速 (m/s)'
    case 'DENSITY': return '密度 (辆/km)'
    case 'DELAY': return '平均延误 (s)'
    default: return ''
  }
})

const raycaster = new THREE.Raycaster()
const pointer = new THREE.Vector2()
const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0)

function screenToWorld(event: MouseEvent): Point2D | null {
  const camera = cameraRef.value
  if (!camera || !containerRef.value) return null
  const rect = containerRef.value.getBoundingClientRect()
  pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1
  pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1
  raycaster.setFromCamera(pointer, camera)
  const target = new THREE.Vector3()
  if (raycaster.ray.intersectPlane(groundPlane, target)) {
    return { x: target.x, y: target.z }
  }
  return null
}

function snapPoint(p: Point2D): Point2D {
  const ctx = roadStore.drawingContext
  const cam = cameraRef.value
  const container = containerRef.value
  let viewTransform = null
  if (cam && container) {
    viewTransform = buildViewTransform(
      { position: { x: cam.position.x, y: cam.position.y, z: cam.position.z }, fov: cam.fov },
      container.clientWidth,
      container.clientHeight,
    )
  }
  const result = smartSnap(p, roadStore.nodes, roadStore.segments, {
    gridSnap: editorStore.snapToGrid,
    gridSize: editorStore.gridSize,
    roadSnap: editorStore.snapToRoad,
    startNodeId: ctx.startNodeId,
    startPoint: ctx.startPoint,
    freeMode: shiftHeld.value || roadStore.drawingContext.mode === 'FREE',
    viewTransform,
  })
  lastSnapResult.value = result
  return result.point
}

function updateSnapVisuals(result: SnapResult | null): void {
  const scene = sceneRef.value
  if (!scene) return

  // Remove old guide line
  if (guideLineMesh) {
    scene.remove(guideLineMesh)
    guideLineMesh.geometry.dispose()
    guideLineMesh = null
  }
  // Remove old snap highlight
  if (snapHighlightMesh) {
    scene.remove(snapHighlightMesh)
    snapHighlightMesh = null
  }

  if (!result) return

  // Highlight snapped node
  if (result.snappedToNode) {
    const node = roadStore.nodes.get(result.snappedToNode)
    if (node) {
      snapHighlightMesh = new THREE.Mesh(snapHighlightGeometry, snapHighlightMaterial)
      snapHighlightMesh.rotation.x = -Math.PI / 2
      snapHighlightMesh.position.set(node.position.x, 0.15, node.position.y)
      scene.add(snapHighlightMesh)
    }
  } else if (result.snappedToRoad) {
    // 分段吸附：在投影点显示环形高亮（确认后在此分裂并创建节点）
    snapHighlightMesh = new THREE.Mesh(snapHighlightGeometry, snapHighlightMaterial)
    snapHighlightMesh.rotation.x = -Math.PI / 2
    snapHighlightMesh.position.set(result.point.x, 0.15, result.point.y)
    scene.add(snapHighlightMesh)
  }

  // Draw guide line for angle snap
  if (result.angleSnapped && result.guideLine) {
    const gl = result.guideLine
    const pts = [new THREE.Vector3(gl.start.x, 0.1, gl.start.y), new THREE.Vector3(gl.end.x, 0.1, gl.end.y)]
    const geo = new THREE.BufferGeometry().setFromPoints(pts)
    guideLineMesh = new THREE.Line(geo, guideLineMaterial)
    guideLineMesh.computeLineDistances()
    scene.add(guideLineMesh)
  }
}

function clearSnapVisuals(): void {
  const scene = sceneRef.value
  if (guideLineMesh && scene) {
    scene.remove(guideLineMesh)
    guideLineMesh.geometry.dispose()
    guideLineMesh = null
  }
  if (snapHighlightMesh && scene) {
    scene.remove(snapHighlightMesh)
    snapHighlightMesh = null
  }
  lastSnapResult.value = null
}

// ============================================================
// 画路交互（城市天际线风格）
// 点击—移动—点击（主模式）/ 按下—拖拽—松开（自由手绘），
// 吸附优先级：节点 → 分段 → 网格 → 自由地形（12px 进入 / 18px 释放）
// ============================================================

interface DrawHudState {
  snapLabel: string
  metrics: string
  reason: string | null
  invalid: boolean
}

const drawHud = ref<DrawHudState | null>(null)
const hudShake = ref(false)
const drawCursor = ref<'crosshair' | 'copy' | 'not-allowed'>('crosshair')
const drawCursorStyle = computed(() => (
  editorStore.activeTool === 'ROAD_DRAW' ? drawCursor.value : 'crosshair'
))
/** 起点吸附目标：确认前不落地，取消时不留孤儿节点 */
let pendingStart: DrawSnapTarget | null = null
/** 最近一次预览目标，用于高程调整后重绘 */
let lastPreviewTarget: DrawSnapTarget | null = null
let pointerDownSample: PointerSample | null = null
const altHeld = ref(false)
const ctrlHeld = ref(false)
const freehandCapturing = ref(false)
const freehandPoints: Point2D[] = []
let shakeTimer: ReturnType<typeof setTimeout> | null = null
let flashTimer: ReturnType<typeof setTimeout> | null = null
const flashMeshes: THREE.Mesh[] = []
const flashMaterial = new THREE.MeshBasicMaterial({
  color: 0x8ef7ff, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false,
})

/** 屏幕像素 → 世界单位（吸附半径换算） */
function drawPixelsToUnits(px: number): number {
  const cam = cameraRef.value
  const container = containerRef.value
  if (!cam || !container || container.clientHeight <= 0) return px * 0.1
  return buildViewTransform(
    { position: { x: cam.position.x, y: cam.position.y, z: cam.position.z }, fov: cam.fov },
    container.clientWidth,
    container.clientHeight,
  ).pixelsToWorldUnits(px)
}

/** 画路专用吸附：Alt 禁用吸附，Ctrl 临时翻转网格吸附 */
function snapPointForDraw(raw: Point2D): DrawSnapTarget {
  const target = resolveDrawSnap({
    raw,
    nodes: roadStore.nodes,
    segments: roadStore.segments,
    pixelsToWorldUnits: drawPixelsToUnits,
    gridEnabled: editorStore.snapToGrid !== ctrlHeld.value,
    gridSize: editorStore.gridSize,
    disableSnap: altHeld.value,
    previous: lastPreviewTarget,
  })
  lastPreviewTarget = target
  return target
}

/** Shift 角度约束：优先对齐既有道路切向，其次 15° 整数倍 */
function constrainByShift(
  target: DrawSnapTarget,
  start: Point2D,
  startNodeId: string | null,
): { target: DrawSnapTarget; guide: GuideLine } | null {
  if (target.kind === 'NODE' || target.kind === 'SEGMENT') return null
  const result = snapAngle(start, target.point, roadStore.segments, roadStore.nodes, startNodeId, false)
  if (!result.guideLine) return null
  return { target: { ...target, point: result.end }, guide: result.guideLine }
}

/**
 * 把吸附目标解析成节点。
 * 新建节点此时不落地，交由 DrawRoadCommand 负责入 store/撤销，
 * 避免确认失败时留下孤儿节点。
 */
function materializeDrawNode(target: DrawSnapTarget): { node: RoadNode; created: boolean } | null {
  if (target.kind === 'NODE' && target.nodeId) {
    const node = roadStore.getNode(target.nodeId)
    return node ? { node, created: false } : null
  }
  if (target.kind === 'SEGMENT' && target.segmentId) {
    const newNodeId = splitSegmentAtSnapPoint(target.segmentId, target.point)
    const node = newNodeId ? roadStore.getNode(newNodeId) : undefined
    if (!node) {
      editorStore.showNotification({ type: 'warning', message: '该分段已分裂，请重新选择落点', durationMs: 2500 })
      return null
    }
    return { node, created: false }
  }
  const found = findOrCreateNode(target.point)
  return { node: found.node, created: found.created }
}

/** 在现有分段的吸附点处分裂并创建节点（与拓扑愈合同为非撤销路径） */
function splitSegmentAtSnapPoint(segmentId: string, point: Point2D): string | null {
  const seg = roadStore.getSegment(segmentId)
  if (!seg) return null
  const split = splitSegmentAtPoint(seg, point, roadStore.nodes, genId)
  if (!split) return null
  roadStore.addNode(split.node)
  roadRenderer.addNode(split.node)
  for (const half of [split.seg1, split.seg2]) {
    roadStore.addSegment(half)
    roadRenderer.addSegment(half)
  }
  roadStore.removeSegment(seg.id)
  roadRenderer.removeSegment(seg.id)
  recalculateBoundaryForNode(split.node.id)
  recalculateBoundaryForNode(seg.startNodeId)
  recalculateBoundaryForNode(seg.endNodeId)
  return split.node.id
}

/** 统计当前预览的 HUD 数据（长度 / 角度 / 坡度 / 成本 / 无效原因） */
function buildDrawHud(target: DrawSnapTarget, profile: CrossSectionProfile): DrawHudState {
  const ctx = roadStore.drawingContext
  const hud: DrawHudState = {
    snapLabel: `吸附：${SNAP_KIND_LABEL[target.kind]}`,
    metrics: '',
    reason: null,
    invalid: false,
  }
  if (ctx.state === 'IDLE' || !ctx.startPoint) return hud
  const centerLine = [ctx.startPoint, target.point]
  const length = polylineLength(centerLine)
  const slope = slopePercent(ctx.startElevation, ctx.endElevation, length)
  const cost = estimateRoadCost(length, profile)
  const relativeHeight = ctx.endElevation - ctx.startElevation
  const parts = [
    `${length.toFixed(1)}m`,
    `${headingDegrees(ctx.startPoint, target.point).toFixed(0)}°`,
    `${slope.toFixed(1)}%`,
    `¥${cost.toLocaleString()}`,
  ]
  if (ctx.currentElevationMode !== 'GROUND') parts.push(`高差 ${relativeHeight.toFixed(1)}m`)
  hud.metrics = parts.join(' · ')
  const validation = validateSegment({
    centerLine,
    length,
    slopePct: slope,
    slopeLimit: SLOPE_LIMITS[ctx.currentElevationMode],
    allowSteep: editorStore.allowSteepSlope,
    existingSegments: roadStore.segments.values(),
    startNodeId: ctx.startNodeId,
  })
  if (!validation.valid) {
    hud.invalid = true
    hud.reason = validation.reason
  }
  return hud
}

function clearDrawHud(): void {
  drawHud.value = null
  drawCursor.value = 'crosshair'
  lastPreviewTarget = null
}

function shakeDrawHud(): void {
  if (shakeTimer) clearTimeout(shakeTimer)
  hudShake.value = false
  hudShake.value = true
  shakeTimer = setTimeout(() => { hudShake.value = false; shakeTimer = null }, 420)
}

/** 节点确认闪烁（复用共享材质，仅新建 ring geometry） */
function flashNode(nodeId: string): void {
  const scene = sceneRef.value
  const node = roadStore.getNode(nodeId)
  if (!scene || !node) return
  const mesh = new THREE.Mesh(new THREE.RingGeometry(0.9, 1.6, 20), flashMaterial)
  mesh.rotation.x = -Math.PI / 2
  mesh.position.set(node.position.x, node.elevation + 0.2, node.position.y)
  scene.add(mesh)
  flashMeshes.push(mesh)
  if (flashTimer) clearTimeout(flashTimer)
  flashTimer = setTimeout(() => {
    for (const m of flashMeshes) {
      sceneRef.value?.remove(m)
      m.geometry.dispose()
    }
    flashMeshes.length = 0
    flashTimer = null
  }, 700)
}

/** 生成成功短促提示音（非关键路径，失败静默） */
function playConfirmTone(): void {
  try {
    const audio = new AudioContext()
    const osc = audio.createOscillator()
    const gain = audio.createGain()
    osc.frequency.value = 880
    gain.gain.value = 0.04
    osc.connect(gain)
    gain.connect(audio.destination)
    osc.start()
    osc.stop(audio.currentTime + 0.08)
    osc.onended = () => { void audio.close() }
  } catch {
    // 浏览器不支持或自动播放被拦截时忽略
  }
}

/** 起点确认：记录吸附目标并进入绘制状态，不立即落地节点 */
function beginDrawAt(target: DrawSnapTarget): void {
  const ctx = roadStore.drawingContext
  pendingStart = target
  const startNodeId = target.kind === 'NODE' ? (target.nodeId ?? null) : null
  roadStore.startDrawing(ctx.mode, { ...target.point }, startNodeId)
  lastPreviewTarget = target
  if (startNodeId) flashNode(startNodeId)
  drawHud.value = {
    snapLabel: target.kind === 'SEGMENT' ? '起点：将在此处创建节点' : `起点：${SNAP_KIND_LABEL[target.kind]}`,
    metrics: '',
    reason: null,
    invalid: false,
  }
  drawCursor.value = 'crosshair'
}

/** 取消未确认段：回到悬停态但保留工具（右键第二下 / 失焦 / Esc 首层） */
function cancelCurrentSegment(): void {
  pendingStart = null
  freehandCapturing.value = false
  freehandPoints.length = 0
  resetCurveState()
  roadStore.cancelDrawing()
  clearPreview()
  clearDrawHud()
  clearSnapVisuals()
  document.body.style.cursor = ''
}

/** 把起点连续绘制到已确认的节点 */
function continueFromNode(nodeId: string): void {
  const node = roadStore.getNode(nodeId)
  if (!node) {
    roadStore.cancelDrawing()
    return
  }
  beginDrawAt({ kind: 'NODE', point: { ...node.position }, nodeId, distancePx: 0 })
}

interface LaneAnchor {
  segmentId: string
  laneId: string
  laneIndex: number
  point: Point2D
  elevation: number
}

let previewGroup: THREE.Group | null = null
let simTickInFlight = false
const isDragging = ref(false)
const dragNodeId = ref<string | null>(null)
const dragStartNodePos = ref<Point2D | null>(null)

// Curve drawing state: after setting start+end, mouse controls the Bezier handle
const curveEndPoint = ref<Point2D | null>(null)
const curveEndNodeId = ref<string | null>(null)
const curveEndNodeCreated = ref(false)
const curveEndNode = ref<RoadNode | null>(null)

// Smart snap state
const shiftHeld = ref(false)
const lastSnapResult = ref<SnapResult | null>(null)
let guideLineMesh: THREE.Line | null = null
let snapHighlightMesh: THREE.Mesh | null = null
const snapHighlightGeometry = new THREE.RingGeometry(0.8, 1.2, 16)
const snapHighlightMaterial = new THREE.MeshBasicMaterial({ color: 0x00ff88, transparent: true, opacity: 0.8, side: THREE.DoubleSide, depthWrite: false })
const guideLineMaterial = new THREE.LineDashedMaterial({ color: 0x00ff88, dashSize: 0.5, gapSize: 0.3, transparent: true, opacity: 0.6 })
const selectedLaneAnchor = ref<LaneAnchor | null>(null)
const laneAnchorMeshes: Map<string, THREE.Mesh> = new Map()
const laneConnectorMeshes: Map<string, THREE.Line> = new Map()
const laneAnchorGeometry = new THREE.SphereGeometry(0.3, 8, 8)
const laneAnchorMaterial = new THREE.MeshBasicMaterial({ color: 0x41c9ff })
const selectedLaneAnchorMaterial = new THREE.MeshBasicMaterial({ color: 0xffd166 })
const laneConnectorMaterial = new THREE.LineBasicMaterial({ color: 0xffb020 })

// Node adjust (FR2.1) — polygon boundary vertex editing
const nodeAdjustVertexGeometry = new THREE.SphereGeometry(0.35, 10, 10)
const nodeAdjustVertexMaterial = new THREE.MeshBasicMaterial({ color: 0xff6644 })
const nodeAdjustSelectedVertexMaterial = new THREE.MeshBasicMaterial({ color: 0xffff00 })
const nodeAdjustOutlineMaterial = new THREE.LineBasicMaterial({ color: 0xff6644, transparent: true, opacity: 0.7 })
const nodeAdjustVertexMeshes = new Map<string, THREE.Mesh>() // key: `${nodeId}:${vertexIndex}`
const nodeAdjustOutlineMeshes = new Map<string, THREE.Line>() // key: nodeId
const isDraggingVertex = ref(false)
const dragVertexNodeId = ref<string | null>(null)
const dragVertexIndex = ref<number>(-1)
const dragVertexStartPos = ref<Point2D | null>(null)

// Tangent handles (FR2.2) — 3D handle arrows for surface blending
const tangentHandleGeometry = new THREE.ConeGeometry(0.25, 0.8, 8)
const tangentHandleMaterial = new THREE.MeshBasicMaterial({ color: 0x00ccff }) // cyan
const tangentHandleActiveMaterial = new THREE.MeshBasicMaterial({ color: 0xffff00 }) // yellow when dragging
const tangentLineMaterial = new THREE.LineBasicMaterial({ color: 0x00ccff, transparent: true, opacity: 0.6 })
const tangentHandleMeshes = new Map<string, THREE.Mesh>() // key: `${nodeId}:${handleIdx}`
const tangentLineMeshes = new Map<string, THREE.Line>() // key: `${nodeId}:${handleIdx}`
const isDraggingTangent = ref(false)
const dragTangentNodeId = ref<string | null>(null)
const dragTangentIndex = ref<number>(-1)
const dragTangentStartDir = ref<Point3D | null>(null)
const dragTangentStartLen = ref<number>(0)

// Box selection state (BULLDOZER batch delete)
const boxSelectActive = ref(false)
const boxSelectStart = ref<{ x: number; y: number } | null>(null)
const boxSelectEnd = ref<{ x: number; y: number } | null>(null)
const boxSelectedSegmentIds = ref<Set<string>>(new Set())

// Gizmo drag tracking — commit MoveNodeCommand on drag end
const gizmoDragNodeId = ref<string | null>(null)
const gizmoDragStartPos = ref<Point2D | null>(null)

// Road preview materials (shared, not disposed per-frame)
const previewSurfaceMaterial = new THREE.MeshBasicMaterial({
  color: 0x3a7bd5,
  transparent: true,
  opacity: 0.4,
  side: THREE.DoubleSide,
  depthWrite: false,
})
/** 坡度超限时的路面色（模块级共享，避免每帧新建材质泄漏） */
const previewSurfaceOverLimitMaterial = new THREE.MeshBasicMaterial({
  color: 0xcc3333,
  transparent: true,
  opacity: 0.5,
  side: THREE.DoubleSide,
  depthWrite: false,
})
const previewLaneDividerMaterial = new THREE.LineDashedMaterial({
  color: 0xffffff,
  dashSize: 0.5,
  gapSize: 0.3,
  transparent: true,
  opacity: 0.7,
})
const previewCenterLineMaterial = new THREE.LineBasicMaterial({
  color: 0xffcc00,
  transparent: true,
  opacity: 0.8,
})
const previewCenterLineDashedMaterial = new THREE.LineDashedMaterial({
  color: 0xffcc00,
  dashSize: 1,
  gapSize: 0.5,
  transparent: true,
  opacity: 0.6,
})
const previewEdgeMaterial = new THREE.LineBasicMaterial({
  color: 0x666666,
  transparent: true,
  opacity: 0.5,
})

// Lane arrow picker state
const arrowPickerVisible = ref(false)
const arrowPickerPosition = ref({ x: 0, y: 0 })
const arrowPickerLaneId = ref('')
const arrowPickerNodeId = ref('')
const arrowPickerDirections = ref<TurnDirection[]>([])
// Lane arrow decals now managed by decalRenderer (replaced Sprite-based rendering)

// Angle annotation state (FR1.9)
let angleAnnotationGroup: THREE.Group | null = null

// MEASURE tool state (FR1.9)
const measureStartNodeId = ref<string | null>(null)
const measureStartPos = ref<Point2D | null>(null)
const measureStartElev = ref(0)
const measurementMeshes: THREE.Group[] = [] // all active measurement visuals

// Turn restriction picker state
const trPickerVisible = ref(false)
const trPickerPosition = ref({ x: 0, y: 0 })
const trPickerNodeId = ref('')
const trPickerFromSegId = ref('')
const trPickerToSegId = ref('')
const trPickerRestriction = ref<TurnRestrictionType['restriction']>('NO_LEFT')
const trPickerConnectedSegs = ref<{ id: string; label: string }[]>([])

const RESTRICTION_OPTIONS: { value: TurnRestrictionType['restriction']; label: string }[] = [
  { value: 'NO_LEFT', label: '禁止左转' },
  { value: 'NO_RIGHT', label: '禁止右转' },
  { value: 'NO_STRAIGHT', label: '禁止直行' },
  { value: 'NO_UTURN', label: '禁止掉头' },
  { value: 'NONE', label: '无限制' },
]
const restrictionOpts = RESTRICTION_OPTIONS

async function buildRoadMesh(centerLine: Point2D[], profile: CrossSectionProfile, elevation: number): Promise<MeshData> {
  return buildSegmentGeometry(centerLine, profile, elevation)
}

function makePreviewLine(
  start: Point2D, end: Point2D,
  nx: number, ny: number, offset: number, elev: number,
  material: THREE.Material,
): THREE.Line {
  const geom = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(start.x + nx * offset, elev, start.y + ny * offset),
    new THREE.Vector3(end.x + nx * offset, elev, end.y + ny * offset),
  ])
  return new THREE.Line(geom, material)
}

function createMeasurementSprite(text: string): THREE.Sprite {
  const canvas = document.createElement('canvas')
  const W = 256, H = 64
  canvas.width = W
  canvas.height = H
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = 'rgba(0, 0, 0, 0.65)'
  ctx.beginPath()
  ctx.moveTo(8, 0)
  ctx.lineTo(W - 8, 0)
  ctx.quadraticCurveTo(W, 0, W, 8)
  ctx.lineTo(W, H - 8)
  ctx.quadraticCurveTo(W, H, W - 8, H)
  ctx.lineTo(8, H)
  ctx.quadraticCurveTo(0, H, 0, H - 8)
  ctx.lineTo(0, 8)
  ctx.quadraticCurveTo(0, 0, 8, 0)
  ctx.closePath()
  ctx.fill()
  ctx.fillStyle = '#ffffff'
  ctx.font = 'bold 28px sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, W / 2, H / 2)
  const texture = new THREE.CanvasTexture(canvas)
  const spriteMat = new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false })
  const sprite = new THREE.Sprite(spriteMat)
  sprite.scale.set(4, 1, 1)
  return sprite
}

// ============================================================
// Angle Annotation (FR1.9)
// ============================================================

function createAngleSprite(text: string): THREE.Sprite {
  const canvas = document.createElement('canvas')
  const W = 192, H = 48
  canvas.width = W
  canvas.height = H
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = 'rgba(80, 40, 180, 0.75)'
  ctx.beginPath()
  ctx.moveTo(8, 0)
  ctx.lineTo(W - 8, 0)
  ctx.quadraticCurveTo(W, 0, W, 8)
  ctx.lineTo(W, H - 8)
  ctx.quadraticCurveTo(W, H, W - 8, H)
  ctx.lineTo(8, H)
  ctx.quadraticCurveTo(0, H, 0, H - 8)
  ctx.lineTo(0, 8)
  ctx.quadraticCurveTo(0, 0, 8, 0)
  ctx.closePath()
  ctx.fill()
  ctx.fillStyle = '#ffffff'
  ctx.font = 'bold 24px sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, W / 2, H / 2)
  const texture = new THREE.CanvasTexture(canvas)
  const spriteMat = new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false })
  const sprite = new THREE.Sprite(spriteMat)
  sprite.scale.set(3, 0.75, 1)
  return sprite
}

/** 创建两条路段夹角的弧线可视化 */
function createAngleArc(
  nodePos: Point2D,
  elevation: number,
  nodeId: string,
  seg1: RoadSegment,
  seg2: RoadSegment,
): THREE.Line | null {
  const dir1 = segmentDirectionAtNode(seg1, nodeId)
  const dir2 = segmentDirectionAtNode(seg2, nodeId)
  if (!dir1 || !dir2) return null

  const m1 = Math.sqrt(dir1.x * dir1.x + dir1.y * dir1.y)
  const m2 = Math.sqrt(dir2.x * dir2.x + dir2.y * dir2.y)
  if (m1 < 1e-9 || m2 < 1e-9) return null

  // Normalize direction vectors
  const n1 = { x: dir1.x / m1, y: dir1.y / m1 }
  const n2 = { x: dir2.x / m2, y: dir2.y / m2 }

  // Draw arc from dir1 to dir2
  const ARC_RADIUS = 2.0
  const arcPoints: THREE.Vector3[] = []
  const startAngle = Math.atan2(n1.y, n1.x)
  const endAngle = Math.atan2(n2.y, n2.x)

  // Determine shortest arc direction
  let delta = endAngle - startAngle
  if (delta > Math.PI) delta -= 2 * Math.PI
  if (delta < -Math.PI) delta += 2 * Math.PI

  const STEPS = Math.max(8, Math.ceil(Math.abs(delta) / (Math.PI / 16)))
  for (let i = 0; i <= STEPS; i++) {
    const t = i / STEPS
    const a = startAngle + delta * t
    arcPoints.push(new THREE.Vector3(
      nodePos.x + Math.cos(a) * ARC_RADIUS,
      elevation + 0.15,
      nodePos.y + Math.sin(a) * ARC_RADIUS,
    ))
  }

  const geom = new THREE.BufferGeometry().setFromPoints(arcPoints)
  const mat = new THREE.LineBasicMaterial({ color: 0x9966ff, transparent: true, opacity: 0.8 })
  return new THREE.Line(geom, mat)
}

/** 更新选中节点的夹角标注 */
function updateAngleAnnotations(): void {
  clearAngleAnnotations()

  const scene = sceneRef.value
  if (!scene) return

  // Only show angle annotations when a node with ≥2 segments is selected
  const selectedNodeIdIter = roadStore.selectedNodeIds.values().next()
  if (selectedNodeIdIter.done) return
  const nodeId = selectedNodeIdIter.value
  const node = roadStore.getNode(nodeId)
  if (!node || node.connectedSegmentIds.length < 2) return

  const annotation = calculateAngleAnnotation(node, roadStore.segments)
  if (annotation.pairs.length === 0) return

  const group = new THREE.Group()
  const E = node.elevation

  // Create a label sprite for each angle pair
  for (let i = 0; i < annotation.pairs.length; i++) {
    const pair = annotation.pairs[i]
    const seg1 = roadStore.getSegment(pair.fromSegmentId)
    const seg2 = roadStore.getSegment(pair.toSegmentId)
    if (!seg1 || !seg2) continue

    // Angle label sprite
    const sprite = createAngleSprite(`${pair.angleDeg.toFixed(1)}°`)

    // Position the sprite offset from the node, spread labels vertically
    const offsetY = 2.5 + i * 1.2
    sprite.position.set(node.position.x, E + offsetY, node.position.y)
    group.add(sprite)

    // Angle arc visualization
    const arc = createAngleArc(node.position, E, nodeId, seg1, seg2)
    if (arc) group.add(arc)
  }

  scene.add(group)
  angleAnnotationGroup = group
}

/** 清除夹角标注 */
function clearAngleAnnotations(): void {
  if (!angleAnnotationGroup) return
  const scene = sceneRef.value
  if (scene) scene.remove(angleAnnotationGroup)
  // Always dispose resources regardless of scene availability
  angleAnnotationGroup.traverse((child) => {
    if (child instanceof THREE.Line) {
      child.geometry.dispose()
      if (child.material instanceof THREE.Material) child.material.dispose()
    }
    if (child instanceof THREE.Sprite) {
      if (child.material instanceof THREE.SpriteMaterial && child.material.map) {
        child.material.map.dispose()
      }
      child.material.dispose()
    }
  })
  angleAnnotationGroup = null
}

// ============================================================
// MEASURE Tool (FR1.9 两点测距)
// ============================================================

function addMeasurementVisual(result: MeasurementResult): void {
  const scene = sceneRef.value
  if (!scene) return

  const group = new THREE.Group()
  const E1 = result.fromElevation
  const E2 = result.toElevation
  const p1 = result.fromPosition
  const p2 = result.toPosition

  // Dashed line between the two points
  const lineGeom = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(p1.x, E1 + 0.3, p1.y),
    new THREE.Vector3(p2.x, E2 + 0.3, p2.y),
  ])
  const lineMat = new THREE.LineDashedMaterial({
    color: 0x00ffcc,
    dashSize: 0.8,
    gapSize: 0.4,
    transparent: true,
    opacity: 0.9,
  })
  const line = new THREE.Line(lineGeom, lineMat)
  line.computeLineDistances()
  group.add(line)

  // Distance label sprite at midpoint
  const mx = (p1.x + p2.x) / 2
  const mz = (p1.y + p2.y) / 2
  const mE = (E1 + E2) / 2 + 0.3
  const elevDiff = E2 - E1
  const horizDist = Math.sqrt((p2.x - p1.x) ** 2 + (p2.y - p1.y) ** 2)
  const slopePct = horizDist > 0.01 ? Math.abs(elevDiff / horizDist * 100) : 0
  const label = createMeasurementSprite(`${result.distance.toFixed(1)}m | ${slopePct.toFixed(1)}%`)
  label.position.set(mx, mE + 1.0, mz)
  group.add(label)

  // Small spheres at endpoints
  const dotGeo = new THREE.SphereGeometry(0.25, 8, 8)
  const dotMat = new THREE.MeshBasicMaterial({ color: 0x00ffcc })
  const dot1 = new THREE.Mesh(dotGeo, dotMat)
  dot1.position.set(p1.x, E1 + 0.3, p1.y)
  group.add(dot1)
  const dot2 = new THREE.Mesh(dotGeo, dotMat.clone())
  dot2.position.set(p2.x, E2 + 0.3, p2.y)
  group.add(dot2)

  scene.add(group)
  measurementMeshes.push(group)
}

function removeMeasurementVisual(result: MeasurementResult): void {
  // Remove the last measurement visual that matches (FIFO)
  const scene = sceneRef.value
  const idx = measurementMeshes.length - 1
  if (idx < 0) return
  const group = measurementMeshes[idx]
  if (scene) scene.remove(group)
  group.traverse((child) => {
    if (child instanceof THREE.Mesh || child instanceof THREE.Line) {
      child.geometry.dispose()
      if (child.material instanceof THREE.Material) child.material.dispose()
    }
    if (child instanceof THREE.Sprite) {
      if (child.material instanceof THREE.SpriteMaterial && child.material.map) {
        child.material.map.dispose()
      }
      child.material.dispose()
    }
  })
  measurementMeshes.splice(idx, 1)
}

function clearMeasureState(): void {
  measureStartNodeId.value = null
  measureStartPos.value = null
  measureStartElev.value = 0
}

function clearAllMeasurements(): void {
  const scene = sceneRef.value
  for (const group of measurementMeshes) {
    if (scene) scene.remove(group)
    group.traverse((child) => {
      if (child instanceof THREE.Mesh || child instanceof THREE.Line) {
        child.geometry.dispose()
        if (child.material instanceof THREE.Material) child.material.dispose()
      }
      if (child instanceof THREE.Sprite) {
        if (child.material instanceof THREE.SpriteMaterial && child.material.map) {
          child.material.map.dispose()
        }
        child.material.dispose()
      }
    })
  }
  measurementMeshes.length = 0
  clearMeasureState()
}

async function handleMeasure(event: MouseEvent, sessionId: HistorySessionId): Promise<void> {
  const picked = pickSceneObject(event)
  if (!picked?.nodeId) {
    // Clicked empty space — treat as world point if no start set
    if (!measureStartNodeId.value) return
    // Use snapped world position as endpoint
    const world = screenToWorld(event)
    if (!world) return
    const endPos = world
    const startNode = measureStartNodeId.value ? roadStore.getNode(measureStartNodeId.value) : null
    const E1 = startNode?.elevation ?? measureStartElev.value
    const dx = endPos.x - (measureStartPos.value?.x ?? 0)
    const dy = endPos.y - (measureStartPos.value?.y ?? 0)
    const distance = Math.sqrt(dx * dx + dy * dy)
    const result: MeasurementResult = {
      fromNodeId: measureStartNodeId.value,
      toNodeId: null,
      fromPosition: measureStartPos.value ?? endPos,
      toPosition: endPos,
      distance,
      fromElevation: E1,
      toElevation: 0,
    }
    await executeHistoryCommand(
      new MeasurementCommand(result, addMeasurementVisual, removeMeasurementVisual),
      sessionId,
    )
    clearMeasureState()
    return
  }

  const nodeId = picked.nodeId
  const node = roadStore.getNode(nodeId)
  if (!node) return

  if (!measureStartNodeId.value) {
    // First click: set start point
    measureStartNodeId.value = nodeId
    measureStartPos.value = { x: node.position.x, y: node.position.y }
    measureStartElev.value = node.elevation
    editorStore.showNotification({ type: 'info', message: '已选起点节点，请点击终点' })
    return
  }

  // Second click: compute and display distance
  if (nodeId === measureStartNodeId.value) {
    editorStore.showNotification({ type: 'warning', message: '起点与终点相同，请选择不同节点' })
    return
  }

  const startNode = roadStore.getNode(measureStartNodeId.value)
  const sp = measureStartPos.value ?? node.position
  const E1 = startNode?.elevation ?? measureStartElev.value
  const E2 = node.elevation
  const dx = node.position.x - sp.x
  const dy = node.position.y - sp.y
  const horizDist = Math.sqrt(dx * dx + dy * dy)
  const dE = E2 - E1
  const distance = Math.sqrt(dx * dx + dy * dy + dE * dE)

  const result: MeasurementResult = {
    fromNodeId: measureStartNodeId.value,
    toNodeId: nodeId,
    fromPosition: sp,
    toPosition: { x: node.position.x, y: node.position.y },
    distance,
    fromElevation: E1,
    toElevation: E2,
  }

  await executeHistoryCommand(
    new MeasurementCommand(result, addMeasurementVisual, removeMeasurementVisual),
    sessionId,
  )
  clearMeasureState()
}

function drawPreviewRoad(
  start: Point2D,
  end: Point2D,
  profile: CrossSectionProfile,
  centerLine?: Point2D[],
  baseElevation = 0,
): void {
  const scene = sceneRef.value
  if (!scene) return
  clearPreview()

  // Use provided centerLine (curve) or fall back to straight [start, end]
  const pts = centerLine && centerLine.length >= 2 ? centerLine : [start, end]
  const length = approximateCurveLength(pts)
  if (length < 0.5) return

  const halfWidth = profile.totalWidth / 2
  const E = baseElevation + 0.15

  const group = new THREE.Group()

  // Semi-transparent road surface — red if slope exceeds limit
  const elevDiff = (roadStore.drawingContext.endElevation ?? 0) - (roadStore.drawingContext.startElevation ?? 0)
  const slopePct = length > 0.01 ? Math.abs(elevDiff / length * 100) : 0
  const elevationMode: ElevationMode = roadStore.drawingContext.currentElevationMode
  const slopeLimit = SLOPE_LIMITS[elevationMode]
  const slopeOverLimit = slopePct > slopeLimit
  const surfaceMat = slopeOverLimit ? previewSurfaceOverLimitMaterial : previewSurfaceMaterial

  // Build ribbon surface from centerLine
  const leftEdge = offsetCenterLineLocal(pts, halfWidth)
  const rightEdge = offsetCenterLineLocal(pts, -halfWidth)
  if (leftEdge.length === rightEdge.length && leftEdge.length >= 2) {
    const verts: number[] = []
    const norms: number[] = []
    const idx: number[] = []
    for (let i = 0; i < leftEdge.length; i++) {
      verts.push(leftEdge[i].x, E, leftEdge[i].y)
      norms.push(0, 1, 0)
      verts.push(rightEdge[i].x, E, rightEdge[i].y)
      norms.push(0, 1, 0)
    }
    for (let i = 0; i < leftEdge.length - 1; i++) {
      const a = i * 2, b = i * 2 + 1, c = (i + 1) * 2, d = (i + 1) * 2 + 1
      idx.push(a, b, c, c, b, d)
    }
    const surfGeom = new THREE.BufferGeometry()
    surfGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts), 3))
    surfGeom.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(norms), 3))
    surfGeom.setIndex(idx)
    group.add(new THREE.Mesh(surfGeom, surfaceMat))
  }

  // Lane divider lines (dashed white)
  const totalLaneW = profile.lanes.reduce((s, l) => s + l.width, 0)
  let lanePos = -totalLaneW / 2
  for (let i = 0; i < profile.lanes.length - 1; i++) {
    lanePos += profile.lanes[i].width
    const divPts = offsetCenterLineLocal(pts, lanePos)
    if (divPts.length >= 2) {
      const lg = new THREE.BufferGeometry().setFromPoints(
        divPts.map(p => new THREE.Vector3(p.x, E + 0.01, p.y))
      )
      const line = new THREE.Line(lg, previewLaneDividerMaterial)
      line.computeLineDistances()
      group.add(line)
    }
  }

  // Center line (yellow — solid if median, dashed otherwise)
  const clPoints = pts.map(p => new THREE.Vector3(p.x, E + 0.01, p.y))
  const clGeom = new THREE.BufferGeometry().setFromPoints(clPoints)
  if (profile.median && profile.median.width > 0) {
    group.add(new THREE.Line(clGeom, previewCenterLineMaterial))
  } else {
    const cl = new THREE.Line(clGeom, previewCenterLineDashedMaterial)
    cl.computeLineDistances()
    group.add(cl)
  }

  // Edge lines (road surface boundary)
  for (const edge of [leftEdge, rightEdge]) {
    if (edge.length >= 2) {
      const eg = new THREE.BufferGeometry().setFromPoints(
        edge.map(p => new THREE.Vector3(p.x, E + 0.01, p.y))
      )
      group.add(new THREE.Line(eg, previewEdgeMaterial))
    }
  }

  // Measurement label (length + slope + mode)
  const midIdx = Math.floor(pts.length / 2)
  const midPt = pts[midIdx]
  const dx = end.x - start.x
  const dy = end.y - start.y
  const baseLen = Math.hypot(dx, dy) || 1
  const perpX = -dy / baseLen
  const perpY = dx / baseLen
  const slopeStr = slopePct.toFixed(1)
  const modeLabel: Record<string, string> = { GROUND: '地面', BRIDGE: '高架', TUNNEL: '隧道', ANARCHY: '自由' }
  const slopeWarning = slopeOverLimit ? ' !坡度超限' : ''
  const label = createMeasurementSprite(`${length.toFixed(1)}m | ${slopeStr}% | ${modeLabel[elevationMode] ?? elevationMode}${slopeWarning}`)
  label.position.set(midPt.x + perpX * (halfWidth + 2), E + 0.8, midPt.y + perpY * (halfWidth + 2))
  group.add(label)

  scene.add(group)
  previewGroup = group
}

function offsetCenterLineLocal(centerLine: Point2D[], offset: number): Point2D[] {
  if (centerLine.length < 2) return centerLine.map(p => ({ ...p }))
  const result: Point2D[] = []
  for (let i = 0; i < centerLine.length; i++) {
    let nx: number, ny: number
    if (i === 0) {
      nx = centerLine[1].x - centerLine[0].x
      ny = centerLine[1].y - centerLine[0].y
    } else if (i === centerLine.length - 1) {
      nx = centerLine[i].x - centerLine[i - 1].x
      ny = centerLine[i].y - centerLine[i - 1].y
    } else {
      nx = centerLine[i + 1].x - centerLine[i - 1].x
      ny = centerLine[i + 1].y - centerLine[i - 1].y
    }
    const len = Math.sqrt(nx * nx + ny * ny)
    if (len < 1e-10) { result.push({ ...centerLine[i] }); continue }
    result.push({
      x: centerLine[i].x + (-ny / len) * offset,
      y: centerLine[i].y + (nx / len) * offset,
    })
  }
  return result
}

type NetworkSnapshot = Parameters<typeof roadStore.restoreNetwork>[0]

/**
 * 拓扑愈合失败后的整体回滚。
 * 愈合会先删除被交点打断的旧路段（级联删除车道/半边/孤立节点），
 * 中途失败必须恢复快照，否则旧路段被拆掉却没有替代路段，路网永久损坏。
 */
function rollbackTopologyHealing(
  snapshot: NetworkSnapshot,
  result: SplitResult,
  newSegment: RoadSegment,
): void {
  roadStore.restoreNetwork(snapshot)

  // 渲染层与恢复后的 store 对齐：只修复本次愈合涉及的对象
  const touchedSegmentIds = new Set([
    ...result.removedSegmentIds,
    ...result.newSegments.map((seg) => seg.id),
  ])
  for (const segId of touchedSegmentIds) {
    const seg = roadStore.segments.get(segId)
    if (seg) {
      roadRenderer.addSegment(seg)
    } else {
      roadRenderer.removeSegment(segId)
    }
  }

  const touchedNodeIds = new Set<string>([
    newSegment.startNodeId,
    newSegment.endNodeId,
    ...result.newNodes.map((node) => node.id),
  ])
  for (const segId of result.removedSegmentIds) {
    const seg = snapshot.segments.get(segId)
    if (!seg) continue
    touchedNodeIds.add(seg.startNodeId)
    touchedNodeIds.add(seg.endNodeId)
  }
  for (const nodeId of touchedNodeIds) {
    if (roadStore.nodes.has(nodeId)) {
      roadRenderer.addNode(roadStore.nodes.get(nodeId)!)
      recalculateBoundaryForNode(nodeId)
    } else {
      roadRenderer.removeNode(nodeId)
      roadRenderer.updateIntersectionPolygon(nodeId, [])
    }
  }
}

function applyTopologyHealing(newSegment: RoadSegment): void {
  // 拓扑愈合/交点边界计算属于增强效果：失败不能阻断画路主流程
  // 快照在首次变更前采集，失败时整体回滚（含渲染层），保证 store 与场景一致
  const snapshot: NetworkSnapshot = {
    nodes: new Map(roadStore.nodes),
    segments: new Map(roadStore.segments),
    lanes: new Map(roadStore.lanes),
    laneArrows: new Map(roadStore.laneArrows),
    halfEdges: new Map(roadStore.halfEdges),
  }
  let result: SplitResult | null = null
  try {
    const network = { nodes: roadStore.nodes, segments: roadStore.segments, lanes: roadStore.lanes, laneArrows: roadStore.laneArrows, halfEdges: roadStore.halfEdges }
    result = healOnSegmentAdd(newSegment, network, genId)
    // Remove old half-edges for replaced segments
    for (const heId of result.removedHalfEdgeIds) {
      roadStore.removeHalfEdge(heId)
    }
    // Remove replaced segments
    for (const segId of result.removedSegmentIds) {
      roadStore.removeSegment(segId)
      roadRenderer.removeSegment(segId)
    }
    // Add new nodes
    for (const node of result.newNodes) {
      roadStore.addNode(node)
      roadRenderer.addNode(node)
    }
    // Add new segments (addSegment auto-creates half-edges via ensureSegmentHalfEdges)
    for (const seg of result.newSegments) {
      roadStore.addSegment(seg)
      roadRenderer.addSegment(seg)
    }
    // Recalculate boundary polygons for affected nodes
    recalculateBoundaryForNode(newSegment.startNodeId)
    recalculateBoundaryForNode(newSegment.endNodeId)
    for (const node of result.newNodes) {
      recalculateBoundaryForNode(node.id)
    }
  } catch (err) {
    if (result) {
      rollbackTopologyHealing(snapshot, result, newSegment)
    }
    editorStore.showNotification({
      type: 'warning',
      message: '拓扑愈合失败，本次打断已回滚',
      durationMs: 3000,
    })
  }
}

/** 判断两个节点之间是否已存在路段（双向） */
function hasSegmentBetween(nodeAId: string, nodeBId: string): boolean {
  for (const seg of roadStore.segments.values()) {
    if (
      (seg.startNodeId === nodeAId && seg.endNodeId === nodeBId) ||
      (seg.startNodeId === nodeBId && seg.endNodeId === nodeAId)
    ) {
      return true
    }
  }
  return false
}

function recalculateBoundaryForNode(nodeId: string): void {
  const boundary = recalculateBoundary(nodeId, roadStore.nodes, roadStore.segments)
  roadStore.updateNode(nodeId, { polygonVertices: boundary })
  roadRenderer.updateIntersectionPolygon(nodeId, boundary)
}

// ============================================================
// Node Adjust (FR2.1) — polygon boundary vertex editing
// ============================================================

function updateNodeAdjustVisuals(): void {
  const scene = sceneRef.value
  if (!scene) return

  // Remove existing vertex markers and outlines
  for (const [, mesh] of nodeAdjustVertexMeshes) {
    scene.remove(mesh)
  }
  nodeAdjustVertexMeshes.clear()
  for (const [, line] of nodeAdjustOutlineMeshes) {
    scene.remove(line)
    line.geometry.dispose()
  }
  nodeAdjustOutlineMeshes.clear()

  if (editorStore.activeTool !== 'NODE_ADJUST') return

  // Show vertex markers and outlines for all nodes that have polygon vertices
  for (const node of roadStore.nodes.values()) {
    if (node.polygonVertices.length < 3) continue
    const isSelected = roadStore.selectedNodeIds.has(node.id)
    const elev = node.elevation + 0.05

    // Draw polygon outline
    const outlinePoints = node.polygonVertices.map(
      (v) => new THREE.Vector3(v.x, elev, v.y),
    )
    outlinePoints.push(outlinePoints[0].clone()) // close the loop
    const outlineGeo = new THREE.BufferGeometry().setFromPoints(outlinePoints)
    const outlineLine = new THREE.Line(outlineGeo, nodeAdjustOutlineMaterial)
    outlineLine.userData.nodeId = node.id
    scene.add(outlineLine)
    nodeAdjustOutlineMeshes.set(node.id, outlineLine)

    // Draw vertex markers (only for selected node to reduce clutter)
    if (isSelected) {
      for (let i = 0; i < node.polygonVertices.length; i++) {
        const v = node.polygonVertices[i]
        const mesh = new THREE.Mesh(nodeAdjustVertexGeometry, nodeAdjustVertexMaterial)
        mesh.position.set(v.x, elev, v.y)
        mesh.userData.nodeId = node.id
        mesh.userData.vertexIndex = i
        scene.add(mesh)
        nodeAdjustVertexMeshes.set(`${node.id}:${i}`, mesh)
      }
    }
  }

  // FR2.2: 更新切线手柄可视化
  updateTangentHandleVisuals()
}

function clearNodeAdjustState(): void {
  const scene = sceneRef.value
  if (scene) {
    for (const [, mesh] of nodeAdjustVertexMeshes) {
      scene.remove(mesh)
    }
    for (const [, line] of nodeAdjustOutlineMeshes) {
      scene.remove(line)
      line.geometry.dispose()
    }
    // FR2.2: tangent handles
    for (const [, mesh] of tangentHandleMeshes) {
      scene.remove(mesh)
    }
    for (const [, line] of tangentLineMeshes) {
      scene.remove(line)
      line.geometry.dispose()
    }
  }
  nodeAdjustVertexMeshes.clear()
  nodeAdjustOutlineMeshes.clear()
  tangentHandleMeshes.clear()
  tangentLineMeshes.clear()
  isDraggingVertex.value = false
  dragVertexNodeId.value = null
  dragVertexIndex.value = -1
  dragVertexStartPos.value = null
  isDraggingTangent.value = false
  dragTangentNodeId.value = null
  dragTangentIndex.value = -1
  dragTangentStartDir.value = null
  // Detach Gizmo
  gizmoControls.detach()
  nodeAdjustStore.deactivateNode()
  gizmoDragNodeId.value = null
  gizmoDragStartPos.value = null
}

// ============================================================
// FR2.2 切线手柄可视化与交互
// ============================================================

/** 更新切线手柄的 3D 可视化 */
function updateTangentHandleVisuals(): void {
  const scene = sceneRef.value
  if (!scene) return

  // 清除旧的手柄和连线
  for (const [, mesh] of tangentHandleMeshes) {
    scene.remove(mesh)
  }
  for (const [, line] of tangentLineMeshes) {
    scene.remove(line)
    line.geometry.dispose()
  }
  tangentHandleMeshes.clear()
  tangentLineMeshes.clear()

  // 只为选中节点显示切线手柄
  const selectedIds = roadStore.selectedNodeIds
  if (selectedIds.size === 0) return

  for (const nodeId of selectedIds) {
    const node = roadStore.getNode(nodeId)
    if (!node || node.polygonVertices.length < 3) continue

    const handles = nodeAdjustStore.getTangentHandles(nodeId)
    if (handles.length === 0) continue

    for (let i = 0; i < handles.length; i++) {
      const handle = handles[i]
      const vertex = node.polygonVertices[i]
      if (!vertex) continue

      // 手柄端点世界坐标
      const tipPos = getTangentHandleWorldPosition(node, i)

      // 创建手柄锥体
      const cone = new THREE.Mesh(tangentHandleGeometry, tangentHandleMaterial)
      cone.position.set(tipPos.x, tipPos.y, tipPos.z)
      // 让锥体指向切线方向
      const dir = new THREE.Vector3(handle.direction.x, handle.direction.y, handle.direction.z).normalize()
      if (dir.length() > 0.01) {
        cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir)
      }
      cone.userData = { nodeId, handleIndex: i, type: 'tangentHandle' }
      scene.add(cone)
      tangentHandleMeshes.set(`${nodeId}:${i}`, cone)

      // 创建连线（顶点 → 手柄端点）
      const lineGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(vertex.x, node.elevation, vertex.y),
        new THREE.Vector3(tipPos.x, tipPos.y, tipPos.z),
      ])
      const line = new THREE.Line(lineGeo, tangentLineMaterial)
      scene.add(line)
      tangentLineMeshes.set(`${nodeId}:${i}`, line)
    }
  }
}

/** 清除切线手柄视觉对象 */
function clearTangentHandleVisuals(): void {
  const scene = sceneRef.value
  if (scene) {
    for (const [, mesh] of tangentHandleMeshes) {
      scene.remove(mesh)
    }
    for (const [, line] of tangentLineMeshes) {
      scene.remove(line)
      line.geometry.dispose()
    }
  }
  tangentHandleMeshes.clear()
  tangentLineMeshes.clear()
}

/** 射线检测切线手柄 */
function pickTangentHandle(event: MouseEvent): { nodeId: string; handleIndex: number } | null {
  const camera = cameraRef.value
  if (!camera || !containerRef.value) return null
  const rect = containerRef.value.getBoundingClientRect()
  pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1
  pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1
  raycaster.setFromCamera(pointer, camera)
  const meshes = Array.from(tangentHandleMeshes.values())
  const intersects = raycaster.intersectObjects(meshes, false)
  if (intersects.length > 0) {
    const obj = intersects[0].object
    return {
      nodeId: obj.userData.nodeId as string,
      handleIndex: obj.userData.handleIndex as number,
    }
  }
  return null
}

/** 重建选中节点的 Coons Patch 曲面 */
async function rebuildIntersectionSurface(nodeId: string): Promise<void> {
  const node = roadStore.getNode(nodeId)
  if (!node || node.polygonVertices.length < 3) return

  const handles = nodeAdjustStore.getTangentHandles(nodeId)
  if (handles.length === 0) return

  // 构造子 Patch 边界曲线
  const subPatchCurves = buildSubPatchCurves(node)
  if (subPatchCurves.length === 0) return

  try {
    const worker = getGeometryWorker()
    const meshData = await worker.buildCoonsPatchMesh(subPatchCurves, 8, 8)

    // 更新路口曲面 mesh
    if (roadRenderer) {
      roadRenderer.updateIntersectionSurface(nodeId, meshData)
    }
  } catch (err) {
    console.error('[FR2.2] Coons Patch rebuild failed:', err)
    // Fallback: 使用原有 Delaunay 平面
    roadRenderer.updateIntersectionPolygon(nodeId, node.polygonVertices)
  }
}

function pickNodeAdjustVertex(event: MouseEvent): { nodeId: string; vertexIndex: number } | null {
  const camera = cameraRef.value
  if (!camera || !containerRef.value) return null
  const rect = containerRef.value.getBoundingClientRect()
  pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1
  pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1
  raycaster.setFromCamera(pointer, camera)
  const meshes = Array.from(nodeAdjustVertexMeshes.values())
  const intersects = raycaster.intersectObjects(meshes, false)
  if (intersects.length > 0) {
    const obj = intersects[0].object
    return {
      nodeId: obj.userData.nodeId as string,
      vertexIndex: obj.userData.vertexIndex as number,
    }
  }
  return null
}

function handleNodeAdjust(event: MouseEvent): void {
  // FR2.2: First try to pick a tangent handle (highest priority)
  const tangentPick = pickTangentHandle(event)
  if (tangentPick) {
    const node = roadStore.getNode(tangentPick.nodeId)
    if (!node) return
    const handles = nodeAdjustStore.getTangentHandles(tangentPick.nodeId)
    const handle = handles[tangentPick.handleIndex]
    if (!handle) return
    isDraggingTangent.value = true
    dragTangentNodeId.value = tangentPick.nodeId
    dragTangentIndex.value = tangentPick.handleIndex
    dragTangentStartDir.value = { ...handle.direction }
    dragTangentStartLen.value = handle.length
    // Highlight active handle
    const mesh = tangentHandleMeshes.get(`${tangentPick.nodeId}:${tangentPick.handleIndex}`)
    if (mesh) mesh.material = tangentHandleActiveMaterial
    cameraControls.state.isDragging = false
    cameraControls.state.isOrbiting = false
    return
  }

  // Then try to pick a vertex marker (for boundary dragging)
  const vertexPick = pickNodeAdjustVertex(event)
  if (vertexPick) {
    const node = roadStore.getNode(vertexPick.nodeId)
    if (!node) return
    isDraggingVertex.value = true
    dragVertexNodeId.value = vertexPick.nodeId
    dragVertexIndex.value = vertexPick.vertexIndex
    const v = node.polygonVertices[vertexPick.vertexIndex]
    dragVertexStartPos.value = { x: v.x, y: v.y }
    // Highlight selected vertex
    const mesh = nodeAdjustVertexMeshes.get(`${vertexPick.nodeId}:${vertexPick.vertexIndex}`)
    if (mesh) mesh.material = nodeAdjustSelectedVertexMaterial
    cameraControls.state.isDragging = false
    cameraControls.state.isOrbiting = false
    return
  }

  // Otherwise, try to pick a node (for selection + Gizmo attach)
  const picked = pickSceneObject(event)
  if (picked?.nodeId) {
    roadStore.selectNode(picked.nodeId)
    updateNodeAdjustVisuals()
    attachGizmoToNode(picked.nodeId)
    return
  }
  // Click on empty space — clear selection and detach Gizmo
  roadStore.clearSelection()
  gizmoControls.detach()
  nodeAdjustStore.deactivateNode()
  updateNodeAdjustVisuals()
}

/** Commit Gizmo drag — restore start pos then execute MoveNodeCommand */
function commitGizmoDrag(): void {
  const nodeId = gizmoDragNodeId.value
  const startPos = gizmoDragStartPos.value
  if (!nodeId || !startPos) return
  const node = roadStore.getNode(nodeId)
  if (!node) return
  const curPos = node.position
  if (curPos.x === startPos.x && curPos.y === startPos.y) return

  // Restore-then-execute pattern (same as MoveNodeCommand drag)
  const from3d = { x: startPos.x, y: startPos.y, z: node.elevation }
  const to3d = { x: curPos.x, y: curPos.y, z: node.elevation }
  roadStore.updateNode(nodeId, { position: startPos })
  const sessionId = editorStore.historySessionId
  if (sessionId !== null) {
    void historyStack.execute(new MoveNodeCommand(nodeId, from3d, to3d), sessionId).catch(() => {})
  }
  // Reset tracking state for next drag
  gizmoDragStartPos.value = { x: curPos.x, y: curPos.y }
}

/** Attach Gizmo to a node's marker mesh for 3D transform */
function attachGizmoToNode(nodeId: string): void {
  const node = roadStore.getNode(nodeId)
  if (!node) return
  const marker = roadRenderer.nodeMarkers.get(nodeId)
  if (!marker) return
  nodeAdjustStore.activateNode(nodeId)
  gizmoControls.init()
  // Track start position for command commit
  gizmoDragNodeId.value = nodeId
  gizmoDragStartPos.value = { x: node.position.x, y: node.position.y }
  gizmoControls.setOnTransform((objectId, newPosition) => {
    // Real-time update during Gizmo drag
    roadStore.updateNode(objectId, { position: { x: newPosition.x, y: newPosition.z } })
    rebuildSegmentsForNode(objectId)
  })
  gizmoControls.attach(marker)
}

function updateNodeAdjustOutline(nodeId: string, node: RoadNode): void {
  const scene = sceneRef.value
  if (!scene) return
  const existingLine = nodeAdjustOutlineMeshes.get(nodeId)
  if (existingLine) {
    scene.remove(existingLine)
    existingLine.geometry.dispose()
  }
  const elev = node.elevation + 0.05
  const outlinePoints = node.polygonVertices.map(
    (v) => new THREE.Vector3(v.x, elev, v.y),
  )
  outlinePoints.push(outlinePoints[0].clone())
  const outlineGeo = new THREE.BufferGeometry().setFromPoints(outlinePoints)
  const outlineLine = new THREE.Line(outlineGeo, nodeAdjustOutlineMaterial)
  outlineLine.userData.nodeId = nodeId
  scene.add(outlineLine)
  nodeAdjustOutlineMeshes.set(nodeId, outlineLine)
}

function clearPreview(): void {
  const scene = sceneRef.value
  if (previewGroup && scene) {
    scene.remove(previewGroup)
    previewGroup.traverse((child) => {
      if (child instanceof THREE.Mesh || child instanceof THREE.Line) {
        child.geometry.dispose()
      }
      if (child instanceof THREE.Sprite) {
        if (child.material instanceof THREE.SpriteMaterial && child.material.map) {
          child.material.map.dispose()
        }
        child.material.dispose()
      }
    })
    previewGroup = null
  }
}

/** 合成 SnapResult，复用既有吸附高亮/引导线绘制 */
function toSnapResult(target: DrawSnapTarget, guide: GuideLine | null): SnapResult {
  return {
    point: target.point,
    snappedToNode: target.kind === 'NODE' ? (target.nodeId ?? null) : null,
    snappedToRoad: target.kind === 'SEGMENT' ? (target.segmentId ?? null) : null,
    angleSnapped: guide !== null,
    originalAngle: 0,
    snappedAngle: 0,
    guideLine: guide,
  }
}

/** 悬停态：显示吸附标签与高亮，不生成任何几何 */
function updateHoverFeedback(target: DrawSnapTarget): void {
  drawHud.value = {
    snapLabel: `吸附：${SNAP_KIND_LABEL[target.kind]}`,
    metrics: '',
    reason: null,
    invalid: false,
  }
  drawCursor.value = target.kind === 'NODE' || target.kind === 'SEGMENT' ? 'copy' : 'crosshair'
  updateSnapVisuals(toSnapResult(target, null))
}

/** 绘制态：更新预览几何 + HUD + 光标 */
function updateDrawFeedback(target: DrawSnapTarget, guide: GuideLine | null, baseElevation: number): void {
  const ctx = roadStore.drawingContext
  const profile = getProfileById(editorStore.activeProfileId)
  if (!ctx.startPoint) return
  roadStore.updatePreview(target.point, null, ctx.endElevation)
  updateSnapVisuals(toSnapResult(target, guide))
  const hud = buildDrawHud(target, profile)
  drawHud.value = hud
  drawCursor.value = hud.invalid ? 'not-allowed' : 'crosshair'
  drawPreviewRoad(ctx.startPoint, target.point, profile, undefined, baseElevation)
}

/** 指针移动入口（ROAD_DRAW）：自由手绘采集 / 悬停 / 绘制预览 */
function updateDrawPreview(raw: Point2D): void {
  const ctx = roadStore.drawingContext
  if (freehandCapturing.value) {
    updateFreehandPreview(raw)
    return
  }
  const target = snapPointForDraw(raw)
  if (ctx.state === 'IDLE' || !ctx.startPoint) {
    updateHoverFeedback(target)
    clearPreview()
    return
  }
  const constrained = shiftHeld.value
    ? constrainByShift(target, ctx.startPoint, ctx.startNodeId)
    : null
  updateDrawFeedback(constrained?.target ?? target, constrained?.guide ?? null, ctx.startElevation)
}

/** 自由手绘：按下采集轨迹起点 */
function beginFreehandCapture(raw: Point2D): void {
  const ctx = roadStore.drawingContext
  if (ctx.state === 'IDLE' || !ctx.startPoint) beginDrawAt(snapPointForDraw(raw))
  freehandPoints.length = 0
  const startPoint = roadStore.drawingContext.startPoint
  if (startPoint) freehandPoints.push({ ...startPoint })
  freehandCapturing.value = true
  drawHud.value = { snapLabel: '自由手绘中…', metrics: '', reason: null, invalid: false }
}

/** 自由手绘：拖拽实时追加控制点（0.5m 内不重复采点） */
function updateFreehandPreview(raw: Point2D): void {
  const ctx = roadStore.drawingContext
  if (!ctx.startPoint) return
  const last = freehandPoints[freehandPoints.length - 1]
  if (last) {
    const dx = raw.x - last.x
    const dy = raw.y - last.y
    if (Math.hypot(dx, dy) < 0.5) return
  }
  freehandPoints.push({ ...raw })
  const profile = getProfileById(editorStore.activeProfileId)
  const hud = buildDrawHud({ kind: 'FREE', point: raw, distancePx: 0 }, profile)
  drawHud.value = hud
  drawCursor.value = hud.invalid ? 'not-allowed' : 'crosshair'
  roadStore.updatePreview(raw, null, ctx.endElevation)
  drawPreviewRoad(ctx.startPoint, raw, profile, [...freehandPoints], ctx.startElevation)
}

/** 自由手绘：松开确认（少于 2 点视为无效，保持悬停态） */
async function finishFreehandCapture(sessionId: HistorySessionId): Promise<void> {
  freehandCapturing.value = false
  const points = [...freehandPoints]
  freehandPoints.length = 0
  const ctx = roadStore.drawingContext
  if (!ctx.startPoint || points.length < 2) {
    cancelCurrentSegment()
    return
  }
  const target = snapPointForDraw(points[points.length - 1])
  await confirmDrawSegment(target, sessionId, points)
}

/** 起点点击：记录吸附目标，进入绘制态 */
async function handleDrawClick(raw: Point2D, sessionId: HistorySessionId): Promise<void> {
  const ctx = roadStore.drawingContext
  const target = snapPointForDraw(raw)
  if (ctx.state === 'IDLE' || !ctx.startPoint) {
    beginDrawAt(target)
    return
  }
  await confirmDrawSegment(target, sessionId)
}

/** 终点确认：校验 → 落地节点 → 建段入历史 → 连续绘制 */
async function confirmDrawSegment(
  target: DrawSnapTarget,
  sessionId: HistorySessionId,
  freehandLine?: Point2D[],
): Promise<void> {
  const ctx = roadStore.drawingContext
  const startPoint = ctx.startPoint
  if (!startPoint) return

  const constrained = shiftHeld.value ? constrainByShift(target, startPoint, ctx.startNodeId) : null
  const finalTarget = constrained?.target ?? target
  const profile = getProfileById(editorStore.activeProfileId)
  const hud = buildDrawHud(finalTarget, profile)
  drawHud.value = hud
  if (hud.invalid) {
    shakeDrawHud()
    return
  }

  const endResolved = materializeDrawNode(finalTarget)
  if (!endResolved) return
  const startResolved = pendingStart ? materializeDrawNode(pendingStart) : null
  if (!startResolved) {
    editorStore.showNotification({ type: 'warning', message: '起点已失效，请重新点击起点', durationMs: 2500 })
    cancelCurrentSegment()
    return
  }
  if (startResolved.node.id === endResolved.node.id) {
    drawHud.value = { snapLabel: hud.snapLabel, metrics: hud.metrics, reason: '起点与终点重合', invalid: true }
    shakeDrawHud()
    return
  }

  const centerLine: Point2D[] = freehandLine && freehandLine.length >= 2
    ? [...freehandLine.slice(0, -1), { ...finalTarget.point }]
    : [{ ...startResolved.node.position }, { ...finalTarget.point }]
  const elevation = { startZ: ctx.startElevation, endZ: ctx.endElevation, mode: ctx.currentElevationMode }
  const meshData = await buildRoadMesh(centerLine, profile, elevation.startZ)
  if (!isCurrentHistorySession(sessionId)) return

  const segment = createSegmentFromPoints({
    id: genId(),
    startNodeId: startResolved.node.id,
    endNodeId: endResolved.node.id,
    centerLine,
    profile,
    elevation,
    isCurved: centerLine.length > 2,
    meshData,
  })
  const cmd = new DrawRoadCommand(
    segment, startResolved.node, endResolved.node, startResolved.created, endResolved.created,
  )
  await executeHistoryCommand(cmd, sessionId)
  if (!isCurrentHistorySession(sessionId)) return

  if (startResolved.created) roadRenderer.addNode(startResolved.node)
  if (endResolved.created) roadRenderer.addNode(endResolved.node)
  roadRenderer.addSegment(segment)
  applyTopologyHealing(segment)
  clearPreview()
  clearDrawHud()
  playConfirmTone()
  flashNode(endResolved.node.id)
  if (editorStore.continuousDrawing) {
    continueFromNode(endResolved.node.id)
  } else {
    pendingStart = null
    roadStore.cancelDrawing()
  }
}

/** 高程步进：夹紧后刷新预览与 HUD */
function applyElevationDelta(delta: number): void {
  const ctx = roadStore.drawingContext
  if (ctx.state === 'IDLE' || !ctx.startPoint) return
  const nextEnd = adjustElevation((ctx.endElevation ?? 0) + delta, ctx.currentElevationMode, delta)
  const endPoint = lastPreviewTarget?.point ?? ctx.previewEndPoint ?? ctx.startPoint
  roadStore.updatePreview(endPoint, null, nextEnd)
  const profile = getProfileById(editorStore.activeProfileId)
  const target = lastPreviewTarget ?? { kind: 'FREE' as const, point: endPoint, distancePx: 0 }
  drawHud.value = buildDrawHud(target, profile)
  drawPreviewRoad(ctx.startPoint, endPoint, profile, undefined, ctx.startElevation)
}

/** 自由手绘中退格删除最后一个临时控制点 */
function popFreehandPoint(): void {
  if (freehandPoints.length <= 1) return
  freehandPoints.pop()
  const ctx = roadStore.drawingContext
  if (!ctx.startPoint) return
  const last = freehandPoints[freehandPoints.length - 1]
  const profile = getProfileById(editorStore.activeProfileId)
  roadStore.updatePreview(last, null, ctx.endElevation)
  drawPreviewRoad(ctx.startPoint, last, profile, [...freehandPoints], ctx.startElevation)
}

/** 工具切换/失焦：丢弃未确认段，保留工具状态 */
function clearDrawInteraction(): void {
  if (roadStore.drawingContext.state !== 'IDLE' || freehandCapturing.value || pointerDownSample) {
    cancelCurrentSegment()
  }
  pointerDownSample = null
  freehandPoints.length = 0
}

/** 滚轮调整终点高程（捕获阶段拦截，避免触发相机缩放） */
function onWheel(event: WheelEvent): void {
  if (editorStore.activeTool !== 'ROAD_DRAW') return
  if (roadStore.drawingContext.state === 'IDLE') return
  event.preventDefault()
  event.stopPropagation()
  const step = event.shiftKey ? ELEVATION_WHEEL_FINE : ELEVATION_WHEEL_COARSE
  applyElevationDelta(event.deltaY > 0 ? -step : step)
}

/** 鼠标离开视口 / 窗口失焦：取消未确认段，不退出工具 */
function onPointerLeave(): void {
  if (editorStore.activeTool !== 'ROAD_DRAW') return
  if (roadStore.drawingContext.state === 'IDLE') {
    clearDrawHud()
    clearSnapVisuals()
    return
  }
  cancelCurrentSegment()
}

function onPointerMove(event: MouseEvent): void {
  const world = screenToWorld(event)
  if (!world) return
  // Box selection drag for BULLDOZER batch delete
  if (boxSelectActive.value && boxSelectStart.value) {
    boxSelectEnd.value = { x: event.clientX, y: event.clientY }
    // Compute which segments are inside the box
    const x1 = Math.min(boxSelectStart.value.x, boxSelectEnd.value.x)
    const y1 = Math.min(boxSelectStart.value.y, boxSelectEnd.value.y)
    const x2 = Math.max(boxSelectStart.value.x, boxSelectEnd.value.x)
    const y2 = Math.max(boxSelectStart.value.y, boxSelectEnd.value.y)
    const cam = cameraRef.value
    const canvas = renderer.state.value?.renderer?.domElement
    if (!cam || !canvas) return
    const w = canvas.clientWidth
    const h = canvas.clientHeight
    const selected = new Set<string>()
    for (const seg of roadStore.segments.values()) {
      const startNode = roadStore.getNode(seg.startNodeId)
      const endNode = roadStore.getNode(seg.endNodeId)
      if (!startNode || !endNode) continue
      // Project segment midpoint to screen
      const midX = (startNode.position.x + endNode.position.x) / 2
      const midY = (startNode.position.y + endNode.position.y) / 2
      const midZ = (startNode.elevation + endNode.elevation) / 2
      const v = new THREE.Vector3(midX, midZ, midY).project(cam)
      const sx = (v.x * 0.5 + 0.5) * w + canvas.getBoundingClientRect().left
      const sy = (-v.y * 0.5 + 0.5) * h + canvas.getBoundingClientRect().top
      if (sx >= x1 && sx <= x2 && sy >= y1 && sy <= y2) {
        selected.add(seg.id)
      }
    }
    boxSelectedSegmentIds.value = selected
    return
  }
  if (isDragging.value && dragNodeId.value) {
    roadStore.updateNode(dragNodeId.value, { position: { x: world.x, y: world.y } })
    rebuildSegmentsForNode(dragNodeId.value)
    return
  }
  // Node adjust vertex drag — update vertex position in real time
  if (isDraggingVertex.value && dragVertexNodeId.value && dragVertexIndex.value >= 0) {
    const node = roadStore.getNode(dragVertexNodeId.value)
    if (!node) return
    const updatedVertices = node.polygonVertices.map((v, i) =>
      i === dragVertexIndex.value ? { x: world.x, y: world.y } : v,
    )
    roadStore.updateNode(dragVertexNodeId.value, { polygonVertices: updatedVertices })
    // Update vertex marker position
    const mesh = nodeAdjustVertexMeshes.get(`${dragVertexNodeId.value}:${dragVertexIndex.value}`)
    if (mesh) mesh.position.set(world.x, node.elevation + 0.05, world.y)
    // Update outline
    const node2 = roadStore.getNode(dragVertexNodeId.value)
    if (node2) updateNodeAdjustOutline(dragVertexNodeId.value, node2)
    // Update intersection polygon mesh
    roadRenderer.updateIntersectionPolygon(dragVertexNodeId.value, updatedVertices)
    return
  }
  // FR2.2: Tangent handle drag — update handle position in real time (preview only, no Worker)
  if (isDraggingTangent.value && dragTangentNodeId.value && dragTangentIndex.value >= 0) {
    const node = roadStore.getNode(dragTangentNodeId.value)
    if (!node) return
    const vertex = node.polygonVertices[dragTangentIndex.value]
    if (!vertex) return

    // Calculate new direction from vertex to mouse world position
    const dx = world.x - vertex.x
    const dz = world.y - vertex.y
    const horizontalLen = Math.sqrt(dx * dx + dz * dz)
    if (horizontalLen < 0.01) return

    // Direction is normalized horizontal vector + vertical component
    const newDir = { x: dx / horizontalLen, y: 0, z: dz / horizontalLen }
    const newLen = Math.max(0.5, horizontalLen) // min length 0.5m

    // Update store (in-memory only, no Worker recalc during drag)
    nodeAdjustStore.setTangentDirection(dragTangentNodeId.value, dragTangentIndex.value, newDir, newLen)

    // Update handle mesh position
    const tipPos = getTangentHandleWorldPosition(node, dragTangentIndex.value)
    const handleMesh = tangentHandleMeshes.get(`${dragTangentNodeId.value}:${dragTangentIndex.value}`)
    if (handleMesh) {
      handleMesh.position.set(tipPos.x, tipPos.y, tipPos.z)
      const dir3 = new THREE.Vector3(newDir.x, newDir.y, newDir.z).normalize()
      if (dir3.length() > 0.01) {
        handleMesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir3)
      }
    }

    // Update line from vertex to handle
    const lineKey = `${dragTangentNodeId.value}:${dragTangentIndex.value}`
    const oldLine = tangentLineMeshes.get(lineKey)
    if (oldLine) {
      const scene = sceneRef.value
      if (scene) {
        scene.remove(oldLine)
        oldLine.geometry.dispose()
        const lineGeo = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(vertex.x, node.elevation, vertex.y),
          new THREE.Vector3(tipPos.x, tipPos.y, tipPos.z),
        ])
        const newLine = new THREE.Line(lineGeo, tangentLineMaterial)
        scene.add(newLine)
        tangentLineMeshes.set(lineKey, newLine)
      }
    }
    return
  }
  if (editorStore.activeTool === 'ROAD_DRAW' && roadStore.drawingContext.mode !== 'CURVE') {
    updateDrawPreview(world)
    return
  }
  const snapped = snapPoint(world)
  if (editorStore.activeTool === 'ROAD_DRAW' && (roadStore.drawingContext.state === 'DRAWING' || roadStore.drawingContext.state === 'PREVIEW')) {
    roadStore.updatePreview(snapped)
    updateSnapVisuals(lastSnapResult.value)
    if (roadStore.drawingContext.startPoint) {
      const profile = getProfileById(editorStore.activeProfileId)
      // In CURVE mode with endpoint set, mouse controls the Bezier handle
      if (roadStore.drawingContext.mode === 'CURVE' && curveEndPoint.value) {
        const curveCenterLine = buildQuadraticCenterLine(
          roadStore.drawingContext.startPoint,
          snapped,
          curveEndPoint.value,
          32,
        )
        drawPreviewRoad(roadStore.drawingContext.startPoint, curveEndPoint.value, profile, curveCenterLine)
      } else {
        drawPreviewRoad(roadStore.drawingContext.startPoint, snapped, profile)
      }
    }
  } else {
    clearSnapVisuals()
  }
}

function findOrCreateNode(point: Point2D): { id: string; created: boolean; node: RoadNode } {
  const SNAP_RADIUS = 2
  for (const node of roadStore.nodes.values()) {
    const dx = node.position.x - point.x
    const dy = node.position.y - point.y
    if (Math.sqrt(dx * dx + dy * dy) < SNAP_RADIUS) return { id: node.id, created: false, node }
  }
  const id = genId()
  return {
    id,
    created: true,
    node: {
      id,
      position: point,
      elevation: 0,
      controlMode: 'NONE',
      connectedSegmentIds: [],
      polygonVertices: [],
    },
  }
}

/** 拒绝重复路段：同一对节点之间已存在路段时提示并跳过，避免状态机卡在 PREVIEW */
function rejectDuplicateSegment(startNodeId: string, endNodeId: string): boolean {
  if (startNodeId === endNodeId) return true
  if (!hasSegmentBetween(startNodeId, endNodeId)) return false
  editorStore.showNotification({
    type: 'warning',
    message: '这两个节点之间已存在路段',
    durationMs: 2500,
  })
  return true
}

async function handleRoadDraw(point: Point2D, sessionId: HistorySessionId): Promise<void> {
  const ctx = roadStore.drawingContext

  if (ctx.state === 'IDLE') {
    const found = findOrCreateNode(point)
    if (found.created) {
      roadStore.addNode(found.node)
      roadRenderer.addNode(found.node)
    }
    roadStore.startDrawing(ctx.mode, point, found.id)

  } else if ((ctx.state === 'DRAWING' || ctx.state === 'PREVIEW') && ctx.startNodeId) {
    if (ctx.mode === 'CURVE' && !curveEndPoint.value) {
      // CURVE step 2: set endpoint, then mouse controls the Bezier handle
      const found = findOrCreateNode(point)
      if (found.id === ctx.startNodeId) return
      if (found.created) {
        roadStore.addNode(found.node)
        roadRenderer.addNode(found.node)
      }
      curveEndPoint.value = point
      curveEndNodeId.value = found.id
      curveEndNodeCreated.value = found.created
      curveEndNode.value = found.node
    } else if (ctx.mode === 'CURVE' && curveEndPoint.value) {
      // CURVE step 3: set control point and create the curved segment
      const startNode = roadStore.getNode(ctx.startNodeId)
      if (!startNode) return
      if (rejectDuplicateSegment(ctx.startNodeId, curveEndNodeId.value!)) {
        clearPreview()
        resetCurveState()
        return
      }
      const profile = getProfileById(editorStore.activeProfileId)
      const curveCenterLine = buildQuadraticCenterLine(
        ctx.startPoint!,
        point,
        curveEndPoint.value,
        32,
      )
      const elevation = {
        startZ: ctx.startElevation,
        endZ: ctx.endElevation,
        mode: ctx.currentElevationMode,
      }
      const segment: RoadSegment = createSegmentFromPoints({
        id: genId(),
        startNodeId: ctx.startNodeId,
        endNodeId: curveEndNodeId.value!,
        centerLine: curveCenterLine,
        profile,
        elevation,
        isCurved: true,
        controlPoint: point,
        meshData: await buildRoadMesh(curveCenterLine, profile, elevation.startZ),
      })
      if (!isCurrentHistorySession(sessionId)) return
      const cmd = new DrawRoadCommand(segment, startNode, curveEndNode.value!, true, curveEndNodeCreated.value)
      await executeHistoryCommand(cmd, sessionId)
      if (!isCurrentHistorySession(sessionId)) return
      roadRenderer.addSegment(segment)
      applyTopologyHealing(segment)
      clearPreview()
      resetCurveState()
      if (editorStore.continuousDrawing) {
        roadStore.startDrawing(ctx.mode, curveEndPoint.value, curveEndNodeId.value)
      } else {
        roadStore.cancelDrawing()
      }
    } else {
      // STRAIGHT mode: two-click create segment
      const found = findOrCreateNode(point)
      if (found.id === ctx.startNodeId) return
      if (!found.created && rejectDuplicateSegment(ctx.startNodeId, found.id)) {
        clearPreview()
        return
      }
      const startNode = roadStore.getNode(ctx.startNodeId)
      if (!startNode) return
      if (found.created) {
        roadStore.addNode(found.node)
        roadRenderer.addNode(found.node)
      }
      const profile = getProfileById(editorStore.activeProfileId)
      const centerLine = [startNode.position, point]
      const elevation = {
        startZ: roadStore.drawingContext.startElevation,
        endZ: roadStore.drawingContext.endElevation,
        mode: roadStore.drawingContext.currentElevationMode,
      }
      const segment: RoadSegment = createSegmentFromPoints({
        id: genId(),
        startNodeId: ctx.startNodeId,
        endNodeId: found.id,
        centerLine,
        profile,
        elevation,
        isCurved: false,
        meshData: await buildRoadMesh(centerLine, profile, elevation.startZ),
      })
      if (!isCurrentHistorySession(sessionId)) return
      const cmd = new DrawRoadCommand(segment, startNode, found.node, false, found.created)
      await executeHistoryCommand(cmd, sessionId)
      if (!isCurrentHistorySession(sessionId)) return
      roadRenderer.addSegment(segment)
      applyTopologyHealing(segment)
      clearPreview()
      if (editorStore.continuousDrawing) {
        roadStore.startDrawing(ctx.mode, point, found.id)
      } else {
        roadStore.cancelDrawing()
      }
    }
  }
}

function resetCurveState(): void {
  curveEndPoint.value = null
  curveEndNodeId.value = null
  curveEndNodeCreated.value = false
  curveEndNode.value = null
}

function pickSceneObject(event: MouseEvent): { segmentId?: string; nodeId?: string } | null {
  const camera = cameraRef.value
  if (!camera || !containerRef.value) return null
  const rect = containerRef.value.getBoundingClientRect()
  pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1
  pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1
  raycaster.setFromCamera(pointer, camera)
  const meshes = [
    ...Array.from(roadRenderer.segmentMeshes.values()),
    ...Array.from(roadRenderer.nodeMarkers.values()),
  ]
  const intersects = raycaster.intersectObjects(meshes, false)
  if (intersects.length > 0) {
    const object = intersects[0].object
    return {
      segmentId: object.userData.segmentId as string | undefined,
      nodeId: object.userData.nodeId as string | undefined,
    }
  }
  return null
}

function handleSelect(event: MouseEvent): void {
  const picked = pickSceneObject(event)
  if (picked?.segmentId) roadStore.selectSegment(picked.segmentId)
  else if (picked?.nodeId) roadStore.selectNode(picked.nodeId)
  else roadStore.clearSelection()
}

function handleRoadEdit(event: MouseEvent): void {
  const picked = pickSceneObject(event)
  if (!picked?.nodeId) {
    roadStore.clearSelection()
    return
  }
  roadStore.selectNode(picked.nodeId)
  const node = roadStore.getNode(picked.nodeId)
  if (!node) return
  isDragging.value = true
  dragNodeId.value = picked.nodeId
  dragStartNodePos.value = { x: node.position.x, y: node.position.y }
  cameraControls.state.isDragging = false
  cameraControls.state.isOrbiting = false
}

function rebuildSegmentsForNode(nodeId: string): void {
  const node = roadStore.getNode(nodeId)
  if (!node) return
  const scene = sceneRef.value
  if (!scene) return
  const marker = roadRenderer.nodeMarkers.get(nodeId)
  if (marker) {
    marker.position.set(node.position.x, node.elevation + 0.1, node.position.y)
  }
  for (const segId of node.connectedSegmentIds) {
    const seg = roadStore.getSegment(segId)
    if (!seg) continue
    if (seg.isCurved && seg.controlPoint) {
      const startNode = roadStore.getNode(seg.startNodeId)
      const endNode = roadStore.getNode(seg.endNodeId)
      if (startNode && endNode) {
        const newCenterLine = rebuildCurvedCenterLine(seg, startNode.position, endNode.position)
        roadStore.updateSegment(segId, { centerLine: newCenterLine, length: approximateCurveLength(newCenterLine) })
        const updated = roadStore.getSegment(segId)
        if (updated) {
          roadRenderer.removeSegment(segId)
          roadRenderer.addSegment(updated)
        }
        continue
      }
    }
    roadRenderer.removeSegment(segId)
    roadRenderer.addSegment(seg)
  }
  // Recalculate intersection boundary after segments changed
  recalculateBoundaryForNode(nodeId)
  // Update angle annotations for this node (e.g. during drag)
  updateAngleAnnotations()
}

function onPointerUp(event: MouseEvent): void {
  // 画路：自由手绘松开确认 / 主模式点击与拖拽判定
  if (editorStore.activeTool === 'ROAD_DRAW') {
    const mode = roadStore.drawingContext.mode
    if (mode === 'FREE' && freehandCapturing.value) {
      const sessionId = editorStore.historySessionId
      if (sessionId !== null) void finishFreehandCapture(sessionId)
      return
    }
    if (mode === 'STRAIGHT' && pointerDownSample) {
      const down = pointerDownSample
      pointerDownSample = null
      const sessionId = editorStore.historySessionId
      if (sessionId === null) return
      const up = { x: event.clientX, y: event.clientY, time: performance.now() }
      // 主模式拖拽不生成道路，仅点击确认
      if (classifyPointerGesture(down, up) === 'CLICK') {
        const world = screenToWorld(event)
        if (world) void handleDrawClick(world, sessionId)
      }
      return
    }
  }
  // Box selection for BULLDOZER batch delete
  if (boxSelectActive.value && boxSelectStart.value && boxSelectEnd.value) {
    const dx = Math.abs(boxSelectEnd.value.x - boxSelectStart.value.x)
    const dy = Math.abs(boxSelectEnd.value.y - boxSelectStart.value.y)
    const sessionId = editorStore.historySessionId

    if (dx < 5 && dy < 5) {
      // Click (not drag) — single delete via pickSceneObject
      if (sessionId !== null) {
        const fakeEvent = { clientX: boxSelectStart.value.x, clientY: boxSelectStart.value.y } as MouseEvent
        void handleBulldozer(fakeEvent, sessionId)
      }
    } else if (boxSelectedSegmentIds.value.size > 0 && sessionId !== null) {
      // Drag — batch delete
      const ids = Array.from(boxSelectedSegmentIds.value)
      void executeHistoryCommand(new BatchDeleteCommand(ids), sessionId)
        .then(() => {
          editorStore.showNotification({
            type: 'info',
            message: `已批量删除 ${ids.length} 条路段`,
            durationMs: 3000,
          })
          syncRendererWithStore()
        })
    }
    boxSelectActive.value = false
    boxSelectStart.value = null
    boxSelectEnd.value = null
    boxSelectedSegmentIds.value = new Set()
    return
  }
  // Node adjust vertex drag commit
  if (isDraggingVertex.value) {
    const nodeId = dragVertexNodeId.value
    const vertexIdx = dragVertexIndex.value
    const fromPos = dragVertexStartPos.value
    if (nodeId && vertexIdx >= 0 && fromPos) {
      const node = roadStore.getNode(nodeId)
      if (node) {
        const curVertex = node.polygonVertices[vertexIdx]
        if (curVertex && (curVertex.x !== fromPos.x || curVertex.y !== fromPos.y)) {
          // Restore original position, then execute command (same pattern as MoveNodeCommand)
          const oldVertices = node.polygonVertices.map((v, i) =>
            i === vertexIdx ? { x: fromPos.x, y: fromPos.y } : { ...v },
          )
          roadStore.updateNode(nodeId, { polygonVertices: oldVertices })
          const sessionId = editorStore.historySessionId
          if (sessionId !== null) {
            void historyStack.execute(
              new MoveVertexCommand(nodeId, vertexIdx, fromPos, { x: curVertex.x, y: curVertex.y }),
              sessionId,
            ).catch(() => {})
          }
        }
      }
    }
    // Reset vertex material
    if (nodeId && vertexIdx >= 0) {
      const mesh = nodeAdjustVertexMeshes.get(`${nodeId}:${vertexIdx}`)
      if (mesh) mesh.material = nodeAdjustVertexMaterial
    }
    isDraggingVertex.value = false
    dragVertexNodeId.value = null
    dragVertexIndex.value = -1
    dragVertexStartPos.value = null
    // Refresh visuals to reflect final state
    updateNodeAdjustVisuals()
    return
  }
  // FR2.2: Tangent handle drag commit (pointerup → Lazy Evaluation)
  if (isDraggingTangent.value) {
    const nodeId = dragTangentNodeId.value
    const handleIdx = dragTangentIndex.value
    const startDir = dragTangentStartDir.value
    const startLen = dragTangentStartLen.value
    if (nodeId && handleIdx >= 0 && startDir) {
      const handles = nodeAdjustStore.getTangentHandles(nodeId)
      const curHandle = handles[handleIdx]
      if (curHandle) {
        // Check if direction actually changed
        const dirChanged =
          curHandle.direction.x !== startDir.x ||
          curHandle.direction.y !== startDir.y ||
          curHandle.direction.z !== startDir.z ||
          curHandle.length !== startLen
        if (dirChanged) {
          // Execute command (will commit to RoadNode + trigger Worker rebuild)
          const sessionId = editorStore.historySessionId
          if (sessionId !== null) {
            void historyStack.execute(
              new SetTangentDirectionCommand(
                nodeId,
                handleIdx,
                { ...curHandle.direction },
                curHandle.length,
              ),
              sessionId,
            ).then(() => {
              // Worker rebuild Coons Patch surface
              void rebuildIntersectionSurface(nodeId)
            }).catch(() => {})
          }
        }
      }
    }
    // Reset handle material
    if (nodeId && handleIdx >= 0) {
      const mesh = tangentHandleMeshes.get(`${nodeId}:${handleIdx}`)
      if (mesh) mesh.material = tangentHandleMaterial
    }
    isDraggingTangent.value = false
    dragTangentNodeId.value = null
    dragTangentIndex.value = -1
    dragTangentStartDir.value = null
    updateTangentHandleVisuals()
    return
  }
  if (!isDragging.value) return
  const nodeId = dragNodeId.value
  const fromPos = dragStartNodePos.value
  if (nodeId && fromPos) {
    const node = roadStore.getNode(nodeId)
    if (node && (node.position.x !== fromPos.x || node.position.y !== fromPos.y)) {
      const from3d = { x: fromPos.x, y: fromPos.y, z: node.elevation }
      const to3d = { x: node.position.x, y: node.position.y, z: node.elevation }
      roadStore.updateNode(nodeId, { position: fromPos })
      const sessionId = editorStore.historySessionId
      if (sessionId !== null) {
        void historyStack.execute(new MoveNodeCommand(nodeId, from3d, to3d), sessionId).catch(() => {})
      }
    }
  }
  isDragging.value = false
  dragNodeId.value = null
  dragStartNodePos.value = null
}

async function handleBulldozer(event: MouseEvent, sessionId: HistorySessionId): Promise<void> {
  const picked = pickSceneObject(event)
  if (!picked?.segmentId) return
  await executeHistoryCommand(new DeleteSegmentCommand(picked.segmentId), sessionId)
  syncRendererWithStore()
}

async function handleRoadUpgrade(event: MouseEvent, sessionId: HistorySessionId): Promise<void> {
  const picked = pickSceneObject(event)
  if (!picked?.segmentId) return
  const segment = roadStore.getSegment(picked.segmentId)
  if (!segment) return
  const profile = getProfileById(editorStore.activeProfileId)
  let command: UpgradeSegmentCommand | null = null

  try {
    const meshData = await buildRoadMesh(segment.centerLine, profile, segment.elevation.startZ)
    if (!isCurrentHistorySession(sessionId)) return
    command = new UpgradeSegmentCommand(segment.id, profile, meshData)
    await executeHistoryCommand(command, sessionId)
    if (!isCurrentHistorySession(sessionId)) return
  } catch {
    editorStore.showNotification({
      type: command?.conflictMessage ? 'warning' : 'error',
      message: command?.conflictMessage ?? '断面升级失败，请检查当前路段与规则配置',
    })
    return
  }

  roadStore.selectSegment(segment.id)
  syncRendererWithStore()
  editorStore.clearError()
}

async function handleParallelRoad(event: MouseEvent, sessionId: HistorySessionId): Promise<void> {
  const picked = pickSceneObject(event)
  if (!picked?.segmentId) return
  const profile = getProfileById(editorStore.activeProfileId)
  const draft = roadStore.createParallelSegmentDraft({
    sourceSegmentId: picked.segmentId,
    profile,
    offsetDistance: profile.totalWidth + 2,
    segmentId: genId(),
    startNodeId: genId(),
    endNodeId: genId(),
  })
  if (!draft) return
  draft.segment.meshData = await buildRoadMesh(draft.segment.centerLine, profile, draft.segment.elevation.startZ)
  if (!isCurrentHistorySession(sessionId)) return
  await executeHistoryCommand(new CreateParallelSegmentCommand(
    draft.segment,
    draft.startNode,
    draft.endNode,
    true,
    true,
  ), sessionId)
  if (!isCurrentHistorySession(sessionId)) return
  roadStore.selectSegment(draft.segment.id)
  syncRendererWithStore()
}

function getLaneAnchorPositions(segmentId: string): LaneAnchor[] {
  const segment = roadStore.getSegment(segmentId)
  if (!segment) return []
  const lanes = roadStore.getLanesBySegment(segmentId)
  if (lanes.length === 0) return []
  const centerLine = segment.centerLine
  const start = centerLine[0]
  const end = centerLine[centerLine.length - 1]
  const dx = end.x - start.x
  const dy = end.y - start.y
  const len = Math.hypot(dx, dy) || 1
  const nx = -dy / len
  const ny = dx / len
  const midX = (start.x + end.x) / 2
  const midY = (start.y + end.y) / 2
  const elevation = segment.elevation.startZ
  const anchors: LaneAnchor[] = []
  let offset = -segment.profile.totalWidth / 2
  for (const lane of lanes) {
    offset += lane.width / 2
    anchors.push({
      segmentId,
      laneId: lane.id,
      laneIndex: lane.index,
      point: { x: midX + nx * offset, y: midY + ny * offset },
      elevation,
    })
    offset += lane.width / 2
  }
  return anchors
}

function updateLaneAnchorMeshes(): void {
  const scene = sceneRef.value
  if (!scene) return
  const isConnectorTool = editorStore.activeTool === 'LANE_CONNECTOR' || editorStore.activeTool === 'LANE_ARROW'
  const activeSegmentId = roadStore.selectedSegmentIds.values().next().value as string | undefined
  for (const [key, mesh] of laneAnchorMeshes) {
    scene.remove(mesh)
    laneAnchorMeshes.delete(key)
  }
  if (!isConnectorTool || !activeSegmentId) return
  const anchors = getLaneAnchorPositions(activeSegmentId)
  for (const anchor of anchors) {
    const isSelected = selectedLaneAnchor.value?.laneId === anchor.laneId
    const mat = isSelected ? selectedLaneAnchorMaterial : laneAnchorMaterial
    const mesh = new THREE.Mesh(laneAnchorGeometry, mat)
    mesh.position.set(anchor.point.x, anchor.elevation + 0.5, anchor.point.y)
    mesh.userData.laneAnchor = anchor
    scene.add(mesh)
    laneAnchorMeshes.set(anchor.laneId, mesh)
  }
}

function updateLaneConnectorMeshes(): void {
  const scene = sceneRef.value
  if (!scene) return
  for (const [id, line] of laneConnectorMeshes) {
    scene.remove(line)
    line.geometry.dispose()
    laneConnectorMeshes.delete(id)
  }
  for (const connector of trafficRuleStore.laneConnectors.values()) {
    const fromLane = roadStore.lanes.get(connector.fromLaneId)
    if (!fromLane) continue
    const geom = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(connector.fromAnchor.x, 0.15, connector.fromAnchor.y),
      new THREE.Vector3(connector.toAnchor.x, 0.15, connector.toAnchor.y),
    ])
    const line = new THREE.Line(geom, laneConnectorMaterial)
    line.userData.connectorId = connector.id
    scene.add(line)
    laneConnectorMeshes.set(connector.id, line)
  }
}

function clearLaneConnectorState(): void {
  selectedLaneAnchor.value = null
  const scene = sceneRef.value
  if (scene) {
    for (const [, mesh] of laneAnchorMeshes) {
      scene.remove(mesh)
    }
  }
  laneAnchorMeshes.clear()
}

function pickLaneAnchor(event: MouseEvent): LaneAnchor | null {
  const camera = cameraRef.value
  if (!camera || !containerRef.value) return null
  const rect = containerRef.value.getBoundingClientRect()
  pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1
  pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1
  raycaster.setFromCamera(pointer, camera)
  const anchors = Array.from(laneAnchorMeshes.values())
  if (anchors.length === 0) return null
  const intersects = raycaster.intersectObjects(anchors, false)
  if (intersects.length > 0) {
    return intersects[0].object.userData.laneAnchor as LaneAnchor
  }
  return null
}

async function handleLaneConnector(event: MouseEvent, sessionId: HistorySessionId): Promise<void> {
  const anchor = pickLaneAnchor(event)
  if (!anchor) {
    const picked = pickSceneObject(event)
    if (picked?.segmentId) {
      roadStore.selectSegment(picked.segmentId)
      updateLaneAnchorMeshes()
    }
    return
  }
  if (!selectedLaneAnchor.value) {
    selectedLaneAnchor.value = anchor
    updateLaneAnchorMeshes()
    return
  }
  if (selectedLaneAnchor.value.laneId === anchor.laneId) return
  const from = selectedLaneAnchor.value
  const isDuplicate = Array.from(trafficRuleStore.laneConnectors.values()).some(
    (c) => c.fromLaneId === from.laneId && c.toLaneId === anchor.laneId,
  )
  if (isDuplicate) {
    editorStore.showNotification({ type: 'warning', message: '该车道连接已存在' })
    selectedLaneAnchor.value = null
    updateLaneAnchorMeshes()
    return
  }
  const connector: LaneConnector = {
    id: `lc_${from.laneId}_${anchor.laneId}`,
    fromLaneId: from.laneId,
    toLaneId: anchor.laneId,
    fromAnchor: { x: from.point.x, y: from.point.y },
    toAnchor: { x: anchor.point.x, y: anchor.point.y },
  }
  await executeHistoryCommand(new SetLaneConnectorCommand(connector), sessionId)
  selectedLaneAnchor.value = null
  updateLaneAnchorMeshes()
  updateLaneConnectorMeshes()
}

// ARROW_ICONS & makeArrowCanvas & updateLaneArrowMeshes removed — replaced by decalRenderer

function handleLaneArrow(event: MouseEvent, _sessionId: HistorySessionId): void {
  const anchor = pickLaneAnchor(event)
  if (!anchor) {
    const picked = pickSceneObject(event)
    if (picked?.segmentId) {
      roadStore.selectSegment(picked.segmentId)
      updateLaneAnchorMeshes()
      decalRenderer.syncAllDecals()
    }
    return
  }
  // Find the node at the clicked end of the segment
  const segment = roadStore.getSegment(anchor.segmentId)
  if (!segment) return
  const startNode = roadStore.getNode(segment.startNodeId)
  const endNode = roadStore.getNode(segment.endNodeId)
  if (!startNode || !endNode) return
  // Determine which node is closer to the anchor
  const distToStart = Math.hypot(anchor.point.x - startNode.position.x, anchor.point.y - startNode.position.y)
  const distToEnd = Math.hypot(anchor.point.x - endNode.position.x, anchor.point.y - endNode.position.y)
  const nodeId = distToStart < distToEnd ? startNode.id : endNode.id
  const key = `${nodeId}:${anchor.laneId}`
  const existing = roadStore.laneArrows.get(key)
  arrowPickerLaneId.value = anchor.laneId
  arrowPickerNodeId.value = nodeId
  arrowPickerDirections.value = existing ? [...existing.allowedDirections] : []
  arrowPickerPosition.value = { x: event.clientX + 12, y: event.clientY - 20 }
  arrowPickerVisible.value = true
}

async function onArrowPickerApply(data: {
  laneId: string
  nodeId: string
  allowedDirections: TurnDirection[]
}): Promise<void> {
  arrowPickerVisible.value = false
  const sessionId = editorStore.historySessionId
  if (sessionId === null) return
  await executeHistoryCommand(
    new SetLaneArrowCommand({
      laneId: data.laneId,
      nodeId: data.nodeId,
      allowedDirections: data.allowedDirections,
      isManualOverride: true,
    }),
    sessionId,
  )
  decalRenderer.syncAllDecals()
}

function onArrowPickerCancel(): void {
  arrowPickerVisible.value = false
}

function handleTurnRestriction(event: MouseEvent, _sessionId: HistorySessionId): void {
  const picked = pickSceneObject(event)
  if (!picked?.nodeId) return
  const node = roadStore.getNode(picked.nodeId)
  if (!node || node.connectedSegmentIds.length < 2) {
    editorStore.showNotification({ type: 'warning', message: '请选择至少连接两条路段的交叉口节点' })
    return
  }
  const segs = node.connectedSegmentIds
    .map((id) => { const s = roadStore.getSegment(id); return s ? { id: s.id, label: `${s.id.slice(0, 6)}…` } : null })
    .filter(Boolean) as { id: string; label: string }[]
  trPickerNodeId.value = node.id
  trPickerFromSegId.value = segs[0]?.id ?? ''
  trPickerToSegId.value = segs.length > 1 ? segs[1].id : segs[0]?.id ?? ''
  trPickerRestriction.value = 'NO_LEFT'
  trPickerConnectedSegs.value = segs
  trPickerPosition.value = { x: event.clientX + 12, y: event.clientY - 20 }
  trPickerVisible.value = true
}

async function onTurnRestrictionApply(): Promise<void> {
  trPickerVisible.value = false
  const sessionId = editorStore.historySessionId
  if (sessionId === null) return

  // Check for conflicts with existing lane connectors
  if (trPickerRestriction.value !== 'NONE') {
    const fromSegId = trPickerFromSegId.value
    const toSegId = trPickerToSegId.value
    const nodeId = trPickerNodeId.value
    const conflictingConnectors: string[] = []
    for (const c of trafficRuleStore.laneConnectors.values()) {
      const cFromSegId = c.fromLaneId.includes(':lane:') ? c.fromLaneId.split(':lane:')[0] : c.fromLaneId
      const cToSegId = c.toLaneId.includes(':lane:') ? c.toLaneId.split(':lane:')[0] : c.toLaneId
      if (cFromSegId !== fromSegId || cToSegId !== toSegId) continue
      const fromSeg = roadStore.getSegment(fromSegId)
      const toSeg = roadStore.getSegment(toSegId)
      if (!fromSeg || !toSeg) continue
      const shared = fromSeg.startNodeId === toSeg.startNodeId || fromSeg.startNodeId === toSeg.endNodeId
        ? fromSeg.startNodeId
        : fromSeg.endNodeId === toSeg.startNodeId || fromSeg.endNodeId === toSeg.endNodeId
          ? fromSeg.endNodeId
          : null
      if (shared === nodeId) {
        conflictingConnectors.push(c.id)
      }
    }
    if (conflictingConnectors.length > 0) {
      const label = RESTRICTION_LABEL_MAP[trPickerRestriction.value] ?? trPickerRestriction.value
      editorStore.showNotification({
        type: 'warning',
        message: `转向限制与 ${conflictingConnectors.length} 条车道连接器冲突（${fromSegId.slice(0, 6)}…→${toSegId.slice(0, 6)}… 已设为${label}），请使用"检查规则"查看详情`,
        durationMs: 5000,
      })
    }
  }

  await executeHistoryCommand(
    new SetTurnRestrictionCommand({
      nodeId: trPickerNodeId.value,
      fromSegmentId: trPickerFromSegId.value,
      toSegmentId: trPickerToSegId.value,
      restriction: trPickerRestriction.value,
    }),
    sessionId,
  )
}

function onTurnRestrictionCancel(): void {
  trPickerVisible.value = false
}

async function handleTrafficLight(event: MouseEvent, sessionId: HistorySessionId): Promise<void> {
  const picked = pickSceneObject(event)
  if (!picked?.nodeId) return
  const id = `tl_${picked.nodeId}`
  await executeHistoryCommand(new AddTrafficLightCommand({
    id,
    nodeId: picked.nodeId,
    strategy: 'FIXED',
    steps: [
      {
        id: `${id}:step:0`,
        greenLanes: [],
        minGreenTime: 30,
        maxGreenTime: 60,
        yellowTime: 3,
        allRedTime: 2,
        sensorBindings: [],
      },
    ],
    sensors: [],
    currentStepIndex: 0,
    timeInCurrentStep: 0,
  }), sessionId)
}

async function onPointerDown(event: MouseEvent): Promise<void> {
  if (event.button !== 0) return
  const sessionId = editorStore.historySessionId
  if (sessionId === null) return
  const world = screenToWorld(event)
  if (!world) return
  if (editorStore.activeTool === 'ROAD_DRAW') {
    const mode = roadStore.drawingContext.mode
    // 曲线模式保留旧的三步点击流程
    if (mode === 'CURVE') {
      await handleRoadDraw(snapPoint(world), sessionId)
    } else if (mode === 'FREE') {
      beginFreehandCapture(world)
    } else {
      // 主模式：按下只记录采样点，由 pointerup 判定点击/拖拽
      pointerDownSample = { x: event.clientX, y: event.clientY, time: performance.now() }
    }
    return
  }
  if (editorStore.activeTool === 'SELECT') handleSelect(event)
  else if (editorStore.activeTool === 'ROAD_UPGRADE') await handleRoadUpgrade(event, sessionId)
  else if (editorStore.activeTool === 'PARALLEL_ROAD') await handleParallelRoad(event, sessionId)
  else if (editorStore.activeTool === 'BULLDOZER') {
    // Start box selection for batch delete
    boxSelectStart.value = { x: event.clientX, y: event.clientY }
    boxSelectEnd.value = { x: event.clientX, y: event.clientY }
    boxSelectActive.value = true
    boxSelectedSegmentIds.value = new Set()
  }
  else if (editorStore.activeTool === 'TRAFFIC_LIGHT') await handleTrafficLight(event, sessionId)
  else if (editorStore.activeTool === 'LANE_CONNECTOR') await handleLaneConnector(event, sessionId)
  else if (editorStore.activeTool === 'LANE_ARROW') handleLaneArrow(event, sessionId)
  else if (editorStore.activeTool === 'TURN_RESTRICTION') handleTurnRestriction(event, sessionId)
  else if (editorStore.activeTool === 'ROAD_EDIT') handleRoadEdit(event)
  else if (editorStore.activeTool === 'NODE_ADJUST') handleNodeAdjust(event)
  else if (editorStore.activeTool === 'MEASURE') await handleMeasure(event, sessionId)
}

function syncRendererWithStore(): void {
  for (const id of Array.from(roadRenderer.segmentMeshes.keys())) {
    if (!roadStore.segments.has(id)) roadRenderer.removeSegment(id)
  }
  for (const id of Array.from(roadRenderer.nodeMarkers.keys())) {
    if (!roadStore.nodes.has(id)) roadRenderer.removeNode(id)
  }
  for (const seg of roadStore.segments.values()) roadRenderer.addSegment(seg)
  for (const node of roadStore.nodes.values()) roadRenderer.addNode(node)
  updateTrafficLightRender()
  decalRenderer.syncAllDecals()
}

/**
 * 处理 scene:mesh-rebuild-needed 事件。
 * 加载项目/模板/快照后，store 中的路段没有 meshData（不包含在序列化格式中），
 * 需要异步调用 Worker 为每条路段重新构建 geometry。
 */
async function onMeshRebuildNeeded(): Promise<void> {
  // 先用 fallback geometry 让场景立即可见
  syncRendererWithStore()

  // 异步为每条没有 meshData 的路段构建精确 geometry
  const segmentsWithoutMesh: RoadSegment[] = []
  for (const seg of roadStore.segments.values()) {
    if (!seg.meshData) segmentsWithoutMesh.push(seg)
  }

  for (const seg of segmentsWithoutMesh) {
    try {
      const meshData = await buildSegmentGeometry(
        seg.centerLine,
        seg.profile,
        seg.elevation.startZ,
      )
      roadStore.updateSegment(seg.id, { meshData })
      // 直接更新 renderer 中的 mesh geometry
      const existingMesh = roadRenderer.segmentMeshes.get(seg.id)
      if (existingMesh) {
        const oldGeo = existingMesh.geometry
        existingMesh.geometry = new THREE.BufferGeometry()
        existingMesh.geometry.setAttribute('position', new THREE.BufferAttribute(meshData.positions, 3))
        existingMesh.geometry.setAttribute('normal', new THREE.BufferAttribute(meshData.normals, 3))
        existingMesh.geometry.setAttribute('uv', new THREE.BufferAttribute(meshData.uvs, 2))
        existingMesh.geometry.setIndex(new THREE.BufferAttribute(meshData.indices, 1))
        oldGeo.dispose()
      }
    } catch {
      // fallback geometry 已在 syncRendererWithStore 中设置，无需额外处理
    }
  }

  // 重建路口多边形和贴花
  updateTrafficLightRender()
  decalRenderer.syncAllDecals()
}

function onContextMenu(event: MouseEvent): void {
  event.preventDefault()
  // 画路：绘制中取消当前段回 Hover，Hover 态退出工具
  if (editorStore.activeTool === 'ROAD_DRAW') {
    if (roadStore.drawingContext.state !== 'IDLE' || freehandCapturing.value) {
      cancelCurrentSegment()
    } else {
      clearDrawInteraction()
      editorStore.setActiveTool('SELECT')
    }
    return
  }
  roadStore.cancelDrawing()
  resetCurveState()
  clearPreview()
  clearLaneConnectorState()
  clearMeasureState()
  clearNodeAdjustState()
  boxSelectActive.value = false
  boxSelectStart.value = null
  boxSelectEnd.value = null
  boxSelectedSegmentIds.value = new Set()
}

const RESTRICTION_LABEL_MAP: Record<string, string> = {
  NO_LEFT: '禁左',
  NO_RIGHT: '禁右',
  NO_STRAIGHT: '禁直',
  NO_UTURN: '禁掉头',
}

/** Tool-switching keyboard shortcut mapping */
const TOOL_KEY_MAP: Record<string, ToolMode> = {
  v: 'SELECT',
  d: 'ROAD_DRAW',
  u: 'ROAD_UPGRADE',
  p: 'PARALLEL_ROAD',
  b: 'BULLDOZER',
  e: 'ROAD_EDIT',
  n: 'NODE_ADJUST',
  t: 'TRAFFIC_LIGHT',
  l: 'LANE_CONNECTOR',
  r: 'LANE_RESTRICTION',
  a: 'LANE_ARROW',
  g: 'TURN_RESTRICTION',
  o: 'OD_MARKER',
  m: 'MEASURE',
  h: 'PAN',
}

/** Check if the keyboard event target is an editable element (input/textarea) */
function isEditableTarget(event: KeyboardEvent): boolean {
  const target = event.target as HTMLElement | null
  if (!target) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.key === 'Shift') {
    shiftHeld.value = true
    return
  }
  if (event.key === 'Alt') {
    altHeld.value = true
    return
  }
  if (event.key === 'Control' || event.key === 'Meta') {
    ctrlHeld.value = true
    return
  }
  if (event.key === 'Escape') {
    // 画路：先取消未确认段（回 Hover），再次 Esc 退出工具
    if (editorStore.activeTool === 'ROAD_DRAW') {
      if (roadStore.drawingContext.state !== 'IDLE' || freehandCapturing.value) {
        cancelCurrentSegment()
      } else {
        clearDrawInteraction()
        editorStore.setActiveTool('SELECT')
      }
      return
    }
    if (isDragging.value && dragNodeId.value && dragStartNodePos.value) {
      roadStore.updateNode(dragNodeId.value, { position: dragStartNodePos.value })
      rebuildSegmentsForNode(dragNodeId.value)
      isDragging.value = false
      dragNodeId.value = null
      dragStartNodePos.value = null
    }
    if (isDraggingVertex.value && dragVertexNodeId.value && dragVertexIndex.value >= 0 && dragVertexStartPos.value) {
      // Restore vertex to original position
      const node = roadStore.getNode(dragVertexNodeId.value)
      const startPos = dragVertexStartPos.value
      if (node && startPos) {
        const restored = node.polygonVertices.map((v, i) =>
          i === dragVertexIndex.value ? { ...startPos } : v,
        )
        roadStore.updateNode(dragVertexNodeId.value, { polygonVertices: restored })
        roadRenderer.updateIntersectionPolygon(dragVertexNodeId.value, restored)
      }
      isDraggingVertex.value = false
      dragVertexNodeId.value = null
      dragVertexIndex.value = -1
      dragVertexStartPos.value = null
      updateNodeAdjustVisuals()
    }
    roadStore.cancelDrawing()
    resetCurveState()
    clearPreview()
    clearLaneConnectorState()
    clearMeasureState()
    arrowPickerVisible.value = false
    trPickerVisible.value = false
    boxSelectActive.value = false
    boxSelectStart.value = null
    boxSelectEnd.value = null
    boxSelectedSegmentIds.value = new Set()
  } else if ((event.ctrlKey || event.metaKey) && event.key === 'z' && !event.shiftKey) {
    event.preventDefault()
    // 画路：先取消未确认段，未确认段不存在时才撤销上一段
    if (editorStore.activeTool === 'ROAD_DRAW') {
      if (roadStore.drawingContext.state !== 'IDLE' || freehandCapturing.value) {
        cancelCurrentSegment()
        return
      }
    }
    const sessionId = editorStore.historySessionId
    if (sessionId === null) return
    void historyStack.undo(sessionId).catch((err: unknown) => {
      editorStore.setError(err instanceof Error ? err.message : '撤销失败')
    })
  } else if (
    (event.ctrlKey || event.metaKey) &&
    (event.key === 'y' || (event.shiftKey && event.key === 'Z'))
  ) {
    event.preventDefault()
    const sessionId = editorStore.historySessionId
    if (sessionId === null) return
    void historyStack.redo(sessionId).catch((err: unknown) => {
      editorStore.setError(err instanceof Error ? err.message : '重做失败')
    })
  } else if (event.key === 'F1') {
    event.preventDefault()
    roadStore.setElevationMode('GROUND')
    applyElevationDelta(0)
  } else if (event.key === 'F2') {
    event.preventDefault()
    roadStore.setElevationMode('BRIDGE')
    applyElevationDelta(0)
  } else if (event.key === 'F3') {
    event.preventDefault()
    roadStore.setElevationMode('TUNNEL')
    applyElevationDelta(0)
  } else if (event.ctrlKey && event.shiftKey && (event.key === 'a' || event.key === 'A')) {
    event.preventDefault()
    roadStore.setElevationMode('ANARCHY')
  } else if (event.key === 'F5' && !isEditableTarget(event)) {
    event.preventDefault()
    editorStore.toggleSnap()
  } else if (event.key === 'F6' && !isEditableTarget(event)) {
    event.preventDefault()
    editorStore.toggleRoadSnap()
  } else if (event.key === 'F7' && !isEditableTarget(event)) {
    event.preventDefault()
    editorStore.toggleGrid()
  } else if (event.key === 'PageUp' && editorStore.activeTool === 'ROAD_DRAW') {
    event.preventDefault()
    applyElevationDelta(event.shiftKey ? ELEVATION_STEP_FINE : ELEVATION_STEP_COARSE)
  } else if (event.key === 'PageDown' && editorStore.activeTool === 'ROAD_DRAW') {
    event.preventDefault()
    applyElevationDelta(event.shiftKey ? -ELEVATION_STEP_FINE : -ELEVATION_STEP_COARSE)
  } else if ((event.key === 'c' || event.key === 'C') && editorStore.activeTool === 'ROAD_DRAW') {
    event.preventDefault()
    const nextMode: Record<DrawingMode, DrawingMode> = { STRAIGHT: 'CURVE', CURVE: 'FREE', FREE: 'STRAIGHT' }
    roadStore.setDrawingMode(nextMode[roadStore.drawingContext.mode])
  } else if (event.key === 'Backspace' && editorStore.activeTool === 'ROAD_DRAW') {
    // 画路：Backspace 仅用于自由手绘回退临时控制点
    event.preventDefault()
    if (freehandCapturing.value) popFreehandPoint()
    return
  } else if ((event.key === 'Delete' || event.key === 'Backspace') && !isEditableTarget(event)) {
    // Delete selected segment
    event.preventDefault()
    const selectedSegId = Array.from(roadStore.selectedSegmentIds)[0]
    if (selectedSegId) {
      const sessionId = editorStore.historySessionId
      if (sessionId !== null) {
        void historyStack.execute(new DeleteSegmentCommand(selectedSegId), sessionId).catch((err: unknown) => {
          editorStore.setError(err instanceof Error ? err.message : '删除失败')
        })
      }
    }
  } else if (editorStore.activeTool === 'NODE_ADJUST' && !event.ctrlKey && !event.metaKey && !event.altKey && !isEditableTarget(event)) {
    // W/E/R Gizmo mode shortcuts (only in NODE_ADJUST tool)
    const gizmoKey = event.key.toLowerCase()
    if (gizmoKey === 'w') {
      event.preventDefault()
      nodeAdjustStore.setGizmoMode('TRANSLATE')
    } else if (gizmoKey === 'e') {
      event.preventDefault()
      nodeAdjustStore.setGizmoMode('ROTATE')
    } else if (gizmoKey === 'r') {
      event.preventDefault()
      nodeAdjustStore.setGizmoMode('SCALE')
    }
  } else if (!event.ctrlKey && !event.metaKey && !event.altKey && !isEditableTarget(event)) {
    // Tool-switching shortcuts (only when not in input/textarea)
    const toolKey = TOOL_KEY_MAP[event.key.toLowerCase()]
    if (toolKey) {
      event.preventDefault()
      // Toggle: pressing the same shortcut again returns to SELECT
      if (editorStore.activeTool === toolKey) {
        editorStore.setActiveTool('SELECT')
      } else {
        editorStore.setActiveTool(toolKey)
      }
      // Q 键切换连续绘制
      if (event.key.toLowerCase() === 'q') {
        event.preventDefault()
        editorStore.toggleContinuousDrawing()
      }
    }
  }
}

function onKeyUp(event: KeyboardEvent): void {
  if (event.key === 'Shift') {
    shiftHeld.value = false
  } else if (event.key === 'Alt') {
    altHeld.value = false
  } else if (event.key === 'Control' || event.key === 'Meta') {
    ctrlHeld.value = false
  }
}

watch(
  () => evaluationStore.evalMode,
  () => {
    if (evaluationStore.evalMode === 'NONE') {
      heatmap.clearHeatmap()
      losBadges.value?.clearLOSBadges()
      flightLines.clearAll()
      return
    }
    // Update segment heatmaps
    for (const segment of roadStore.segments.values()) {
      const metric = evaluationStore.segmentMetrics.get(segment.id)
      if (!metric) continue
      const existingMesh = roadRenderer.segmentMeshes.get(segment.id)
      heatmap.updateSegmentHeatmap(
        segment.id,
        existingMesh,
        metric,
        evaluationStore.heatmapConfig,
      )
    }
    // Update intersection LOS badges
    losBadges.value?.clearLOSBadges()
    for (const [nodeId, result] of evaluationStore.results) {
      const node = roadStore.getNode(nodeId)
      if (!node) continue
      losBadges.value?.updateLOSBadge(
        nodeId,
        node.position.x,
        node.position.y,
        node.elevation,
        result.grade,
      )
    }
  },
)

watch(
  () => roadStore.topologyVersion,
  () => {
    syncRendererWithStore()
    decalRenderer.syncAllDecals()
    updateAngleAnnotations()
    if (editorStore.activeTool === 'NODE_ADJUST') {
      updateNodeAdjustVisuals()
    }
  },
)

// Update angle annotations when node selection changes
watch(
  () => roadStore.selectedNodeIds,
  () => {
    updateAngleAnnotations()
    updateNodeAdjustVisuals()
  },
  { deep: true },
)

watch(
  () => [editorStore.activeTool, roadStore.selectedSegmentIds.size],
  () => {
    // 切换工具时立即丢弃未确认段
    if (editorStore.activeTool !== 'ROAD_DRAW') clearDrawInteraction()
    if (editorStore.activeTool !== 'LANE_CONNECTOR') clearLaneConnectorState()
    if (editorStore.activeTool !== 'NODE_ADJUST') clearNodeAdjustState()
    updateLaneAnchorMeshes()
    decalRenderer.syncAllDecals()
    updateNodeAdjustVisuals()
  },
)

watch(
  () => trafficRuleStore.ruleVersion,
  () => {
    decalRenderer.syncAllDecals()
    updateLaneConnectorMeshes()
    updateTrafficLightRender()
  },
)

/** Clear evaluation data when simulation resets */
watch(
  () => simStore.state,
  (newState) => {
    if (newState === 'IDLE') {
      evaluationStore.clear()
      heatmap.clearHeatmap()
      losBadges.value?.clearLOSBadges()
    }
  },
)

/** Sync traffic light 3D models with store data */
function updateTrafficLightRender(): void {
  // Remove lights for nodes that no longer have TRAFFIC_LIGHT controlMode
  for (const [nodeId] of roadRenderer.trafficLightGroups) {
    const node = roadStore.getNode(nodeId)
    if (!node || node.controlMode !== 'TRAFFIC_LIGHT') {
      roadRenderer.removeTrafficLight(nodeId)
    }
  }
  // Add/update lights for TRAFFIC_LIGHT nodes
  for (const light of trafficRuleStore.trafficLights.values()) {
    const node = roadStore.getNode(light.nodeId)
    if (!node || node.controlMode !== 'TRAFFIC_LIGHT') continue
    if (!roadRenderer.trafficLightGroups.has(light.nodeId)) {
      roadRenderer.addTrafficLight(light.nodeId, node.position, node.elevation)
    }
    // Determine lamp states from current step's greenLanes
    const step = light.steps[light.currentStepIndex]
    const hasGreen = step && step.greenLanes.length > 0
    const lampStates: LampState[] = hasGreen ? ['OFF', 'OFF', 'GREEN'] : ['RED', 'OFF', 'OFF']
    roadRenderer.updateTrafficLightLamps(light.nodeId, lampStates)
  }
}

// Cross-section editor 3D preview: rebuild target segment mesh when profile changes
watch(
  () => [csEditor.previewDirty, csEditor.profile?.totalWidth, csEditor.targetSegmentId],
  async () => {
    const segId = csEditor.targetSegmentId
    if (!segId || !csEditor.profile) return
    const seg = roadStore.getSegment(segId)
    if (!seg) return
    const meshData = await buildSegmentGeometry(seg.centerLine, csEditor.profile, seg.elevation.startZ)
    roadStore.updateSegment(segId, { profile: csEditor.profile, meshData })
    const updated = roadStore.getSegment(segId)
    if (updated) {
      roadRenderer.removeSegment(segId)
      roadRenderer.addSegment(updated)
    }
  },
)

onMounted(() => {
  // renderer.state.value is already set by the composable's own onMounted
  vehicleRenderer.init()
  groundGrid.init()
  cameraControls.attach()
  // Initialize LOS badges (CSS2DRenderer already in useThreeRenderer's render loop)
  if (sceneRef.value) {
    losBadges.value = useLOSBadges(sceneRef.value)
  }
  containerRef.value?.addEventListener('pointermove', onPointerMove)
  containerRef.value?.addEventListener('pointerdown', onPointerDown)
  containerRef.value?.addEventListener('pointerup', onPointerUp)
  containerRef.value?.addEventListener('contextmenu', onContextMenu)
  containerRef.value?.addEventListener('pointerleave', onPointerLeave)
  // 滚轮调整高程：捕获阶段拦截，避免相机缩放抢先处理
  containerRef.value?.addEventListener('wheel', onWheel, { capture: true, passive: false })
  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('keyup', onKeyUp)
  window.addEventListener('blur', onPointerLeave)
  storeEventBus.on('scene:mesh-rebuild-needed', onMeshRebuildNeeded)
  syncRendererWithStore()
  renderer.startRenderLoop(() => {
    if (
      ['SIMULATION', 'TRAFFIC_VOLUME', 'TRAFFIC_ROUTES'].includes(editorStore.viewMode) &&
      simStore.state === 'RUNNING'
    ) {
      if (!simTickInFlight) {
        simTickInFlight = true
        void simStore.tick().finally(() => {
          simTickInFlight = false
          updateTrafficLightRender()
          // Bridge lane metrics: evaluationStore now subscribes
          // to simulation:metrics-updated event automatically.
          // Only refresh visual overlays here.
          if (simStore.laneMetrics.length > 0) {
            if (evaluationStore.evalMode !== 'NONE') {
              // Heatmap: update segment overlays with fresh metrics
              for (const segment of roadStore.segments.values()) {
                const metric = evaluationStore.segmentMetrics.get(segment.id)
                if (!metric) continue
                const existingMesh = roadRenderer.segmentMeshes.get(segment.id)
                heatmap.updateSegmentHeatmap(
                  segment.id,
                  existingMesh,
                  metric,
                  evaluationStore.heatmapConfig,
                )
              }
              // LOS badges: incremental update — only update changed grades
              for (const [nodeId, result] of evaluationStore.results) {
                const node = roadStore.getNode(nodeId)
                if (!node) continue
                const existing = losBadges.value?.badgeObjects.get(nodeId)
                if (existing && (existing.userData.losGrade as string) === result.grade) continue
                losBadges.value?.updateLOSBadge(
                  nodeId,
                  node.position.x,
                  node.position.y,
                  node.elevation,
                  result.grade,
                )
              }
            }
          }
        })
      }
      const buf = simStore.getVehicleView()
      if (buf) {
        const lanePositions = new Map<string, THREE.Vector3[]>()
        for (const lane of roadStore.lanes.values()) {
          const seg = roadStore.getSegment(lane.segmentId)
          const pts = (seg?.centerLine ?? []).map(p => new THREE.Vector3(p.x, 0, p.y))
          lanePositions.set(lane.id, pts)
        }
        vehicleRenderer.updateFromBuffer(
          buf,
          simStore.vehicleCount,
          lanePositions,
          Array.from(roadStore.lanes.keys()),
        )
        // Flight lines: render if enabled and simulation is running
        if (evaluationStore.flightLineVisible) {
          const laneGeos = new Map(
            Array.from(roadStore.lanes.values()).map(l => [l.id, { id: l.id, segmentId: l.segmentId, startNodeId: '', endNodeId: '' }])
          )
          const segGeos = new Map(
            Array.from(roadStore.segments.values()).map(s => [s.id, {
              id: s.id, startNodeId: s.startNodeId, endNodeId: s.endNodeId,
              centerLine: s.centerLine, startElevation: s.elevation.startZ, endElevation: s.elevation.endZ,
            }])
          )
          const flFilter = evaluationStore.flightLineFilter
          const flData = buildFlightLines(
            simStore.vehicles, laneGeos, segGeos,
            flFilter.selectedSegmentId, flFilter.selectedNodeId,
          )
          flightLines.renderFlightLines(flData)
          flightLines.updateAnimation(0.016)
        }
      }
    }
  })
})

onBeforeUnmount(() => {
  containerRef.value?.removeEventListener('pointermove', onPointerMove)
  containerRef.value?.removeEventListener('pointerdown', onPointerDown)
  containerRef.value?.removeEventListener('pointerup', onPointerUp)
  containerRef.value?.removeEventListener('contextmenu', onContextMenu)
  containerRef.value?.removeEventListener('pointerleave', onPointerLeave)
  containerRef.value?.removeEventListener('wheel', onWheel, { capture: true })
  window.removeEventListener('keydown', onKeyDown)
  window.removeEventListener('keyup', onKeyUp)
  window.removeEventListener('blur', onPointerLeave)
  storeEventBus.off('scene:mesh-rebuild-needed', onMeshRebuildNeeded)
  // 画路交互临时资源：计时器、闪烁环、共享材质
  if (shakeTimer) { clearTimeout(shakeTimer); shakeTimer = null }
  if (flashTimer) { clearTimeout(flashTimer); flashTimer = null }
  const flashScene = sceneRef.value
  for (const mesh of flashMeshes) {
    flashScene?.remove(mesh)
    mesh.geometry.dispose()
  }
  flashMeshes.length = 0
  flashMaterial.dispose()
  // 画路预览：先移除场景节点并释放 geometry，再释放共享材质
  clearPreview()
  previewSurfaceMaterial.dispose()
  previewSurfaceOverLimitMaterial.dispose()
  previewLaneDividerMaterial.dispose()
  previewCenterLineMaterial.dispose()
  previewCenterLineDashedMaterial.dispose()
  previewEdgeMaterial.dispose()
  clearSnapVisuals()
  snapHighlightGeometry.dispose()
  snapHighlightMaterial.dispose()
  guideLineMaterial.dispose()
  clearLaneConnectorState()
  clearNodeAdjustState()
  clearAngleAnnotations()
  clearAllMeasurements()
  const scene = sceneRef.value
  if (scene) {
    for (const [, line] of laneConnectorMeshes) {
      scene.remove(line)
      line.geometry.dispose()
    }
    laneConnectorMeshes.clear()
  }
  laneAnchorGeometry.dispose()
  laneAnchorMaterial.dispose()
  selectedLaneAnchorMaterial.dispose()
  laneConnectorMaterial.dispose()
  nodeAdjustVertexGeometry.dispose()
  nodeAdjustVertexMaterial.dispose()
  nodeAdjustSelectedVertexMaterial.dispose()
  nodeAdjustOutlineMaterial.dispose()
  // FR2.2: tangent handle resources
  tangentHandleGeometry.dispose()
  tangentHandleMaterial.dispose()
  tangentHandleActiveMaterial.dispose()
  tangentLineMaterial.dispose()
  decalRenderer.dispose()
  roadRenderer.dispose()
  cameraControls.detach()
  gizmoControls.dispose()
  heatmap.dispose()
  flightLines.dispose()
  losBadges.value?.dispose()
  renderer.dispose()
})
</script>

<style scoped>
.three-viewport {
  width: 100%;
  height: 100%;
  position: relative;
  overflow: hidden;
  background: #1a1d24;
  cursor: crosshair;
}
.viewport-hint {
  position: absolute;
  top: 12px;
  left: 50%;
  transform: translateX(-50%);
  padding: 6px 14px;
  background: rgba(0, 0, 0, 0.6);
  color: #fff;
  border-radius: 16px;
  font-size: 13px;
  pointer-events: none;
  z-index: 10;
}
.draw-hud {
  position: absolute;
  bottom: 24px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 14px;
  background: rgba(18, 22, 30, 0.85);
  border: 1px solid rgba(110, 180, 255, 0.35);
  border-radius: 8px;
  color: #dbe4f0;
  font-size: 12px;
  pointer-events: none;
  z-index: 12;
  max-width: 60%;
}
.draw-hud.hud-invalid {
  border-color: rgba(231, 76, 60, 0.9);
  background: rgba(40, 18, 18, 0.88);
}
.hud-line {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.hud-snap {
  color: #6cb6ff;
  font-weight: 600;
}
.hud-metrics {
  font-family: ui-monospace, Menlo, Consolas, monospace;
}
.hud-reason {
  color: #ff7b6b;
}
.hud-shake {
  animation: hud-shake 0.4s ease-in-out;
}
@keyframes hud-shake {
  0%, 100% { transform: translateX(-50%); }
  20% { transform: translateX(calc(-50% - 6px)); }
  40% { transform: translateX(calc(-50% + 6px)); }
  60% { transform: translateX(calc(-50% - 4px)); }
  80% { transform: translateX(calc(-50% + 4px)); }
}
.viewport-legend {
  position: absolute;
  bottom: 16px;
  right: 16px;
  width: 200px;
  padding: 10px 12px;
  background: rgba(20, 22, 28, 0.85);
  color: #eee;
  border-radius: 6px;
  font-size: 12px;
}
.legend-title { margin-bottom: 6px; font-weight: 600; }
.legend-bar {
  height: 8px;
  border-radius: 4px;
  background: linear-gradient(to right, #2ecc71, #f1c40f, #e74c3c);
}
.legend-labels {
  display: flex;
  justify-content: space-between;
  margin-top: 4px;
  font-size: 11px;
  color: #aaa;
}
.legend-los {
  display: flex;
  gap: 3px;
  margin-top: 4px;
}
.los-cell {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 700;
  font-family: ui-monospace, Menlo, Consolas, monospace;
}
.los-cell[data-grade='A'] { background: #2ecc71; color: #fff; }
.los-cell[data-grade='B'] { background: #58c177; color: #fff; }
.los-cell[data-grade='C'] { background: #f1c40f; color: #1f232b; }
.los-cell[data-grade='D'] { background: #e67e22; color: #fff; }
.los-cell[data-grade='E'] { background: #e74c3c; color: #fff; }
.los-cell[data-grade='F'] { background: #c0392b; color: #fff; }
.tr-picker {
  position: fixed;
  z-index: 9999;
  background: #1f232b;
  border: 1px solid #4a8cd0;
  border-radius: 8px;
  padding: 12px 16px;
  color: #d8dde6;
  font-size: 12px;
  min-width: 200px;
  box-shadow: 0 4px 16px rgba(0,0,0,0.5);
}
.tr-picker-title {
  font-weight: 600;
  margin-bottom: 10px;
  color: #6cb6ff;
}
.tr-picker-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}
.tr-picker-row label {
  color: #8e94a0;
  margin-right: 8px;
}
.tr-picker-row select {
  flex: 1;
  padding: 3px 6px;
  background: #14171c;
  border: 1px solid #2a2f3a;
  color: #d8dde6;
  border-radius: 3px;
  font-size: 12px;
}
.tr-picker-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 10px;
}
.tr-picker-actions button {
  padding: 4px 14px;
  border: none;
  border-radius: 4px;
  cursor: pointer;
  font-size: 12px;
  color: #fff;
}
.tr-picker-actions button:first-child { background: #2c5d99; }
.tr-picker-actions button:first-child:hover { background: #3670b8; }
.tr-picker-actions button:last-child { background: #4a5160; }
.tr-picker-actions button:last-child:hover { background: #5a6270; }
.box-select-rect {
  position: fixed;
  border: 2px dashed #e74c3c;
  background: rgba(231, 76, 60, 0.08);
  pointer-events: none;
  z-index: 100;
}
.box-select-info {
  position: fixed;
  bottom: 60px;
  left: 50%;
  transform: translateX(-50%);
  padding: 6px 16px;
  background: rgba(231, 76, 60, 0.85);
  color: #fff;
  border-radius: 16px;
  font-size: 13px;
  pointer-events: none;
  z-index: 100;
}
</style>
