<template>
  <div ref="containerRef" class="three-viewport" :style="{ cursor: drawCursorStyle }">
    <div v-if="hint" class="viewport-hint">{{ hint }}</div>
    <svg v-if="curveGuide" class="curve-guide" ref="curveOverlay">
      <polyline fill="none" stroke="#9bdfff" stroke-width="1.5" stroke-dasharray="6 4" />
      <circle r="8" fill="#1767af" stroke="#e6f8ff" stroke-width="2.5"
        :class="{ 'curve-handle': editableCurve }"
        @pointerdown.stop.prevent="beginCurveEdit" @mousedown.stop>
        <title>拖动调整曲线控制点</title>
      </circle>
    </svg>
    <form
      v-if="editorStore.activeTool === 'PARALLEL_ROAD'" class="parallel-offset"
      @pointerdown.stop @pointerup.stop @mousedown.stop @wheel.stop
      @submit.prevent="createParallelRoad(parallelSourceId)"
    >
      <label>中心线偏移 <input v-model.number="parallelOffset" required type="number" step="any" /> m</label>
      <button type="submit" :disabled="!parallelSourceId || parallelBusy">从选中路段生成</button>
    </form>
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
      v-if="boxSelectStart && boxSelectEnd"
      class="box-select-rect"
      :style="{
        left: Math.min(boxSelectStart.x, boxSelectEnd.x) + 'px',
        top: Math.min(boxSelectStart.y, boxSelectEnd.y) + 'px',
        width: Math.abs(boxSelectEnd.x - boxSelectStart.x) + 'px',
        height: Math.abs(boxSelectEnd.y - boxSelectStart.y) + 'px',
      }"
    />
    <div v-if="boxSelectEnd" class="box-select-info">
      将删除 {{ boxRoadCount }} 条路段 · 框内 {{ boxTargets.nodeIds.length }} 个节点 · Esc 取消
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
  UpdateSegmentCommand,
  AddTrafficLightCommand,
  CreateParallelSegmentCommand,
  MoveNodeCommand,
  MoveVertexCommand,
  SetLaneArrowCommand,
  SetLaneConnectorCommand,
  SetTangentDirectionCommand,
  SetTurnRestrictionCommand,
  UpgradeSegmentCommand,
  type SegmentSplitPlacement,
} from '@/commands/roadCommands'
import type { DeleteTargets } from '@/commands/deleteRoadCommand'
import { pointAtArc } from '@/services/polylineGeometry'
import { buildSegmentGeometry, createSegmentFromPoints, rebuildCurvedCenterLine } from '@/utils/roadGeometry'
import { getProfileById, laneAnchors } from '@/utils/roadProfiles'
import { buildMarkingSpecs } from '@/utils/roadMarkings'
import { buildQuadraticCenterLine, approximateCurveLength } from '@/adapters/BezierJsAdapter'
import {
  snapAngle, drawAnchorAngles, smallestJunctionAngle,
  type SnapResult, type GuideLine,
} from '@/services/snapService'
import { planSegmentNode, recalculateBoundary, reshapeWarning, straightJunctionPreview } from '@/services/topologyHealingService'
import { sameElevation } from '@/services/roadElevation'
import { JUNCTION_LIMIT_MESSAGE, MAX_JUNCTION_ARMS } from '@/services/roadTopologyError'
import {
  adjustElevation,
  BRIDGE_MIN_CLEARANCE,
  distance,
  classifyPointerGesture,
  CLICK_MAX_MOVE_PX,
  overlapsRoad,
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
const cameraControls = useCameraControls(cameraRef, containerRef, event => {
  if (editorStore.activeTool !== 'ROAD_DRAW' || roadStore.drawingContext.mode === 'FREE') return
  const point = screenToWorld(event)
  if (point) updateDrawPreview(point)
})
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
    case 'SELECT': return editableCurve.value ? '拖动蓝色控制点调整弧度 · 松开确认 · Esc 取消' : ''
    case 'ROAD_DRAW': {
      const ctx = roadStore.drawingContext
      if (ctx.mode === 'CURVE') {
        if (curveEnd.value) return '3 / 3 · 移动控制点调整弧度 · 左键确认 · 右键或 Esc 取消'
        return ctx.startPoint ? '2 / 3 · 点击确定终点 · Shift 约束方向 · 右键取消' : '1 / 3 · 点击确定曲线起点'
      }
      if (ctx.mode === 'FREE') {
        return freehandCapturing.value
          ? '松开左键确认手绘段 · Backspace 删除最后一点 · Esc 取消'
          : '按住左键手绘 · 在原端点继续或从别处另起一笔'
      }
      if (ctx.state !== 'IDLE') {
        return `左键确认终点 · Q 连续绘制${editorStore.continuousDrawing ? '开' : '关'} · 右键/Esc 取消 · PageUp/PageDown 调高程 · Shift 约束角度`
      }
      return '左键点击设置起点 · 右键/Esc 退出 · Shift 角度约束 · Alt 禁用吸附 · Ctrl 临时切换网格吸附'
    }
    case 'ROAD_UPGRADE': return '点击路段，使用左侧当前断面原位升级'
    case 'PARALLEL_ROAD': return '输入偏移后点击路段，或从选中路段生成 · 负值换侧'
    case 'BULLDOZER': return '点击或框选路段中点、节点。删除节点会同时删除相接路段'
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
const pointerPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0)
let drawPointer: Pick<MouseEvent, 'clientX' | 'clientY'> | null = null

function screenToWorld(event: Pick<MouseEvent, 'clientX' | 'clientY'>): Point2D | null {
  const camera = cameraRef.value
  if (!camera || !containerRef.value) return null
  const rect = containerRef.value.getBoundingClientRect()
  pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1
  pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1
  raycaster.setFromCamera(pointer, camera)
  const target = new THREE.Vector3()
  const drawing = editorStore.activeTool === 'ROAD_DRAW'
  if (drawing) drawPointer = { clientX: event.clientX, clientY: event.clientY }
  pointerPlane.constant = drawing ? -roadStore.drawingContext.endElevation : 0
  if (raycaster.ray.intersectPlane(pointerPlane, target)) {
    return { x: target.x, y: target.z }
  }
  return null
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
      snapHighlightMesh.position.set(node.position.x, node.elevation + 0.15, node.position.y)
      scene.add(snapHighlightMesh)
    }
  } else if (result.snappedToRoad) {
    // 分段吸附：在投影点显示环形高亮（确认后在此分裂并创建节点）
    snapHighlightMesh = new THREE.Mesh(snapHighlightGeometry, snapHighlightMaterial)
    snapHighlightMesh.rotation.x = -Math.PI / 2
    snapHighlightMesh.position.set(result.point.x, roadStore.drawingContext.endElevation + 0.15, result.point.y)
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
let pendingProfile: CrossSectionProfile | null = null
let pendingAngles: number[] = []
let submitting: DrawSnapTarget | null = null
let lastDrawRaw: Point2D | null = null
/** 最近一次预览目标，用于高程调整后重绘 */
let lastPreviewTarget: DrawSnapTarget | null = null
let pointerDownSample: PointerSample | null = null
let rightClickStart: Point2D | null = null
const altHeld = ref(false)
const ctrlHeld = ref(false)
const freehandCapturing = ref(false)
const freehandPoints: Point2D[] = []
let freehandRewound = false
let shakeTimer: ReturnType<typeof setTimeout> | null = null
let flashTimer: ReturnType<typeof setTimeout> | null = null
const flashMeshes: THREE.Mesh[] = []
const flashMaterial = new THREE.MeshBasicMaterial({
  color: 0x8ef7ff, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false,
})

/** 在相机的 CSS 像素坐标系中比较距离，原点取视口中心。 */
function snapPointForDraw(raw: Point2D, controlOnly = false): DrawSnapTarget {
  const cam = cameraRef.value
  const container = containerRef.value
  if (!cam || !container) return { kind: 'FREE', point: raw, distancePx: 0 }
  const halfWidth = container.clientWidth / 2
  const halfHeight = container.clientHeight / 2
  const clip = new THREE.Vector4()
  const matrix = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse)
  const elevation = roadStore.drawingContext.endElevation
  const target = resolveDrawSnap({
    raw,
    elevation,
    nodes: roadStore.nodes,
    segments: roadStore.segments,
    roadEnabled: !controlOnly && editorStore.snapToRoad,
    project(point) {
      clip.set(point.x, elevation, point.y, 1).applyMatrix4(matrix)
      return { x: clip.x / clip.w * halfWidth, y: -clip.y / clip.w * halfHeight, depth: clip.w }
    },
    gridEnabled: editorStore.snapToGrid !== ctrlHeld.value,
    gridSize: editorStore.gridSize,
    disableSnap: altHeld.value,
    previous: lastPreviewTarget,
  })
  if (!controlOnly) lastPreviewTarget = target
  return target
}

/** Shift 角度约束：优先对齐既有道路切向，其次 15° 整数倍 */
function constrainByShift(
  target: DrawSnapTarget,
  start: Point2D,
  startNodeId: string | null,
): { target: DrawSnapTarget; guide: GuideLine } | null {
  if (target.kind === 'NODE' || target.kind === 'SEGMENT') return null
  const result = snapAngle(start, target.point, roadStore.segments, roadStore.nodes, startNodeId, false, pendingAngles)
  if (!result.guideLine) return null
  return { target: { kind: 'FREE', point: result.end, distancePx: 0 }, guide: result.guideLine }
}

type DrawNodeResolution =
  | {
    ok: true
    node: RoadNode
    created: boolean
    /** SEGMENT 吸附：落在宿主路段上的打断计划，随建段命令一起提交 */
    split?: SegmentSplitPlacement
  }
  | { ok: false; error: string }

/** 解析 SEGMENT 吸附目标的打断计划（纯查询）；失败时返回提示文案 */
function resolveSegmentPlacement(
  target: DrawSnapTarget,
): { plan: NonNullable<ReturnType<typeof planSegmentNode>> } | { error: string } {
  const seg = target.segmentId ? roadStore.getSegment(target.segmentId) : undefined
  if (!seg) return { error: '该路段已变化，请重新选择' }
  const plan = planSegmentNode(seg, target.point)
  if (!plan || Math.min(plan.arc, plan.length - plan.arc) < MIN_SEGMENT_LENGTH - 1e-6) {
    return { error: `距路口过近，接入后两侧各需 ≥ ${MIN_SEGMENT_LENGTH}m` }
  }
  return { plan }
}

/**
 * 把吸附目标解析成节点。
 * 所有解析都不落地：节点由 DrawRoadCommand 统一写入/撤销，
 * SEGMENT 吸附的打断点也随命令执行，避免失败时留下孤儿节点或半截路段。
 */
function materializeDrawNode(target: DrawSnapTarget, elevation: number): DrawNodeResolution {
  if (target.kind === 'NODE') {
    const node = target.nodeId ? roadStore.getNode(target.nodeId) : undefined
    if (!node) return { ok: false, error: '节点已失效，请重新选择' }
    if (!sameElevation(node.elevation, elevation)) return { ok: false, error: '节点高程已变化，请重新选择' }
    return { ok: true, node, created: false }
  }
  if (target.kind === 'SEGMENT') {
    if (!target.segmentId) return { ok: false, error: '该路段已变化，请重新选择' }
    const placement = resolveSegmentPlacement(target)
    if ('error' in placement) return { ok: false, error: placement.error }
    if (!sameElevation(placement.plan.elevation, elevation)) return { ok: false, error: '道路高程已变化，请重新选择' }
    const node: RoadNode = {
      id: genId(),
      position: { ...placement.plan.projection },
      elevation: placement.plan.elevation,
      controlMode: 'NONE',
      connectedSegmentIds: [],
      polygonVertices: [],
    }
    return {
      ok: true,
      node,
      created: true,
      split: {
        hostSegmentId: target.segmentId,
        point: { ...placement.plan.projection },
        nodeId: node.id,
        elevation: placement.plan.elevation,
      },
    }
  }
  // 自由或网格落点已经过吸附判定，不能再次按世界距离偷偷改写。
  return {
    ok: true,
    created: true,
    node: {
      id: genId(), position: { ...target.point }, elevation,
      controlMode: 'NONE', connectedSegmentIds: [], polygonVertices: [],
    },
  }
}

/** 统计当前预览的 HUD 数据（长度 / 角度 / 坡度 / 成本 / 无效原因） */
function buildDrawHud(target: DrawSnapTarget, profile: CrossSectionProfile, centerLine: Point2D[]): DrawHudState {
  const ctx = roadStore.drawingContext
  const hud: DrawHudState = {
    snapLabel: `吸附：${SNAP_KIND_LABEL[target.kind]}`,
    metrics: '',
    reason: null,
    invalid: false,
  }
  if (ctx.state === 'IDLE' || !ctx.startPoint) return hud
  const length = polylineLength(centerLine)
  const slope = slopePercent(ctx.startElevation, ctx.endElevation, length)
  const cost = estimateRoadCost(length, profile)
  const relativeHeight = ctx.endElevation - ctx.startElevation
  const heading = headingDegrees(ctx.startPoint, centerLine[1])
  const angle = length > 0 ? smallestJunctionAngle(heading, pendingAngles) : null
  const parts = [
    `${length.toFixed(1)}m`,
    `宽 ${profile.totalWidth}m`,
    `方向 ${heading.toFixed(0)}°`,
    ...(angle === null ? [] : [`最小夹角 ${angle.toFixed(0)}°`]),
    `${slope.toFixed(1)}%`,
    `¥${cost.toLocaleString()}`,
  ]
  if (ctx.currentElevationMode !== 'GROUND' || ctx.endElevation || relativeHeight) {
    parts.push(`终点 ${ctx.endElevation.toFixed(2)}m · 高差 ${relativeHeight.toFixed(2)}m`)
  }
  hud.metrics = parts.join(' · ')
  const validation = validateSegment({
    centerLine,
    length,
    slopePct: slope,
    slopeLimit: SLOPE_LIMITS[ctx.currentElevationMode],
    allowSteep: editorStore.allowSteepSlope,
  })
  if (!validation.valid) {
    hud.invalid = true
    hud.reason = validation.reason
    return hud
  }
  if (junctionFull(target)) return { ...hud, invalid: true, reason: JUNCTION_LIMIT_MESSAGE }
  const path = { centerLine, elevation: { startZ: ctx.startElevation, endZ: ctx.endElevation } }
  if (overlapsRoad(path, roadStore.segments.values())) {
    return { ...hud, invalid: true, reason: '与已有道路重叠，请换个方向' }
  }
  if (ctx.mode === 'STRAIGHT') {
    const { warning, minGap } = straightJunctionPreview(path, roadStore)
    if (warning) return { ...hud, invalid: true, reason: warning }
    if (minGap !== undefined) {
      hud.metrics += ` · 跨层不连通，最小高差 ${minGap.toFixed(2)}m`
      if (minGap < BRIDGE_MIN_CLEARANCE) hud.metrics += '，请核对净空'
    }
  }
  if (target.kind === 'SEGMENT') {
    const placement = resolveSegmentPlacement(target)
    if ('error' in placement) {
      hud.invalid = true
      hud.reason = placement.error
    } else if (pendingStart?.kind === 'SEGMENT') {
      const startPlacement = resolveSegmentPlacement(pendingStart)
      if ('error' in startPlacement) {
        hud.invalid = true
        hud.reason = `起点不可用：${startPlacement.error}`
      }
    }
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

function junctionFull(target: DrawSnapTarget): boolean {
  return !!target.nodeId && (roadStore.getNode(target.nodeId)?.connectedSegmentIds.length ?? 0) >= MAX_JUNCTION_ARMS
}

/** 起点确认：记录吸附目标并进入绘制状态，不立即落地节点 */
function beginDrawAt(target: DrawSnapTarget, continuedProfile?: CrossSectionProfile): void {
  const ctx = roadStore.drawingContext
  if (junctionFull(target)) {
    if (!continuedProfile) {
      editorStore.showNotification({ type: 'warning', message: JUNCTION_LIMIT_MESSAGE, durationMs: 2500 })
    }
    return
  }
  let startElevation = ctx.endElevation
  if (target.kind === 'SEGMENT') {
    const placement = resolveSegmentPlacement(target)
    if ('error' in placement) {
      editorStore.showNotification({ type: 'warning', message: placement.error, durationMs: 2500 })
      return
    }
    startElevation = placement.plan.elevation
  }
  pendingStart = target
  lastDrawRaw = null
  const startNodeId = target.kind === 'NODE' ? (target.nodeId ?? null) : null
  const node = startNodeId ? roadStore.getNode(startNodeId) : undefined
  const inherited = node?.connectedSegmentIds.length === 1
    ? roadStore.getSegment(node.connectedSegmentIds[0])?.profile
    : undefined
  pendingProfile = continuedProfile ?? inherited ?? getProfileById(editorStore.activeProfileId)
  pendingAngles = drawAnchorAngles(target.point, startNodeId, target.segmentId, roadStore.segments, roadStore.nodes)
  roadStore.startDrawing(ctx.mode, { ...target.point }, startNodeId, node?.elevation ?? startElevation)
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
  drawPointer = null
  pendingProfile = null
  pendingAngles = []
  pointerDownSample = null
  lastDrawRaw = null
  freehandCapturing.value = false
  freehandPoints.length = 0
  curveEnd.value = null
  roadStore.cancelDrawing()
  clearPreview()
  clearDrawHud()
  clearSnapVisuals()
  document.body.style.cursor = ''
}

/** 把起点连续绘制到已确认的节点 */
function continueFromNode(nodeId: string, profile: CrossSectionProfile): void {
  const node = roadStore.getNode(nodeId)
  if (!node) {
    roadStore.cancelDrawing()
    return
  }
  beginDrawAt({ kind: 'NODE', point: { ...node.position }, nodeId, distancePx: 0 }, profile)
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

// 第二次点击锁定完整吸附目标，确认控制点之前不切分宿主。
const curveEnd = shallowRef<DrawSnapTarget | null>(null)
const curveOverlay = shallowRef<SVGSVGElement | null>(null)
const editableCurve = computed(() => {
  if (editorStore.activeTool !== 'SELECT' || roadStore.selectedSegmentIds.size !== 1) return null
  const segment = roadStore.getSegment([...roadStore.selectedSegmentIds][0])
  return segment?.isCurved && segment.controlPoint ? segment : null
})
const curveEdit = shallowRef<{ source: RoadSegment; point: Point2D; session: HistorySessionId } | null>(null)
const curveGuide = computed(() => {
  const seg = editableCurve.value
  if (seg?.controlPoint) {
    return [seg.centerLine[0], curveEdit.value?.point ?? seg.controlPoint, seg.centerLine[seg.centerLine.length - 1]]
  }
  const ctx = roadStore.drawingContext
  if (ctx.startPoint && ctx.controlPoint && curveEnd.value) {
    return [ctx.startPoint, ctx.controlPoint, curveEnd.value.point]
  }
  return null
})

/** 在同一相机下投影辅助线和拖动手柄，尺寸保持为 CSS 像素。 */
function positionCurveGuide(): void {
  const svg = curveOverlay.value
  const camera = cameraRef.value
  const guide = curveGuide.value
  if (!svg || !camera || !guide) return
  const width = svg.clientWidth, height = svg.clientHeight
  const points = guide.map(p => new THREE.Vector3(p.x, 0, p.y).project(camera))
  svg.style.visibility = points[1].z > 1 ? 'hidden' : 'visible'
  const screen = points.map(p => [(1 + p.x) * width / 2, (1 - p.y) * height / 2])
  svg.querySelector('polyline')?.setAttribute('points', screen.map(p => p.join(',')).join(' '))
  const handle = svg.querySelector('circle')
  handle?.setAttribute('cx', String(screen[1][0]))
  handle?.setAttribute('cy', String(screen[1][1]))
}

function beginCurveEdit(event: PointerEvent): void {
  const source = editableCurve.value
  const session = editorStore.historySessionId
  if (event.button !== 0 || !source?.controlPoint || session === null) return
  curveEdit.value = { source, point: source.controlPoint, session }
}

function previewCurveEdit(raw: Point2D): void {
  const edit = curveEdit.value
  if (!edit) return
  const point = snapPointForDraw(raw, true).point
  curveEdit.value = { ...edit, point }
  const seg = edit.source
  const line = buildQuadraticCenterLine(seg.centerLine[0], point, seg.centerLine[seg.centerLine.length - 1])
  const reason = reshapeWarning(seg, line, roadStore.segments)
  drawHud.value = {
    snapLabel: `控制点 (${point.x.toFixed(1)}, ${point.y.toFixed(1)})`,
    metrics: `长度 ${polylineLength(line).toFixed(1)}m`,
    reason, invalid: !!reason,
  }
  drawPreviewRoad(line[0], line[line.length - 1], seg.profile, line, seg.elevation.startZ)
}

function cancelCurveEdit(): void {
  if (!curveEdit.value) return
  curveEdit.value = null
  clearPreview()
  clearDrawHud()
}

async function commitCurveEdit(): Promise<void> {
  const edit = curveEdit.value
  if (!edit) return
  const { source, point, session } = edit
  const warning = drawHud.value?.reason
  if (warning) editorStore.showNotification({ type: 'warning', message: warning, durationMs: 3000 })
  if (warning || !source.controlPoint || distance(point, source.controlPoint) < 1e-6) {
    cancelCurveEdit()
    return
  }
  const line = buildQuadraticCenterLine(source.centerLine[0], point, source.centerLine[source.centerLine.length - 1])
  try {
    const meshData = await buildRoadMesh(line, source.profile, source.elevation.startZ)
    if (curveEdit.value !== edit || editableCurve.value !== source || !isCurrentHistorySession(session)) return
    await executeHistoryCommand(new UpdateSegmentCommand(source.id, {
      controlPoint: point, centerLine: line, length: polylineLength(line), meshData,
    }), session)
  } catch (err) {
    if (isCurrentHistorySession(session)) editorStore.showNotification({
      type: 'error', message: err instanceof Error ? err.message : '调整曲线失败', durationMs: 3000,
    })
  } finally {
    if (curveEdit.value === edit) cancelCurveEdit()
  }
}

watch(editableCurve, cancelCurveEdit)
const shiftHeld = ref(false)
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
const props = defineProps<{ deletionPreview?: string[] }>()
const emit = defineEmits<{ 'request-delete': [targets: DeleteTargets] }>()
const boxSelectStart = ref<{ x: number; y: number } | null>(null)
const boxSelectEnd = ref<{ x: number; y: number } | null>(null)
const boxTargets = shallowRef<DeleteTargets>({ segmentIds: [], nodeIds: [] })
const boxRoadCount = ref(0)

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
  const editing = curveEdit.value?.source.elevation
  const elevDiff = editing ? editing.endZ - editing.startZ : roadStore.drawingContext.endElevation - roadStore.drawingContext.startElevation
  const slopePct = length > 0.01 ? Math.abs(elevDiff / length * 100) : 0
  const elevationMode: ElevationMode = editing?.mode ?? roadStore.drawingContext.currentElevationMode
  const slopeLimit = SLOPE_LIMITS[elevationMode]
  const slopeOverLimit = slopePct > slopeLimit
  group.name = 'road-preview'
  const surfaceMat = drawHud.value?.invalid || (slopeOverLimit && !editorStore.allowSteepSlope)
    ? previewSurfaceOverLimitMaterial : previewSurfaceMaterial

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

  // 预览与成路共用断面布局，包括非对称人行道和隔离带。
  for (const { offset, kind } of buildMarkingSpecs(profile)) {
    const points = offsetCenterLineLocal(pts, offset)
    const geometry = new THREE.BufferGeometry().setFromPoints(
      points.map(p => new THREE.Vector3(p.x, E + 0.01, p.y)),
    )
    const material = kind === 'YELLOW_SOLID' ? previewCenterLineMaterial
      : kind === 'WHITE_DASHED' ? previewLaneDividerMaterial : previewEdgeMaterial
    const line = new THREE.Line(geometry, material)
    if (kind === 'WHITE_DASHED') line.computeLineDistances()
    group.add(line)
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
  const midPt = pts.length === 2 ? { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 } : pts[midIdx]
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


function recalculateBoundaryForNode(nodeId: string): void {
  const node = roadStore.getNode(nodeId)
  if (!node) {
    roadRenderer.updateIntersectionPolygon(nodeId, [])
    return
  }
  const boundary = recalculateBoundary(nodeId, roadStore.nodes, roadStore.segments)
  // 边界是几何派生数据：不走 updateNode，避免触发全局拓扑重建
  roadStore.updateNodeBoundary(nodeId, boundary)
  roadRenderer.updateIntersectionPolygon(nodeId, boundary, node.elevation)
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
  const placement = target.kind === 'SEGMENT' ? resolveSegmentPlacement(target) : null
  const reason = junctionFull(target) ? JUNCTION_LIMIT_MESSAGE : placement && 'error' in placement ? placement.error : null
  drawHud.value = {
    snapLabel: `吸附：${SNAP_KIND_LABEL[target.kind]}`,
    metrics: `起点高程 ${roadStore.drawingContext.endElevation.toFixed(2)}m`,
    reason,
    invalid: !!reason,
  }
  drawCursor.value = reason ? 'not-allowed' : target.kind === 'NODE' || target.kind === 'SEGMENT' ? 'copy' : 'crosshair'
  updateSnapVisuals(toSnapResult(target, null))
}

/** 预览和提交共用最终路径。控制点只吸附网格，不改变路网连接。 */
interface DrawPath {
  target: DrawSnapTarget
  line: Point2D[]
  control?: Point2D
  guide?: GuideLine
}

function resolveDrawPath(raw: Point2D, start: Point2D): DrawPath {
  if (curveEnd.value) {
    const control = snapPointForDraw(raw, true).point
    const target = curveEnd.value
    return { target, control, line: buildQuadraticCenterLine(start, control, target.point) }
  }
  const target = snapPointForDraw(raw)
  const ctx = roadStore.drawingContext
  if (ctx.mode === 'FREE') {
    const line = freehandPoints.slice(0, -1)
    if (!line.length) line.push(start)
    // 末端吸附后去掉被拖过的短尾，防止路径在节点前折返。
    const radius = Math.max(0.5, distance(raw, target.point))
    while (line.length > 1 && distance(line[line.length - 1], target.point) <= radius) line.pop()
    return { target, line: [...line, target.point] }
  }
  const aligned = shiftHeld.value ? constrainByShift(target, start, ctx.startNodeId) : null
  const end = aligned?.target ?? target
  return { target: end, line: [start, end.point], guide: aligned?.guide }
}

function updateDrawFeedback(path: DrawPath): DrawHudState {
  const ctx = roadStore.drawingContext
  const profile = pendingProfile ?? getProfileById(editorStore.activeProfileId)
  const { target, guide, line, control } = path
  roadStore.updatePreview(target.point, control ?? null, ctx.endElevation)
  updateSnapVisuals(toSnapResult(target, guide ?? null))
  const hud = buildDrawHud(target, profile, line)
  if (control) hud.snapLabel = `控制点 (${control.x.toFixed(1)}, ${control.y.toFixed(1)}) · 终点已锁定`
  if (guide) hud.snapLabel = '约束：' + ({ PARALLEL: '平行', PERPENDICULAR: '垂直', ANGLE: '15° 倍数' })[guide.type]
  drawHud.value = hud
  drawCursor.value = hud.invalid ? 'not-allowed' : 'crosshair'
  drawPreviewRoad(line[0], target.point, profile, line, ctx.startElevation)
  return hud
}

function updateDrawPreview(raw: Point2D, sample = true): void {
  if (pendingStart && submitting === pendingStart) return
  lastDrawRaw = raw
  const ctx = roadStore.drawingContext
  if (!ctx.startPoint || ctx.state === 'IDLE') {
    updateHoverFeedback(snapPointForDraw(raw))
    clearPreview()
    return
  }
  if (ctx.mode === 'FREE') {
    if (!freehandCapturing.value) return
    const last = freehandPoints[freehandPoints.length - 1]
    if (sample && distance(last, raw) >= 0.5) {
      freehandRewound = false
      freehandPoints.push(raw)
    }
  }
  updateDrawFeedback(resolveDrawPath(raw, ctx.startPoint))
}

function beginFreehandCapture(raw: Point2D): void {
  if (pendingStart && submitting === pendingStart) return
  const target = snapPointForDraw(raw)
  // 松开后从另一处起笔时，不把两笔之间的空白连成直线。
  if (pendingStart && (!target.nodeId || pendingStart.nodeId !== target.nodeId)) cancelCurrentSegment()
  if (!pendingStart) beginDrawAt(target)
  const start = roadStore.drawingContext.startPoint
  if (!start) return
  freehandPoints.length = 0
  freehandPoints.push({ ...start })
  freehandRewound = false
  freehandCapturing.value = true
  if (distance(start, raw) >= 0.5) updateDrawPreview(raw)
}

async function finishFreehandCapture(raw: Point2D | null, sessionId: HistorySessionId): Promise<void> {
  const start = roadStore.drawingContext.startPoint
  if (!start || !raw) {
    cancelCurrentSegment()
    return
  }
  // Backspace 回退后，如果鼠标尚未移动，保留已回退的末点。
  if (!freehandRewound) updateDrawPreview(raw)
  freehandCapturing.value = false
  if (freehandPoints.length < 2) {
    cancelCurrentSegment()
    return
  }
  const path = resolveDrawPath(freehandRewound ? freehandPoints[freehandPoints.length - 1] : raw, start)
  freehandPoints.length = 0
  const origin = pendingStart
  await confirmDrawSegment(path, sessionId)
  if (origin && pendingStart === origin && drawHud.value?.invalid) {
    const message = drawHud.value.reason ?? '手绘失败，请重新起笔'
    cancelCurrentSegment()
    editorStore.showNotification({ type: 'warning', message, durationMs: 3000 })
  }
}

async function handleDrawClick(raw: Point2D, sessionId: HistorySessionId): Promise<void> {
  const ctx = roadStore.drawingContext
  if (!ctx.startPoint || ctx.state === 'IDLE') {
    beginDrawAt(snapPointForDraw(raw))
    return
  }
  if (submitting === pendingStart) return
  const path = resolveDrawPath(raw, ctx.startPoint)
  if (ctx.mode === 'CURVE' && !curveEnd.value) {
    if (distance(ctx.startPoint, path.target.point) < 1e-6 || junctionFull(path.target)) {
      updateDrawFeedback(path)
      shakeDrawHud()
      return
    }
    if (path.target.kind === 'SEGMENT' && 'error' in resolveSegmentPlacement(path.target)) {
      updateDrawFeedback(path)
      shakeDrawHud()
      return
    }
    curveEnd.value = path.target
    lastDrawRaw = raw
    updateDrawPreview(raw)
    return
  }
  await confirmDrawSegment(path, sessionId)
}

async function confirmDrawSegment(path: DrawPath, sessionId: HistorySessionId): Promise<void> {
  const ctx = roadStore.drawingContext
  const origin = pendingStart
  if (!ctx.startPoint || !origin || submitting === origin) return
  const { target: finalTarget, line: centerLine, control } = path
  const profile = pendingProfile ?? getProfileById(editorStore.activeProfileId)
  const hud = updateDrawFeedback(path)
  if (hud.invalid) {
    shakeDrawHud()
    return
  }

  const endResolved = materializeDrawNode(finalTarget, ctx.endElevation)
  if (!endResolved.ok) {
    drawHud.value = { snapLabel: hud.snapLabel, metrics: hud.metrics, reason: endResolved.error, invalid: true }
    shakeDrawHud()
    return
  }
  const startResolved = materializeDrawNode(origin, ctx.startElevation)
  if (!startResolved.ok) {
    editorStore.showNotification({ type: 'warning', message: `起点不可用：${startResolved.error}`, durationMs: 2500 })
    cancelCurrentSegment()
    return
  }
  if (startResolved.node.id === endResolved.node.id) {
    drawHud.value = { snapLabel: hud.snapLabel, metrics: hud.metrics, reason: '起点与终点重合', invalid: true }
    shakeDrawHud()
    return
  }

  centerLine[0] = { ...startResolved.node.position }
  centerLine[centerLine.length - 1] = { ...endResolved.node.position }
  const elevation = { startZ: startResolved.node.elevation, endZ: endResolved.node.elevation, mode: ctx.currentElevationMode }
  submitting = origin
  try {
    const meshData = await buildRoadMesh(centerLine, profile, elevation.startZ)
    if (!isCurrentHistorySession(sessionId) || pendingStart !== origin || editorStore.activeTool !== 'ROAD_DRAW') return
    const segment = createSegmentFromPoints({
      id: genId(),
      startNodeId: startResolved.node.id,
      endNodeId: endResolved.node.id,
      centerLine,
      profile,
      elevation,
      isCurved: centerLine.length > 2,
      controlPoint: control,
      meshData,
    })
    const cmd = new DrawRoadCommand(
      segment, startResolved.node, endResolved.node,
      startResolved.created, endResolved.created, startResolved.split, endResolved.split,
    )
    await executeHistoryCommand(cmd, sessionId)
    if (!isCurrentHistorySession(sessionId) || pendingStart !== origin) return
    syncRendererWithStore()
    cancelCurrentSegment()
    playConfirmTone()
    const endId = cmd.getResolvedEndpointNodeIds().end
    if (editorStore.continuousDrawing) continueFromNode(endId, profile)
    else flashNode(endId)
  } catch (err) {
    if (!isCurrentHistorySession(sessionId) || pendingStart !== origin) return
    const message = err instanceof Error ? err.message : '建段失败，请重试'
    drawHud.value = { ...hud, invalid: true, reason: message }
    editorStore.showNotification({ type: 'error', message, durationMs: 3000 })
  } finally {
    if (submitting === origin) submitting = null
  }
}

/** 高程步进：夹紧后刷新预览与 HUD */
function applyElevationDelta(delta: number): void {
  const ctx = roadStore.drawingContext
  // F1/F2/F3 回到该层的默认高程；落笔后起点固定，只移动终点。
  const nextEnd = adjustElevation(delta === 0 ? 0 : ctx.endElevation, ctx.currentElevationMode, delta)
  if (ctx.state === 'IDLE') {
    roadStore.setIdleElevation(nextEnd)
  } else if (ctx.startPoint) {
    if (curveEnd.value && !sameElevation(nextEnd, ctx.endElevation)) {
      // 控制点阶段只锁定平面坐标，换层不能继续引用原层的路段或节点。
      curveEnd.value = { kind: 'FREE', point: curveEnd.value.point, distancePx: 0 }
    }
    roadStore.updatePreview(ctx.previewEndPoint ?? ctx.startPoint, null, nextEnd)
  }
  if (lastDrawRaw && drawPointer) {
    const raw = screenToWorld(drawPointer)
    if (raw) updateDrawPreview(raw, false)
  }
}

function popFreehandPoint(): void {
  if (freehandPoints.length <= 1) return
  freehandPoints.pop()
  freehandRewound = true
  updateDrawPreview(freehandPoints[freehandPoints.length - 1], false)
}

/** 工具切换/失焦：丢弃未确认段，保留工具状态 */
function clearDrawInteraction(): void {
  if (roadStore.drawingContext.state !== 'IDLE' || pendingStart || drawHud.value || pointerDownSample) {
    cancelCurrentSegment()
  }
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
function onPointerLeave(event: Event): void {
  cancelDeleteGesture()
  cancelCurveEdit()
  rightClickStart = null
  if (event.type === 'blur') {
    shiftHeld.value = false
    altHeld.value = false
    ctrlHeld.value = false
  }
  if (editorStore.activeTool === 'ROAD_DRAW') clearDrawInteraction()
}

function onPointerMove(event: MouseEvent): void {
  if (boxSelectStart.value) {
    if (event.buttons & 1) updateDeleteBox(event)
    else cancelDeleteGesture()
    return
  }
  if (rightClickStart &&
      Math.hypot(event.clientX - rightClickStart.x, event.clientY - rightClickStart.y) >= CLICK_MAX_MOVE_PX) {
    rightClickStart = null
  }
  if (pointerDownSample &&
      Math.hypot(event.clientX - pointerDownSample.x, event.clientY - pointerDownSample.y) >= CLICK_MAX_MOVE_PX) {
    pointerDownSample = null
  }
  const world = screenToWorld(event)
  if (!world) return
  if (curveEdit.value && (event.buttons & 1)) {
    previewCurveEdit(world)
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
  if (editorStore.activeTool === 'ROAD_DRAW') {
    if (cameraControls.state.isDragging || cameraControls.state.isOrbiting) return
    updateDrawPreview(world)
    return
  }
  clearSnapVisuals()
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
  roadStore.clearSelection()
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
  if (event.button === 2 && editorStore.activeTool === 'ROAD_DRAW' && rightClickStart) {
    rightClickStart = null
    cancelOrExitDrawing()
    return
  }
  if (event.button !== 0) return
  if (curveEdit.value) {
    void commitCurveEdit()
    return
  }
  // 画路：自由手绘松开确认 / 主模式点击与拖拽判定
  if (editorStore.activeTool === 'ROAD_DRAW') {
    const mode = roadStore.drawingContext.mode
    if (mode === 'FREE' && freehandCapturing.value) {
      const sessionId = editorStore.historySessionId
      if (sessionId !== null) void finishFreehandCapture(screenToWorld(event), sessionId)
      return
    }
    if (mode !== 'FREE' && pointerDownSample) {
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
  if (boxSelectStart.value) {
    if (editorStore.activeTool !== 'BULLDOZER') return cancelDeleteGesture()
    updateDeleteBox(event)
    const picked = boxSelectEnd.value ? null : pickSceneObject(event)
    const targets = picked ? {
      segmentIds: picked.segmentId ? [picked.segmentId] : [],
      nodeIds: picked.nodeId ? [picked.nodeId] : [],
    } : boxTargets.value
    cancelDeleteGesture()
    if (targets.segmentIds.length || targets.nodeIds.length) emit('request-delete', targets)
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

function cancelDeleteGesture(): void {
  if (!boxSelectStart.value) return
  boxSelectStart.value = null
  boxSelectEnd.value = null
  boxTargets.value = { segmentIds: [], nodeIds: [] }
  boxRoadCount.value = 0
  roadRenderer.highlightSegments(new Set())
}

function updateDeleteBox(event: MouseEvent): void {
  const start = boxSelectStart.value
  const camera = cameraRef.value
  const rect = containerRef.value?.getBoundingClientRect()
  if (!start || !camera || !rect) return
  const end = { x: event.clientX, y: event.clientY }
  // 一旦开始拖动，回到起点也不能意外触发单击删除。
  if (!boxSelectEnd.value && Math.hypot(end.x - start.x, end.y - start.y) < CLICK_MAX_MOVE_PX) return
  boxSelectEnd.value = end
  const left = Math.min(start.x, end.x)
  const right = Math.max(start.x, end.x)
  const top = Math.min(start.y, end.y)
  const bottom = Math.max(start.y, end.y)
  const projected = new THREE.Vector3()
  const inside = (point: Point2D, elevation: number) => {
    projected.set(point.x, elevation, point.y).project(camera)
    if (projected.z < -1 || projected.z > 1) return false
    const x = rect.left + (1 + projected.x) * rect.width / 2
    const y = rect.top + (1 - projected.y) * rect.height / 2
    return x >= left && x <= right && y >= top && y <= bottom
  }
  const segmentIds: string[] = []
  const nodeIds: string[] = []
  const highlighted = new Set<string>()
  if (right > left && bottom > top) {
    for (const seg of roadStore.segments.values()) {
      const mid = pointAtArc(seg.centerLine, polylineLength(seg.centerLine) / 2)
      if (inside(mid, (seg.elevation.startZ + seg.elevation.endZ) / 2)) {
        segmentIds.push(seg.id)
        highlighted.add(seg.id)
      }
    }
    for (const node of roadStore.nodes.values()) {
      if (!inside(node.position, node.elevation)) continue
      nodeIds.push(node.id)
      for (const id of node.connectedSegmentIds) highlighted.add(id)
    }
  }
  boxTargets.value = { segmentIds, nodeIds }
  boxRoadCount.value = highlighted.size
  roadRenderer.highlightSegments(highlighted)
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
    if (!isCurrentHistorySession(sessionId) || roadStore.getSegment(segment.id) !== segment ||
      editorStore.activeTool !== 'ROAD_UPGRADE') return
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

const parallelOffset = ref<number | ''>('')
const parallelBusy = ref(false)
const parallelSourceId = computed(() => roadStore.selectedSegmentIds.size === 1
  ? [...roadStore.selectedSegmentIds][0] : undefined)

watch([() => editorStore.activeTool, () => editorStore.activeProfileId], ([tool]) => {
  if (tool === 'PARALLEL_ROAD') parallelOffset.value = getProfileById(editorStore.activeProfileId).totalWidth
})

async function createParallelRoad(sourceId?: string): Promise<void> {
  const sessionId = editorStore.historySessionId
  if (sessionId === null || parallelBusy.value || !sourceId) return
  const source = roadStore.getSegment(sourceId)
  if (!source) return
  const profile = getProfileById(editorStore.activeProfileId)
  const offsetDistance = Number(parallelOffset.value)
  const minimum = (profile.totalWidth + source.profile.totalWidth) / 2
  if (!Number.isFinite(offsetDistance) || Math.abs(offsetDistance) < minimum) {
    editorStore.showNotification({ type: 'warning', message: `避免路面重叠，中心线间距至少 ${minimum}m`, durationMs: 3000 })
    return
  }
  const draft = roadStore.createParallelSegmentDraft({
    sourceSegmentId: sourceId, profile, offsetDistance,
    segmentId: genId(), startNodeId: genId(), endNodeId: genId(),
  })
  if (!draft) return
  parallelBusy.value = true
  try {
    draft.segment.meshData = await buildRoadMesh(draft.segment.centerLine, profile, draft.segment.elevation.startZ)
    if (!isCurrentHistorySession(sessionId) || editorStore.activeTool !== 'PARALLEL_ROAD' ||
        roadStore.getSegment(sourceId) !== source) return
    await executeHistoryCommand(new CreateParallelSegmentCommand(
      draft.segment, draft.startNode, draft.endNode, true, true,
    ), sessionId)
    if (!isCurrentHistorySession(sessionId)) return
    roadStore.selectSegment(draft.segment.id)
    syncRendererWithStore()
  } catch (err) {
    if (isCurrentHistorySession(sessionId)) editorStore.showNotification({
      type: 'error', message: err instanceof Error ? err.message : '平行路生成失败', durationMs: 3000,
    })
  } finally {
    parallelBusy.value = false
  }
}

function getLaneAnchorPositions(segmentId: string): LaneAnchor[] {
  const segment = roadStore.getSegment(segmentId)
  if (!segment) return []
  const points = laneAnchors(segment)
  return roadStore.getLanesBySegment(segmentId).map(lane => ({
    segmentId, laneId: lane.id, laneIndex: lane.index,
    point: points[lane.index], elevation: segment.elevation.startZ,
  }))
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
  // 远景锚点可能不足一个像素。用屏幕距离选最近的中心，避免命中依赖下一帧矩阵。
  let nearest: LaneAnchor | null = null
  let radius = 5
  for (const mesh of laneAnchorMeshes.values()) {
    const point = mesh.position.clone().project(camera)
    if (point.z < -1 || point.z > 1) continue
    const x = rect.left + (1 + point.x) * rect.width / 2
    const y = rect.top + (1 - point.y) * rect.height / 2
    const distance = Math.hypot(x - event.clientX, y - event.clientY)
    if (distance < radius) {
      radius = distance
      nearest = mesh.userData.laneAnchor
    }
  }
  return nearest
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
    id: `lc_${genId()}`,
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
  if (event.button === 2 && editorStore.activeTool === 'ROAD_DRAW') {
    rightClickStart = { x: event.clientX, y: event.clientY }
    return
  }
  if (event.button !== 0) return
  const sessionId = editorStore.historySessionId
  if (sessionId === null) return
  const world = screenToWorld(event)
  if (!world) return
  if (editorStore.activeTool === 'ROAD_DRAW') {
    const mode = roadStore.drawingContext.mode
    if (mode === 'FREE') {
      if (event.shiftKey) return
      beginFreehandCapture(world)
    } else {
      // 主模式：按下只记录采样点，由 pointerup 判定点击/拖拽
      pointerDownSample = { x: event.clientX, y: event.clientY, time: performance.now() }
    }
    return
  }
  if (editorStore.activeTool === 'SELECT') handleSelect(event)
  else if (editorStore.activeTool === 'ROAD_UPGRADE') await handleRoadUpgrade(event, sessionId)
  else if (editorStore.activeTool === 'PARALLEL_ROAD') await createParallelRoad(pickSceneObject(event)?.segmentId)
  else if (editorStore.activeTool === 'BULLDOZER') {
    cancelDeleteGesture()
    boxSelectStart.value = { x: event.clientX, y: event.clientY }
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
  // 路口铺面与 store 的 polygonVertices 对齐：撤销/删除后节点可能已不存在或边界为空
  for (const id of Array.from(roadRenderer.intersectionMeshes.keys())) {
    const node = roadStore.nodes.get(id)
    if (!node || node.polygonVertices.length < 3) roadRenderer.updateIntersectionPolygon(id, [])
  }
  for (const node of roadStore.nodes.values()) {
    if (node.polygonVertices.length >= 3) {
      roadRenderer.updateIntersectionPolygon(node.id, node.polygonVertices, node.elevation)
    }
  }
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
      if (roadStore.getSegment(seg.id) !== seg) continue
      roadStore.updateSegment(seg.id, { meshData })
      // 统一走 addSegment：重建 mesh 时同步 UV 平铺与默认车道标线
      const updated = roadStore.getSegment(seg.id)
      if (updated) roadRenderer.addSegment(updated)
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
  cancelCurveEdit()
  if (editorStore.activeTool === 'ROAD_DRAW') return
  roadStore.cancelDrawing()
  curveEnd.value = null
  clearPreview()
  clearLaneConnectorState()
  clearMeasureState()
  clearNodeAdjustState()
  cancelDeleteGesture()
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
  return (tag === 'INPUT' && (target as HTMLInputElement).type !== 'checkbox') ||
    tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

function cancelOrExitDrawing(): void {
  const idle = roadStore.drawingContext.state === 'IDLE' && !freehandCapturing.value
  clearDrawInteraction()
  if (idle) editorStore.setActiveTool('SELECT')
}

function onKeyDown(event: KeyboardEvent): void {
  if (isEditableTarget(event)) return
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
    if (curveEdit.value) {
      cancelCurveEdit()
      return
    }
    // 画路：先取消未确认段（回 Hover），再次 Esc 退出工具
    if (editorStore.activeTool === 'ROAD_DRAW') {
      cancelOrExitDrawing()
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
    curveEnd.value = null
    clearPreview()
    clearLaneConnectorState()
    clearMeasureState()
    arrowPickerVisible.value = false
    trPickerVisible.value = false
    cancelDeleteGesture()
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
  } else if (event.key.toLowerCase() === 'c' && !event.ctrlKey && !event.metaKey && editorStore.activeTool === 'ROAD_DRAW') {
    event.preventDefault()
    const nextMode: Record<DrawingMode, DrawingMode> = { STRAIGHT: 'CURVE', CURVE: 'FREE', FREE: 'STRAIGHT' }
    roadStore.setDrawingMode(nextMode[roadStore.drawingContext.mode])
  } else if (event.key === 'Backspace' && editorStore.activeTool === 'ROAD_DRAW') {
    // 画路：Backspace 仅用于自由手绘回退临时控制点
    event.preventDefault()
    if (freehandCapturing.value) popFreehandPoint()
    return
  } else if ((event.key === 'Delete' || event.key === 'Backspace') && !isEditableTarget(event)) {
    event.preventDefault()
    if (event.repeat || boxSelectStart.value) return
    emit('request-delete', {
      segmentIds: [...roadStore.selectedSegmentIds], nodeIds: [...roadStore.selectedNodeIds],
    })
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
    if (event.key.toLowerCase() === 'q' && editorStore.activeTool === 'ROAD_DRAW') {
      event.preventDefault()
      if (!event.repeat) editorStore.toggleContinuousDrawing()
      return
    }
    const toolKey = TOOL_KEY_MAP[event.key.toLowerCase()]
    if (toolKey) {
      event.preventDefault()
      // Toggle: pressing the same shortcut again returns to SELECT
      if (editorStore.activeTool === toolKey) {
        editorStore.setActiveTool('SELECT')
      } else {
        editorStore.setActiveTool(toolKey)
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
    if (editorStore.activeTool === 'LANE_CONNECTOR' || editorStore.activeTool === 'LANE_ARROW') {
      selectedLaneAnchor.value = null
      updateLaneAnchorMeshes()
    }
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

watch(() => editorStore.showGrid, visible => groundGrid.setVisible(visible))
watch(() => editorStore.activeTool, cancelDeleteGesture)
watch(() => props.deletionPreview, ids => roadRenderer.highlightSegments(new Set(ids)))
watch(() => roadStore.drawingContext.mode, clearDrawInteraction)
watch(
  [shiftHeld, altHeld, ctrlHeld, () => editorStore.snapToGrid, () => editorStore.snapToRoad, () => editorStore.gridSize],
  () => {
    if (editorStore.activeTool === 'ROAD_DRAW' && lastDrawRaw) {
      updateDrawPreview(lastDrawRaw, false)
    }
  },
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
      vehicleRenderer.clear()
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

// 断面草稿只替换渲染网格。关闭、切换工具或拒绝提交时恢复当前 Store 中的路面。
watch(
  () => {
    if (!csEditor.previewDirty || !csEditor.profile || editorStore.activeTool !== 'SELECT' ||
      !editorStore.panelState.leftPanelOpen || roadStore.selectedSegmentIds.size !== 1) return
    const segment = roadStore.getSegment([...roadStore.selectedSegmentIds][0])
    if (!segment) return
    return { segment, profile: csEditor.profile, version: roadStore.topologyVersion }
  },
  (draft, previous) => {
    if (previous && previous.segment.id !== draft?.segment.id) {
      const original = roadStore.getSegment(previous.segment.id)
      if (original) roadRenderer.addSegment(original)
    }
    if (draft) roadRenderer.addSegment({ ...draft.segment, profile: draft.profile, meshData: undefined })
  },
  { flush: 'post' },
)

onMounted(() => {
  // renderer.state.value is already set by the composable's own onMounted
  vehicleRenderer.init()
  groundGrid.init()
  groundGrid.setVisible(editorStore.showGrid)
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
  containerRef.value?.addEventListener('pointercancel', cancelDeleteGesture)
  // 滚轮调整高程：捕获阶段拦截，避免相机缩放抢先处理
  containerRef.value?.addEventListener('wheel', onWheel, { capture: true, passive: false })
  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('keyup', onKeyUp)
  window.addEventListener('blur', onPointerLeave)
  storeEventBus.on('scene:mesh-rebuild-needed', onMeshRebuildNeeded)
  syncRendererWithStore()
  renderer.startRenderLoop(() => {
    positionCurveGuide()
    if (simStore.state === 'RUNNING') {
      if (!simTickInFlight) {
        simTickInFlight = true
        void simStore.tick().catch((error: unknown) => {
          editorStore.setError(error instanceof Error ? '仿真暂停：' + error.message : '仿真计算失败，已暂停')
        }).finally(() => {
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
  cancelCurveEdit()
  containerRef.value?.removeEventListener('pointermove', onPointerMove)
  containerRef.value?.removeEventListener('pointerdown', onPointerDown)
  containerRef.value?.removeEventListener('pointerup', onPointerUp)
  containerRef.value?.removeEventListener('contextmenu', onContextMenu)
  containerRef.value?.removeEventListener('pointerleave', onPointerLeave)
  containerRef.value?.removeEventListener('pointercancel', cancelDeleteGesture)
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
.curve-guide {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  z-index: 8;
}
.curve-handle {
  pointer-events: all;
  cursor: grab;
  touch-action: none;
}
.curve-handle:hover { fill: #009ee0; }
.curve-handle:active { cursor: grabbing; }
.parallel-offset {
  position: absolute;
  top: 54px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 10;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 12px;
  border: 1px solid #425570;
  border-radius: 8px;
  background: #18202e;
  color: #e1eaf6;
  font-size: 13px;
  white-space: nowrap;
}
.parallel-offset input, .parallel-offset button {
  padding: 5px 8px;
  border: 1px solid #516584;
  border-radius: 4px;
  background: #101721;
  color: inherit;
}
.parallel-offset input { width: 76px; }
.parallel-offset button { cursor: pointer; background: #215f9f; }
.parallel-offset button:disabled { opacity: 0.5; cursor: default; }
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
