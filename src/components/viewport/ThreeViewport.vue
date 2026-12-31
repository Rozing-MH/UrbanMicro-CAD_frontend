<template>
  <div ref="containerRef" class="three-viewport" :style="{ cursor: drawCursorStyle }">
    <TrafficLabels v-if="editorStore.flowMarkers.length || liveCounts || metricLabels"
      ref="trafficLabels" :counts="liveCounts" :metrics="metricLabels" />
    <div v-if="hint" class="viewport-hint">{{ hint }}</div>
    <SignalMap v-if="mapSignal" :key="mapSignal.light.id" ref="signalMap" :light="mapSignal.light"
      :node="mapSignal.node" :anchor="anchorAt" @focus="focusJunction({nodeId:mapSignal.node.id})" />
    <EnvironmentBrush v-if="editorStore.activeTool==='ENVIRONMENT' && editorStore.showNeighborhood"
      ref="environmentBrush" :ground="groundGrid" :bayi="hasBayiRiver(roadStore.segments)" />
    <div v-if="editorStore.activeTool === 'ROAD_EDIT'" class="parallel-offset marking-brush"
      role="group" aria-label="道路编辑" @pointerdown.stop @pointerup.stop @pointermove.stop @mousedown.stop @wheel.stop>
      <button type="button" :aria-pressed="!editMode" @click="editMode=null">移动与调弯</button>
      <button type="button" :aria-pressed="addingNode" @click="editMode='insert'">添加节点</button>
      <template v-for="(label,id) in roadModes" :key="id">
        <span v-if="id==='line' || id==='loop'" class="brush-separator"></span>
        <button type="button" :aria-pressed="editMode===id" @click="editMode=id">{{ label }}</button>
      </template>
      <span v-if="addingNode && splitHint">{{ splitHint }}</span>
      <div v-if="roadTool" class="tool-actions">
        <template v-if="roadTool==='loop'">
          <button type="button" :aria-pressed="!toolFoldback" @click="toolFoldback=false">圆弧回路</button>
          <button type="button" :aria-pressed="toolFoldback" @click="toolFoldback=true">U 型 / 折返</button>
        </template>
        <template v-if="roadTool==='line' || roadTool==='slope' || roadTool==='circle'">
          <button type="button" :aria-pressed="!toolManual" @click="toolManual=false">{{ roadTool==='circle'?'一键选环':'两点选路' }}</button>
          <button type="button" :aria-pressed="toolManual" @click="toolManual=true">逐点选择</button>
          <button v-if="toolRings.length>1" type="button" @click="toolRingIndex=(toolRingIndex+1)%toolRings.length">
            切换环路 {{ toolRingIndex+1 }}/{{ toolRings.length }}
          </button>
        </template>
        <span>已选 {{ toolSelected.length }}<template v-if="toolRings.length"> 点 · {{ toolSelected.length }} 段</template></span>
        <label v-if="toolParameter">{{ toolParameter }}
          <input v-model.number="toolSize" type="number" :placeholder="roadTools.sizeHint.value" min="0.1" step="0.1"
            :aria-label="toolParameter+' (m)'" @keydown.enter.prevent.stop="applyTool(); blurHeight($event)"
            @keydown.esc.stop="editMode=null"> m
        </label>
        <span v-if="toolDraft" class="tool-result" :class="{invalid:toolDraft.error}" role="status">
          {{ toolDraft.error || toolDraft.plan?.detail }}
        </span>
        <button type="button" :disabled="!toolPicks.length" title="右键退回上一个选点" @click="toolPicks.pop()">退一步</button>
        <button type="button" :disabled="!toolPicks.length" @click="roadTools.reset">清空</button>
        <button type="button" class="tool-apply" title="Enter 应用预览" :disabled="!toolDraft?.plan || toolPending" @click="applyTool">应用</button>
      </div>
    </div>
    <svg v-if="roadTool && toolPicks.length" class="tool-preview" aria-hidden="true">
      <polyline v-for="(line,i) in toolOverlay.lines" :key="i" :points="line.points" :class="{branch:line.branch}" />
      <g v-if="toolOverlay.ring" class="ring-guide">
        <line :x1="toolOverlay.ring.center.x" :y1="toolOverlay.ring.center.y"
          :x2="toolOverlay.ring.handle.x" :y2="toolOverlay.ring.handle.y" />
        <circle :cx="toolOverlay.ring.center.x" :cy="toolOverlay.ring.center.y" r="3" />
        <circle class="radius-handle" :cx="toolOverlay.ring.handle.x" :cy="toolOverlay.ring.handle.y" r="8"
          @pointerdown.stop.prevent="captureRadius" @pointermove.stop="roadTools.dragRadius"
          @pointerup.stop @mousedown.stop><title>拖动调整弯道半径</title></circle>
      </g>
      <g v-for="(p,i) in toolOverlay.dots" :key="i" :transform="'translate('+p.x+' '+p.y+')'">
        <rect :x="roadTool==='slope'?-34:-11" y="-11" :width="roadTool==='slope'?68:22" height="22" rx="11" />
        <text y="4" text-anchor="middle">{{ p.label }}</text>
      </g>
    </svg>
    <div v-if="editorStore.activeTool === 'ROAD_DRAW'" class="parallel-offset draw-heights"
      role="group" aria-label="画路高程" @pointerdown.stop @pointerup.stop @pointermove.stop @mousedown.stop @wheel.stop>
      <label>起点高程 <input type="number" step="0.1" aria-label="起点高程 (m)"
        :value="drawContext.state==='IDLE' ? drawContext.endElevation : drawContext.startElevation"
        :disabled="startAttached" @change="setDrawHeight($event,true)" @keydown.enter.prevent="blurHeight" /> m</label>
      <label>终点高程 <input type="number" step="0.1" aria-label="终点高程 (m)"
        :value="curveEnd?.elevation ?? drawContext.endElevation" :disabled="drawContext.state==='IDLE'"
        @change="setDrawHeight($event,false)" @keydown.enter.prevent="blurHeight" /> m</label>
      <button v-if="startAttached" type="button" @click="detachDrawStart"
        title="起点当前随路。改高后独立成层，不移动已有道路">独立调整起点</button>
      <span v-else-if="drawContext.state==='IDLE'">落笔前设置起点</span>
    </div>
    <div v-if="editorStore.activeTool === 'LANE_RESTRICTION'" class="parallel-offset marking-brush"
      role="group" aria-label="标线画笔" @pointerdown.stop @pointerup.stop @pointermove.stop @mousedown.stop @wheel.stop>
      <button type="button" :aria-pressed="brushMode==='range'" @click="brushMode='range'">两点</button>
      <button type="button" :aria-pressed="wholeDivider" title="覆盖整段及已有分段标线" @click="brushMode='whole'">整段</button>
      <button type="button" :aria-pressed="brushMode==='junction'" @click="brushMode='junction'">路口</button>
      <span class="brush-separator"></span>
      <template v-if="brushMode==='junction'">
        <button v-for="(label,tool) in junctionTools" :key="tool" type="button"
          :aria-pressed="junctionTool===tool" @click="junctionTool=tool">{{ label }}</button>
        <template v-if="junctionTool!=='erase' && junctionTool!=='toggle'">
          <span class="brush-separator"></span>
          <button type="button" :aria-pressed="lineType==='DASHED_WHITE'" @click="lineType='DASHED_WHITE'">白虚线</button>
          <button type="button" :aria-pressed="lineType==='SOLID_WHITE'" @click="lineType='SOLID_WHITE'">白实线</button>
        </template>
      </template>
      <template v-else>
        <button v-for="brush in markingBrushes" :key="brush.type" type="button"
          :aria-pressed="brush.type===markingBrush" @click="markingBrush=brush.type">
          {{ brush.label }}
        </button>
      </template>
    </div>
    <LaneRuleSigns v-if="editableCurve && !curveEdit && signSections.length >= 2"
      ref="laneSigns" :segment="editableCurve" :sections="signSections" />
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
    <aside v-if="scale || evaluationStore.evalMode === 'LOS' || evaluationStore.flightLineVisible"
           class="viewport-legend" @pointerdown.stop @pointerup.stop @wheel.stop>
      <div v-if="evaluationStore.flightLineVisible" class="flight-key">
        <label>在途路线 · {{ visibleFlights.length }} 辆
          <select v-model="flightType" aria-label="飞线车型">
            <option value="">全部车型</option>
            <option v-for="(name, type) in vehicleLabels" :key="type" :value="type">{{ name }}</option>
          </select>
        </label>
        <div>{{ simStore.currentTime.toFixed(1) }} s · {{ flightScope }} · 实线已行 / 虚线计划</div>
        <div class="type-key">
          <span v-for="(name, type) in vehicleLabels" :key="type" :style="{ color: '#' + VEHICLE_COLORS[type].toString(16) }">{{ name }}</span>
        </div>
        <small>点选路段或节点筛选，点空白看全网</small>
      </div>
      <template v-if="evaluationStore.evalMode !== 'NONE'">
        <div class="legend-title">{{ metricTitle }}</div>
        <template v-if="scale">
          <div class="legend-bar" :style="{ background: 'linear-gradient(to right, ' + scale.colors.join(',') + ')' }"></div>
          <div v-if="delayLayer && evaluationStore.estimateBySpeed" class="legend-labels"><span>0%</span><span>50%</span><span>100%</span></div>
          <div v-else class="legend-labels"><span>{{ scaleMin }}</span><span>{{ (scale.max+scaleMin)/2 }}</span><span>≥{{ scale.max }}</span></div>
        </template>
        <div v-else class="legend-los">
          <div v-for="(color, grade) in LOS_COLORS" :key="grade" class="grade-column">
            <span class="los-cell" :style="{ background: color }" :data-grade="grade">{{ grade }}</span>
            <span v-if="gradeCounts" class="grade-count">{{ gradeCounts[grade] }} 段</span>
          </div>
        </div>
        <template v-if="liveCounts">
          <small>{{ simStore.currentTime.toFixed(1) }} s · 全网 {{ simStore.vehicleCount }} 辆 · 空路段不着色</small>
          <small v-if="roadStore.selectedSegmentIds.size">所选路段共 {{ selectedCount }} 辆</small>
          <small v-else>点选路段查看车数</small>
        </template>
        <template v-else>
          <small>每 {{ METRIC_WINDOW_SECONDS }} 秒统计 · {{ windowLabel }} · 无样本保留原路面</small>
          <template v-if="delayLayer">
            <template v-if="evaluationStore.estimateBySpeed">
              <small>按车道速度比评估 · 含起步影响</small>
              <small v-if="selectedEstimate">第 {{ selectedEstimate.laneNumber }} 道 · 速度比 {{ (selectedEstimate.speedRatio*100).toFixed(1) }}% · {{ delayText(selectedEstimate.delay) }}{{ selectedEstimate.delay === Infinity ? '' : ' 秒/车' }}</small>
              <small v-if="scale">颜色为时间损失占比，标注为秒/车</small>
              <small v-else>速度比超过 80%、67%、50%、40%、30% 分别为 A–E，其余为 F</small>
            </template>
            <small v-else-if="evaluationStore.evalMode === 'LOS'">A–E 上限依次为 10、20、35、55、80 秒/车</small>
            <small v-if="!simStore.stats.windowEnd">运行仿真满 {{ METRIC_WINDOW_SECONDS }} 秒后显示</small>
            <small v-else-if="!metricLabels?.size && !evaluationStore.results.size">
              {{ evaluationStore.estimateBySpeed ? '本时段没有车辆行驶' : '本时段无车辆通过信控路口' }}
            </small>
            <button v-if="evaluationStore.hasSignals" class="delay-scope" @click="evaluationStore.toggleDelayScope">
              {{ evaluationStore.estimateBySpeed ? '查看信控进口' : '查看全部路段（含匝道）' }}
            </button>
          </template>
          <small v-if="['VOLUME','CONGESTION'].includes(evaluationStore.evalMode)">按通过量统计。查看排队车辆请切换到「实时车数」。</small>
        </template>
      </template>
    </aside>
    <LaneArrowPicker
      :visible="arrowPickerVisible"
      :position="arrowPickerPosition"
      :lane-id="arrowPickerLaneId"
      :node-id="arrowPickerNodeId"
      :current-directions="arrowPickerDirections"
      :manual="arrowPickerManual"
      :lane-label="arrowPickerLabel"
      @apply="onArrowPickerApply"
      @cancel="onArrowPickerCancel"
    />
    <Teleport to="body">
      <div v-if="trPickerVisible" class="tr-picker" :style="{ left: trPickerPosition.x + 'px', top: trPickerPosition.y + 'px' }">
        <div class="tr-picker-title">转向限制</div>
        <div class="tr-picker-row">
          <label>来向路段</label>
          <select v-model="trPickerFromSegId" @change="chooseDestination">
            <option v-for="s in trSources" :key="s.id" :value="s.id">{{ s.label }}</option>
          </select>
        </div>
        <div class="tr-picker-row">
          <label>去向路段</label>
          <select v-model="trPickerToSegId" @change="chooseRestriction">
            <option v-for="s in trTargets" :key="s.id" :value="s.id">{{ s.label }}</option>
          </select>
        </div>
        <div class="tr-picker-row">
          <label>限制类型</label>
          <select v-model="trPickerRestriction">
            <option v-for="opt in restrictionOpts" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
        </div>
        <div class="tr-picker-actions">
          <button :disabled="!trPickerToSegId" @click="onTurnRestrictionApply">确认</button>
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
import { useRoadRenderer } from '@/composables/useRoadRenderer'
import { useNeighborhood } from '@/composables/useNeighborhood'
import EnvironmentBrush from './EnvironmentBrush.vue'
import { useProjectStore } from '@/stores/projectStore'
import { rasterize } from '@/services/environmentRaster'
import { hasBayiRiver } from '@/services/bayiRiver'
import { VEHICLE_COLORS, useVehicleRenderer, type VehicleLane } from '@/composables/useVehicleRenderer'
import { useCameraControls } from '@/composables/useCameraControls'
import { useGizmoControls } from '@/composables/useGizmoControls'
import { useNodeAdjustmentStore } from '@/stores/nodeAdjustmentStore'
import { connectorGuide, lanePort } from '@/services/connectorGuide'
import { checkRampFit, clippedSections, junctionLayout, junctionSurface, junctionHandles, matchesLayout, travelSections } from '@/services/junctionGeometry'
import { heatColor, heatScales, useHeatmap } from '@/composables/useHeatmap'
import { delayText, type MapMetric } from '@/services/segmentDelay'
import { useFlightLines } from '@/composables/useFlightLines'
import { LOS_COLORS } from '@/types/evaluation'
import { METRIC_WINDOW_SECONDS } from '@/types/simulation'
import { defaultRestriction, markingRule, vehicleLabels } from '@/services/laneRestrictions'
import { countBySegment, filterFlights } from '@/services/flightLineService'
import TrafficLabels from './TrafficLabels.vue'
import LaneRuleSigns from './LaneRuleSigns.vue'
import SignalMap from './SignalMap.vue'
import { previewStep } from '@/composables/useSignalEditing'
import { useLOSBadges } from '@/composables/useLOSBadges'
import { useGroundGrid } from '@/composables/useGroundGrid'
import { useDecalRenderer } from '@/composables/useDecalRenderer'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { SetJunctionMarkingsCommand } from '@/commands/SetJunctionMarkingsCommand'
import { autoTurn, junctionLineGeometry, nearestJunctionLine, nearestTurnAnchor, turnTargets, type TurnAnchor } from '@/utils/junctionLines'
import type { JunctionLine } from '@/types/road-network'
import { useEditorStateStore, type ToolMode } from '@/stores/editorStateStore'
import { useSimulationStore } from '@/stores/simulationStore'
import { useEvaluationStore } from '@/stores/evaluationStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { useCrossSectionEditorStore } from '@/stores/crossSectionEditorStore'
import { storeEventBus } from '@/stores/storeEventBus'
import { historyStack, type HistorySessionId } from '@/commands/HistoryStack'
import { InsertRoadNodeCommand } from '@/commands/InsertRoadNodeCommand'
import { roadModes } from '@/commands/RoadToolCommand'
import { useRoadTools } from '@/composables/useRoadTools'
import {
  DrawRoadCommand,
  UpdateSegmentCommand,
  SetNodeControlModeCommand,
  CreateParallelSegmentCommand,
  MoveNodeCommand,
  AdjustNodeCommand,
  SetLaneArrowCommand,
  SetLaneRestrictionCommand,
  SetLaneConnectorCommand,
  RemoveLaneConnectorCommand,
  SetTurnRestrictionCommand,
  UpgradeSegmentCommand,
  type SegmentSplitPlacement,
} from '@/commands/roadCommands'
import type { DeleteTargets } from '@/commands/deleteRoadCommand'
import { pointAtArc, projectTOnSegment } from '@/services/polylineGeometry'
import { dividerBounds, editDivider } from '@/services/dividerRanges'
import { interval, junctionHeight } from '@/utils/junctionMarkings'
import { buildSegmentGeometry, createSegmentFromPoints } from '@/utils/roadGeometry'
import { connectorNode, turnAt, turnBan, turnLabel } from '@/services/laneMovements'
import { approachPlan, getProfileById, laneLayout, isRampProfile } from '@/utils/roadProfiles'
import { buildMarkingSpecs } from '@/utils/roadMarkings'
import { buildQuadraticCenterLine } from '@/adapters/BezierJsAdapter'
import { bendHandle, bendRoad } from '@/services/roadBend'
import {
  snapAngle, drawAnchorAngles, smallestJunctionAngle,
  type SnapResult, type GuideLine,
} from '@/services/snapService'
import { legacyBoundary, sectionBoundary, planSegmentNode, reshapeWarning, straightJunctionPreview } from '@/services/topologyHealingService'
import { triangulateRibbon } from '@/adapters/DelaunayTriangulator'
import { sameElevation, roadSections, cutAt, type RoadSection } from '@/services/roadElevation'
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
  rampElevationMode,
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
import type { Lane, LaneConnector, Point2D, RoadSegment, RoadNode, CrossSectionProfile, ElevationProfile, TurnDirection, ElevationMode, DrawingMode, AngleAnnotation } from '@/types'
import { SLOPE_LIMITS } from '@/types/road-network'
import { calculateAngleAnnotation, segmentDirectionAtNode } from '@/services/angleAnnotationService'
import { MeasurementCommand } from '@/commands/MeasurementCommand'
import type { MeasurementResult } from '@/commands/MeasurementCommand'
import type { LaneRestriction, TurnRestriction as TurnRestrictionType } from '@/types/traffic-rule'


const containerRef = ref<HTMLDivElement | null>(null)
const roadStore = useRoadNetworkStore()
const drawContext = computed(() => roadStore.drawingContext)
const startAttached = ref(false)
let fixedDrawHeight = false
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
const markingOverrides = computed(() => {
  const bySegment = new Map<string, Map<number,LaneRestriction>>()
  for (const [id,rule] of trafficRuleStore.laneRestrictions) {
    const lane = roadStore.lanes.get(id)
    if (!lane) continue
    const indices = bySegment.get(lane.segmentId) ?? new Map<number,LaneRestriction>()
    indices.set(lane.index,rule)
    bySegment.set(lane.segmentId, indices)
  }
  return bySegment
})
const roadRenderer = useRoadRenderer(sceneRef, id => markingOverrides.value.get(id),
  (node, segment) => trafficRuleStore.crossings.get(node)?.has(segment) ?? false,
  node => roadStore.getNode(node)?.controlMode==='TRAFFIC_LIGHT')
watch(() => trafficRuleStore.crossings, (current, previous) => {
  for (const id of new Set([...current.keys(), ...previous.keys()])) {
    const node = roadStore.nodes.get(id)
    if (node?.controlMode === 'TRAFFIC_LIGHT') {
      roadRenderer.updateJunctionDetails(node, roadStore.segments)
      for (const segmentId of node.connectedSegmentIds) {
        const seg = roadStore.getSegment(segmentId)
        if (seg) roadRenderer.refreshMarkings(seg)
      }
    }
  }
})
watch(markingOverrides, (current, previous) => {
  const ends = new Set<string>()
  for (const id of new Set([...current.keys(), ...previous.keys()])) {
    const before = previous.get(id), after = current.get(id)
    if (before && after && before.size === after.size && [...before].every(([i,type]) => after.get(i)===type)) continue
    const seg = roadStore.getSegment(id)
    if (!seg) continue
    roadRenderer.refreshMarkings(seg)
    ends.add(seg.startNodeId)
    ends.add(seg.endNodeId)
  }
  for (const id of ends) {
    const node = roadStore.nodes.get(id)
    if (node) roadRenderer.updateJunctionDetails(node,roadStore.segments)
  }
})
const decalRenderer = useDecalRenderer(sceneRef, roadRenderer.segmentMeshes, roadRenderer.getSections)
const vehicleRenderer = useVehicleRenderer(sceneRef)
watch(() => simStore.runtime.specs, specs => vehicleRenderer.init(specs))
// 仅在路网改变时重建断面和车道索引，仿真帧复用。
const vehiclePaths = computed(() => {
  const paths = new Map<string, VehicleLane>()
  const bySegment = new Map<string, { sections: ReturnType<typeof roadSections>; centers: number[] }>()
  for (const lane of roadStore.lanes.values()) {
    let path = bySegment.get(lane.segmentId)
    if (!path) {
      const segment = roadStore.getSegment(lane.segmentId)
      if (!segment) continue
      path = {
        sections: travelSections(segment,roadRenderer.layouts),
        centers: laneLayout(segment.profile).centers,
      }
      bySegment.set(segment.id, path)
    }
    paths.set(lane.id, { sections: path.sections, offset: path.centers[lane.index] ?? 0, reverse: lane.direction === 'BACKWARD' })
  }
  return { paths, ids: Array.from(roadStore.lanes.keys()) }
})
const modeLabel: Record<ElevationMode, string> = { GROUND: '地面', BRIDGE: '高架', TUNNEL: '隧道', ANARCHY: '例外' }
let previousMode: ElevationMode = 'GROUND'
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
const neighborhood = useNeighborhood(sceneRef)
const environmentBrush = ref<InstanceType<typeof EnvironmentBrush> | null>(null)
const project = useProjectStore()
const terrain = computed(()=>{
  const layer = project.environment
  return editorStore.showNeighborhood ? rasterize(layer.spans,layer) : undefined
})
function scheduleNeighborhood() {
  const layer = project.environment
  groundGrid.setRiver(editorStore.showNeighborhood && layer.autoRiver && hasBayiRiver(roadStore.segments))
  neighborhood.schedule(roadStore.nodes,roadStore.segments,editorStore.showNeighborhood,layer,terrain.value)
}
watch(terrain,map=>groundGrid.setMask('terrain',map))
watch([() => roadStore.topologyVersion, () => editorStore.showNeighborhood, () => project.environment],scheduleNeighborhood)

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

const roadTools=useRoadTools(cameraRef,containerRef,genId)
function captureRadius(event:PointerEvent) {
  if (event.button===0) (event.currentTarget as SVGCircleElement).setPointerCapture(event.pointerId)
}
const {mode:editMode,tool:roadTool,picks:toolPicks,selected:toolSelected,manual:toolManual,parameter:toolParameter,size:toolSize,
  draft:toolDraft,overlay:toolOverlay,apply:applyTool,pending:toolPending,rings:toolRings,ringIndex:toolRingIndex,
  foldback:toolFoldback}=roadTools
const addingNode = computed(()=>editMode.value==='insert')
const splitHint = ref('')
const hint = computed(() => {
  switch (editorStore.activeTool) {
    case 'ENVIRONMENT': return editorStore.showNeighborhood
      ? '单击放置 · 拖动续画 · Alt 单击选区 · Esc 取消 · Shift 拖动平移'
      : '请勾选“街区背景”继续绘制'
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
    case 'ROAD_EDIT':
      if (roadTool.value) return roadTools.hint.value
      if (addingNode.value) return '点击路面添加节点 · 两侧各需 5 m · Esc 返回移动与调弯'
      return editableCurve.value ? '拖动蓝色控制点调整弧度 · 松开确认 · Esc 取消' : '选路段调弯 · 拖动节点调整位置'
    case 'NODE_ADJUST': return 'W 平移 · E 旋转 · R 缩放 · 橙点调拐角 · 蓝色手柄调切线，Shift 拖动调高度 · Esc 取消'
    case 'TRAFFIC_LIGHT': return simStore.state!=='IDLE' ? '停止仿真后可编辑信号灯' :
      mapSignal.value ? '' : '点击交叉口或信号灯，在图上配置放行车道'
    case 'LANE_CONNECTOR': return selectedLaneAnchor.value ? '点绿色出口手动连接，重复连接恢复自动，红线表示冲突' : '青线自动衔接 · 黄线手动连接 · 点击或拖动蓝色进口锚点连接车道'
    case 'LANE_ARROW': return '点击车道锚点设置转向箭头'
    case 'LANE_RESTRICTION':
      if (brushMode.value==='junction') {
        if (junctionTool.value==='toggle') return '点击路口隐藏或恢复自动直行辅助线 · 保留手绘线'
        if (junctionTool.value==='erase') return '点击高亮的手绘标线擦除 · Ctrl+Z 撤销'
        if (junctionTool.value==='curve') return lineDraft.value
          ? '点击同一路口另一条路的分界线 · 自动成弯 · Esc 取消'
          : '点击路口附近的车道分界线吸附起点 · 无分界线可选手调曲线'
        if (lineDraft.value?.end) return '3 / 3 · 移动控制点调整转向弧度 · 点击完成 · Esc 取消'
        if (lineDraft.value) return '在同一路口点击终点 · Esc 取消'
        return junctionTool.value==='manual' ? '在路口依次点起点、终点、控制点' : '点击路口铺面设置起点'
      }
      if (wholeDivider.value) return '点击分界线覆盖整段 · 白虚线在信控进口自动转实 · Esc 退出'
      if (!dividerStart.value) return '点击同向分界线选起点 · 贴停止线画实线可调整进口长度 · Esc 退出'
      return (dividerLength.value ? dividerLength.value.toFixed(1)+' m · ' : '')+'在同一分界线上选终点 · Esc 取消本笔'
    case 'TURN_RESTRICTION': return '点击交叉口节点设置转向限制'
    case 'MEASURE': return '依次点击起点和终点测量距离'
    default: return ''
  }
})

const trafficLabels = shallowRef<InstanceType<typeof TrafficLabels>>()
const liveCounts = computed<Map<string,number> | undefined>(previous=>{
  if (evaluationStore.evalMode!=='LIVE') return
  const next = countBySegment(simStore.flights)
  // 车头在同一段内移动时，保留标注位置和材质。
  if (previous && previous.size===next.size && [...next].every(([id,n])=>previous.get(id)===n)) return previous
  return next
})
const selectedCount = computed(()=>Array.from(roadStore.selectedSegmentIds)
  .reduce((n,id)=>n+(liveCounts.value?.get(id) ?? 0),0))
const scaleMin = computed(()=>liveCounts.value ? heatScales.LIVE.min : 0)
const delayLayer = computed(() => ['DELAY','LOS'].includes(evaluationStore.evalMode))
const mapMetrics = computed<Map<string,MapMetric>>(() => delayLayer.value ? evaluationStore.display.segments : evaluationStore.segmentMetrics)
const selectedEstimate = computed(() => roadStore.selectedSegmentIds.size === 1
  ? mapMetrics.value.get([...roadStore.selectedSegmentIds][0])?.estimate : undefined)
const gradeCounts = computed(() => {
  if (!evaluationStore.estimateBySpeed || !simStore.stats.windowEnd) return
  const counts = { A:0, B:0, C:0, D:0, E:0, F:0 }
  for (const { los } of mapMetrics.value.values()) if (los) counts[los]++
  return counts
})
const metricLabels = computed(() => {
  const mode = evaluationStore.evalMode
  if (mode !== 'DELAY' && (mode !== 'LOS' || !evaluationStore.estimateBySpeed)) return
  const labels = new Map<string, { text: string; color: string }>()
  const ranked = [...mapMetrics.value].sort(([a,m],[b,n]) =>
    Number(roadStore.selectedSegmentIds.has(b))-Number(roadStore.selectedSegmentIds.has(a)) ||
    (m.estimate?.speedRatio ?? 1)-(n.estimate?.speedRatio ?? 1) || (n.delay ?? -1)-(m.delay ?? -1))
  for (const [id, metric] of ranked) {
    const color = heatColor(metric, mode)
    if (!color || metric.delay === null || !metric.los) continue
    const text = mode === 'LOS' ? metric.los : delayText(metric.delay) + (Number.isFinite(metric.delay) ? ' s' : '')
    labels.set(id, { text, color: '#' + color.getHexString() })
  }
  return labels
})
const scale = computed(() => {
  const mode = evaluationStore.evalMode
  return mode === 'NONE' || mode === 'LOS' ? null : heatScales[mode]
})
const metricTitle = computed(() => {
  if (delayLayer.value && evaluationStore.estimateBySpeed) {
    return evaluationStore.evalMode === 'LOS' ? '路段 LOS · 速度比参考' : '路段延误估算 · 时间损失占比'
  }
  return scale.value?.title ?? '进口 LOS · 路口徽章'
})
const windowLabel = computed(() => {
  const end = simStore.stats.windowEnd
  return end ? (end-METRIC_WINDOW_SECONDS) + '–' + end + ' s' : '采集中'
})
const flightType = computed({
  get: () => evaluationStore.flightType,
  set: evaluationStore.setFlightType,
})
const flightScope = computed(() => roadStore.selectedNodeIds.size ? '所选节点'
  : roadStore.selectedSegmentIds.size ? '所选路段' : '全网')
const visibleFlights = computed(() => {
  if (!evaluationStore.flightLineVisible) return []
  const selected = new Set(roadStore.selectedSegmentIds)
  for (const id of roadStore.selectedNodeIds) {
    for (const segment of roadStore.getNode(id)?.connectedSegmentIds ?? []) selected.add(segment)
  }
  return filterFlights(simStore.flights, flightType.value, selected)
})
watch(visibleFlights, tracks => flightLines.sync(tracks, simStore.currentTime))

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
  pointerPlane.constant = drawing ? -roadStore.drawingContext.endElevation
    : curveEdit.value ? -bendHeight(curveEdit.value.source) : -(nodeGesture?.node.elevation ?? 0)
  if (raycaster.ray.intersectPlane(pointerPlane, target)) {
    return { x: target.x, y: target.z }
  }
  return null
}


function updateSnapVisuals(result: SnapResult | null, elevation = roadStore.drawingContext.endElevation): void {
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
    snapHighlightMesh.position.set(result.point.x, elevation + 0.15, result.point.y)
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
  const elevation = curveEdit.value ? bendHeight(curveEdit.value.source) : roadStore.drawingContext.endElevation
  const target = resolveDrawSnap({
    raw,
    elevation,
    nodes: roadStore.nodes,
    segments: roadStore.segments,
    roadEnabled: !controlOnly && editorStore.snapToRoad,
    rampSnap: !fixedDrawHeight && isRampProfile(pendingProfile ?? getProfileById(editorStore.activeProfileId)),
    project(point, z = elevation) {
      clip.set(point.x, z, point.y, 1).applyMatrix4(matrix)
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
function buildDrawHud(target: DrawSnapTarget, profile: CrossSectionProfile, centerLine: Point2D[], elevation: ElevationProfile): DrawHudState {
  const ctx = roadStore.drawingContext
  const hud: DrawHudState = {
    snapLabel: `吸附：${SNAP_KIND_LABEL[target.kind]}`,
    metrics: '',
    reason: null,
    invalid: false,
  }
  if (ctx.state === 'IDLE' || !ctx.startPoint) return hud
  const length = polylineLength(centerLine)
  const { startZ, endZ, mode } = elevation
  const slope = slopePercent(startZ, endZ, length)
  const cost = estimateRoadCost(length, profile)
  const relativeHeight = endZ - startZ
  const heading = headingDegrees(ctx.startPoint, centerLine[1])
  const angle = length > 0 ? smallestJunctionAngle(heading, pendingAngles) : null
  const parts = [
    `${length.toFixed(1)}m`,
    `宽 ${profile.totalWidth}m`,
    `方向 ${heading.toFixed(0)}°`,
    ...(angle === null ? [] : [`最小夹角 ${angle.toFixed(0)}°`]),
    `${modeLabel[mode]} ${slope.toFixed(1)}%`,
    `¥${cost.toLocaleString()}`,
  ]
  if (mode !== 'GROUND' || endZ || relativeHeight) {
    parts.push(`终点 ${endZ.toFixed(2)}m · 高差 ${relativeHeight.toFixed(2)}m`)
  }
  hud.metrics = parts.join(' · ')
  const validation = validateSegment({
    centerLine,
    length,
    slopePct: slope,
    slopeLimit: SLOPE_LIMITS[mode],
    allowSteep: mode === 'ANARCHY',
  })
  if (!validation.valid) {
    hud.invalid = true
    hud.reason = validation.reason
    if (isRampProfile(profile) && length >= MIN_SEGMENT_LENGTH && slope > SLOPE_LIMITS[mode] + 1e-6) {
      hud.reason += `，请将匝道延长至至少 ${Math.ceil(Math.abs(relativeHeight)*100/SLOPE_LIMITS[mode])} m 或减小高差`
    }
    return hud
  }
  if (junctionFull(target)) return { ...hud, invalid: true, reason: JUNCTION_LIMIT_MESSAGE }
  const path = { centerLine, elevation }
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
  startAttached.value = target.kind === 'NODE' || target.kind === 'SEGMENT'
  fixedDrawHeight = false
  lastDrawRaw = null
  const startNodeId = target.kind === 'NODE' ? (target.nodeId ?? null) : null
  const node = startNodeId ? roadStore.getNode(startNodeId) : undefined
  const inherited = node?.connectedSegmentIds.length === 1
    ? roadStore.getSegment(node.connectedSegmentIds[0])?.profile
    : undefined
  const selected = getProfileById(editorStore.activeProfileId)
  pendingProfile = continuedProfile ?? (isRampProfile(selected) || approachPlan(selected) ? selected : inherited ?? selected)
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
  startAttached.value = false
  fixedDrawHeight = false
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

// 端点默认继承前一段断面。起笔后明确切换断面时，主路变宽和匝道均按新选择落笔。
watch(()=>editorStore.activeProfileId,id=>{
  if (!pendingProfile) return
  pendingProfile = getProfileById(id)
  if (lastDrawRaw) updateDrawPreview(lastDrawRaw,false)
})

interface LaneAnchor {
  nodeId: string
  outward: Point2D
  segmentId: string
  laneId: string
  laneIndex: number
  point: Point2D
  elevation: number
}

let previewGroup: THREE.Group | null = null
let simTickInFlight = false

// 第二次点击锁定完整吸附目标，确认控制点之前不切分宿主。
const curveEnd = shallowRef<DrawSnapTarget | null>(null)
const curveOverlay = shallowRef<SVGSVGElement | null>(null)
const editableCurve = computed(() => {
  if (editMode.value) return null
  if (!['SELECT','ROAD_EDIT'].includes(editorStore.activeTool) || roadStore.selectedSegmentIds.size !== 1) return null
  const segment = roadStore.getSegment([...roadStore.selectedSegmentIds][0])
  return segment && segment.centerLine.length>=2 ? segment : null
})
const laneSigns = shallowRef<InstanceType<typeof LaneRuleSigns>>()
const signalMap = shallowRef<InstanceType<typeof SignalMap>>()
const mapSignal = computed(()=>{
  if (editorStore.activeTool!=='TRAFFIC_LIGHT' || simStore.state!=='IDLE' || roadStore.selectedNodeIds.size!==1) return
  const node = roadStore.getNode([...roadStore.selectedNodeIds][0])
  if (node?.controlMode!=='TRAFFIC_LIGHT') return
  const light = [...trafficRuleStore.trafficLights.values()].find(l=>l.nodeId===node.id)
  if (light) return {node,light}
})
const signSections = computed(() => {
  const segment = editableCurve.value
  return segment ? roadRenderer.getSections(segment) ?? roadSections(segment.centerLine, segment.elevation) : []
})
function bendHeight(seg:RoadSegment) {
  return (seg.elevation.startZ+seg.elevation.endZ)/2
}
const curveEdit = shallowRef<{ source: RoadSegment; point: Point2D; session: HistorySessionId } | null>(null)
const curveGuide = computed(() => {
  const seg = editableCurve.value
  if (seg) {
    return [seg.centerLine[0], curveEdit.value?.point ?? bendHandle(seg), seg.centerLine[seg.centerLine.length - 1]]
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
  const ctx = roadStore.drawingContext
  const elevation = editableCurve.value?.elevation ?? { startZ: ctx.startElevation, endZ: curveEnd.value?.elevation ?? ctx.endElevation }
  const midZ = editableCurve.value ? bendHeight(editableCurve.value) : ctx.endElevation
  const points = guide.map((p, i) => new THREE.Vector3(p.x, [elevation.startZ,midZ,elevation.endZ][i], p.y).project(camera))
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
  if (event.button !== 0 || !source || session === null) return
  curveEdit.value = { source, point: bendHandle(source), session }
}

function previewCurveEdit(raw: Point2D): void {
  const edit = curveEdit.value
  if (!edit) return
  const point = snapPointForDraw(raw, true).point
  curveEdit.value = { ...edit, point }
  const seg = edit.source
  const line = bendRoad(seg,point).centerLine
  let reason = reshapeWarning(seg, line, roadStore.segments)
  let preview: RoadSection[] | undefined
  const ends = [seg.startNodeId,seg.endNodeId].map(id=>roadStore.getNode(id)!)
  if (!reason && ends.some(n=>n.connectedSegmentIds.some(id=>isRampProfile(roadStore.getSegment(id)?.profile)))) {
    const candidate = {...seg,centerLine:line,length:polylineLength(line)}
    const roads = new Map(roadStore.segments).set(seg.id,candidate)
    const cuts = new Map(ends.map(n=>[n.id,junctionLayout(n,roads)]))
    if (isRampProfile(seg.profile)) preview = clippedSections(candidate,cuts)
    try {
      for (const node of ends) checkRampFit(node,roads,cuts.get(node.id),roadStore.nodes)
    } catch (error) {
      reason = error instanceof Error ? error.message : '匝道空间不足'
    }
  }
  drawHud.value = {
    snapLabel: `控制点 (${point.x.toFixed(1)}, ${point.y.toFixed(1)})`,
    metrics: `长度 ${polylineLength(line).toFixed(1)}m`,
    reason, invalid: !!reason,
  }
  drawPreviewRoad(preview ?? line, seg.profile, seg.elevation,preview)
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
  if (warning || distance(point, bendHandle(source)) < 1e-6) {
    cancelCurveEdit()
    return
  }
  const {centerLine:line, controlPoint} = bendRoad(source,point)
  try {
    const meshData = await buildSegmentGeometry(line, source.profile, source.elevation)
    if (curveEdit.value !== edit || editableCurve.value !== source || !isCurrentHistorySession(session)) return
    await executeHistoryCommand(new UpdateSegmentCommand(source.id, {
      isCurved: true, controlPoint, centerLine: line, length: polylineLength(line), meshData,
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
const exitMaterial = new THREE.MeshBasicMaterial({ color: 0x5de2a2 })
const conflictMaterial = new THREE.LineBasicMaterial({ color: 0xff5757 })
const selectedLaneAnchorMaterial = new THREE.MeshBasicMaterial({ color: 0xffd166 })
const laneConnectorMaterial = new THREE.LineBasicMaterial({ color: 0xffb020 })
const automaticLinkMaterial = new THREE.LineBasicMaterial({ color: 0x46e4db })

// Node adjust (FR2.1) — polygon boundary vertex editing
const nodeAdjustVertexGeometry = new THREE.SphereGeometry(0.65, 10, 10)
const nodeAdjustVertexMaterial = new THREE.MeshBasicMaterial({ color: 0xff6644 })
const nodeAdjustOutlineMaterial = new THREE.LineBasicMaterial({ color: 0xff6644, transparent: true, opacity: 0.7 })
const nodeAdjustVertexMeshes = new Map<string, THREE.Mesh>() // key: `${nodeId}:${vertexIndex}`
const nodeAdjustOutlineMeshes = new Map<string, THREE.Line>() // key: nodeId

// Tangent handles (FR2.2) — 3D handle arrows for surface blending
const tangentHandleGeometry = new THREE.ConeGeometry(0.55, 1.25, 8)
const tangentHandleMaterial = new THREE.MeshBasicMaterial({ color: 0x00ccff }) // cyan
const tangentLineMaterial = new THREE.LineBasicMaterial({ color: 0x00ccff, transparent: true, opacity: 0.6 })
const tangentHandleMeshes = new Map<string, THREE.Mesh>() // key: `${nodeId}:${handleIdx}`
const tangentLineMeshes = new Map<string, THREE.Line>() // key: `${nodeId}:${handleIdx}`

// Box selection state (BULLDOZER batch delete)
const props = defineProps<{ deletionPreview?: string[] }>()
const emit = defineEmits<{ 'request-delete': [targets: DeleteTargets] }>()
const boxSelectStart = ref<{ x: number; y: number } | null>(null)
const boxSelectEnd = ref<{ x: number; y: number } | null>(null)
const boxTargets = shallowRef<DeleteTargets>({ segmentIds: [], nodeIds: [] })
const boxRoadCount = ref(0)


// Road preview materials (shared, not disposed per-frame)
const previewSurfaceMaterial = new THREE.MeshBasicMaterial({
  color: 0x28a867,
  transparent: true,
  opacity: 0.4,
  side: THREE.DoubleSide,
  depthWrite: false,
})
const previewNearLimitMaterial = previewSurfaceMaterial.clone()
previewNearLimitMaterial.color.setHex(0xe5ac28)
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
const arrowPickerManual = ref(false)
const arrowPickerLabel = ref('')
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
const trJunction = computed(() => trafficRuleStore.movements.junctions.get(trPickerNodeId.value))
function segmentOptions(ids: string[]) {
  return [...new Set(ids)].map(id => ({ id, label: id.slice(0, 8) }))
}
const trSources = computed(() => segmentOptions(
  [...(trJunction.value?.incoming.values() ?? [])].map(r => r.lane.segmentId),
))
const trTargets = computed(() => {
  const sources = [...(trJunction.value?.incoming.values() ?? [])]
    .filter(r => r.lane.segmentId === trPickerFromSegId.value)
  const targets = [...(trJunction.value?.outgoing.values() ?? [])]
    .filter(lane => sources.some(r => r.lane.id !== lane.id))
  return segmentOptions(targets.map(lane => lane.segmentId))
})
const restrictionOpts = computed(() => {
  const from = roadStore.segments.get(trPickerFromSegId.value)
  const to = roadStore.segments.get(trPickerToSegId.value)
  if (!from || !to) return []
  const direction = turnAt(trPickerNodeId.value, from, to)
  return [
    { value: turnBan[direction], label: '禁止' + turnLabel[direction] },
    { value: 'NONE' as const, label: '解除限制' },
  ]
})
function chooseRestriction() {
  trPickerRestriction.value = restrictionOpts.value[0]?.value ?? 'NONE'
}
function chooseDestination() {
  trPickerToSegId.value = (trTargets.value.find(t => t.id !== trPickerFromSegId.value) ??
    trTargets.value[0])?.id ?? ''
  chooseRestriction()
}
function pickerPosition(event: MouseEvent) {
  return {
    x: Math.max(4, Math.min(window.innerWidth - 258, event.clientX + 12)),
    y: Math.max(4, Math.min(window.innerHeight - 265, event.clientY - 20)),
  }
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
  if (mapSignal.value) return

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

function drawPreviewRoad(pts: Point2D[], profile: CrossSectionProfile, elevation: ElevationProfile, rows?: RoadSection[]): void {
  const scene = sceneRef.value
  if (!scene) return
  clearPreview()
  const length = polylineLength(pts)
  if (length < 0.5) return

  const start = pts[0], end = pts[pts.length - 1]
  const halfWidth = profile.totalWidth / 2
  const sections = rows ?? roadSections(pts, elevation)
  const slopePct = slopePercent(elevation.startZ, elevation.endZ, length)
  const slopeLimit = SLOPE_LIMITS[elevation.mode]
  const surfaceMat = drawHud.value?.invalid ? previewSurfaceOverLimitMaterial
    : slopePct >= slopeLimit * 0.8 ? previewNearLimitMaterial : previewSurfaceMaterial
  const group = new THREE.Group()
  group.name = 'road-preview'
  const ribbon = triangulateRibbon(sections, halfWidth, 0, 0.15)
  const surface = new THREE.BufferGeometry()
  surface.setAttribute('position', new THREE.BufferAttribute(ribbon.positions, 3))
  surface.setIndex(new THREE.BufferAttribute(ribbon.indices, 1))
  group.add(new THREE.Mesh(surface, surfaceMat))

  const specs = buildMarkingSpecs(profile)
  for (const offset of [-halfWidth, halfWidth]) specs.push({ offset, kind: 'WHITE_SOLID' })
  for (const { offset, kind } of specs) {
    const geometry = new THREE.BufferGeometry().setFromPoints(
      sections.map(p => new THREE.Vector3(p.x + p.nx * offset, p.z + 0.16, p.y + p.ny * offset)),
    )
    const material = kind === 'YELLOW_SOLID' ? previewCenterLineMaterial
      : kind === 'WHITE_DASHED' ? previewLaneDividerMaterial : previewEdgeMaterial
    const line = new THREE.Line(geometry, material)
    if (kind === 'WHITE_DASHED') line.computeLineDistances()
    group.add(line)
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
  const label = createMeasurementSprite(`${length.toFixed(1)}m | ${slopeStr}% | ${modeLabel[elevation.mode]}`)
  const midZ = pts.length === 2 ? (elevation.startZ + elevation.endZ) / 2 : sections[midIdx].z
  label.position.set(midPt.x + perpX * (halfWidth + 2), midZ + 0.95, midPt.y + perpY * (halfWidth + 2))
  group.add(label)

  scene.add(group)
  previewGroup = group
}

// 只在 Three 场景内预览，保存、撤销和仿真始终读取上一次已提交的拓扑。
const gizmoTarget = new THREE.Object3D()
let nodeDraft: AdjustNodeCommand | null = null
let nodeGesture: { node: RoadNode; kind: 'move' | 'vertex' | 'tangent'; index: number; startY: number } | null = null

function clearMarkers(): void {
  const scene = sceneRef.value
  for (const map of [nodeAdjustVertexMeshes, tangentHandleMeshes]) {
    for (const mesh of map.values()) scene?.remove(mesh)
    map.clear()
  }
  for (const map of [nodeAdjustOutlineMeshes, tangentLineMeshes]) {
    for (const line of map.values()) {
      scene?.remove(line)
      line.geometry.dispose()
    }
    map.clear()
  }
}

function clearNodeAdjustState(): void {
  nodeDraft = null
  nodeGesture = null
  gizmoControls.detach()
  gizmoTarget.removeFromParent()
  nodeAdjustStore.deactivateNode()
  clearMarkers()
}

function updateNodeAdjustVisuals(nodes = roadStore.nodes): void {
  const scene = sceneRef.value
  clearMarkers()
  if (!scene || editorStore.activeTool !== 'NODE_ADJUST') return
  const selected = [...roadStore.selectedNodeIds][0]
  const active = nodes.get(selected)
  if (!active) {
    gizmoControls.detach()
    gizmoTarget.removeFromParent()
    nodeAdjustStore.deactivateNode()
  } else if (!gizmoControls.isDragging() && !nodeGesture) {
    gizmoTarget.position.set(active.position.x, active.elevation, active.position.y)
    gizmoTarget.rotation.set(0,0,0)
    gizmoTarget.scale.set(1,1,1)
    if (gizmoControls.getAttachedNodeId() !== active.id) {
      nodeAdjustStore.activateNode(active.id)
      gizmoTarget.userData.nodeId = active.id
      scene.add(gizmoTarget)
      gizmoControls.attach(gizmoTarget)
    }
  }
  for (const node of nodes.values()) {
    const surface = roadRenderer.intersectionMeshes.get(node.id)
    if (!surface || !roadRenderer.layouts.has(node.id)) continue
    const position = surface.geometry.getAttribute('position')
    const outline = []
    for (let i = 1; i < position.count; i++) {
      outline.push(new THREE.Vector3(position.getX(i), position.getY(i)+.06, position.getZ(i)))
    }
    if (!outline.length) continue
    const line = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(outline), nodeAdjustOutlineMaterial)
    scene.add(line)
    nodeAdjustOutlineMeshes.set(node.id, line)
    if (node.id !== selected) continue
    const layout = roadRenderer.layouts.get(node.id)
    const editable = layout?.adaptedNode ?? node
    if (!layout || !matchesLayout(editable, layout)) continue
    const handles = junctionHandles(editable)
    for (let i = 2; i < editable.polygonVertices.length; i += 3) {
      const v = editable.polygonVertices[i], h = handles[i]
      const key = node.id+':'+i
      const vertex = new THREE.Mesh(nodeAdjustVertexGeometry, nodeAdjustVertexMaterial)
      vertex.position.set(v.x, node.elevation+.1, v.y)
      vertex.userData = { nodeId: node.id, vertexIndex: i }
      scene.add(vertex)
      nodeAdjustVertexMeshes.set(key, vertex)
      const cone = new THREE.Mesh(tangentHandleGeometry, tangentHandleMaterial)
      const dir = new THREE.Vector3(h.direction.x, h.direction.y, h.direction.z).normalize()
      cone.position.copy(vertex.position).addScaledVector(dir, h.length || 2)
      cone.quaternion.setFromUnitVectors(new THREE.Vector3(0,1,0), dir)
      cone.userData = { nodeId: node.id, handleIndex: i, type: 'tangentHandle' }
      const guide = new THREE.Line(new THREE.BufferGeometry().setFromPoints([vertex.position, cone.position]), tangentLineMaterial)
      scene.add(cone, guide)
      tangentHandleMeshes.set(key, cone)
      tangentLineMeshes.set(key, guide)
    }
  }
}

function handleNodeAdjust(event: MouseEvent): void {
  const targets = [...nodeAdjustVertexMeshes.values(), ...tangentHandleMeshes.values()]
  const hit = raycaster.intersectObjects(targets, false)[0]?.object.userData
  if (hit) {
    const node = roadRenderer.layouts.get(hit.nodeId)?.adaptedNode ?? roadStore.getNode(hit.nodeId)
    if (!node) return
    // 同一个容器上的 TransformControls 不能同时接管手柄拖动。
    event.stopImmediatePropagation()
    nodeGesture = { node, index: hit.handleIndex ?? hit.vertexIndex,
      kind: hit.handleIndex !== undefined ? 'tangent' : 'vertex', startY: event.clientY }
    return
  }
  if (gizmoControls.hasAxis() || gizmoControls.isDragging()) return
  const picked = pickSceneObject(event)
  const id = picked?.nodeId ?? raycaster.intersectObjects([...roadRenderer.intersectionMeshes.values()], false)[0]?.object.userData.nodeId
  roadStore.clearSelection()
  if (id) roadStore.selectNode(id)
}

function previewNode(command: AdjustNodeCommand): void {
  nodeDraft = command
  let changes
  try {
    changes = command.plan()
  } catch {
    // 保持最后一帧合法形状，松开时由同一命令报告原因。
    return
  }
  const nodes = new Map([...roadStore.nodes, ...changes.nodes])
  const segments = new Map([...roadStore.segments, ...changes.segments])
  renderNetwork(changes.nodes, segments, true)
  updateNodeAdjustVisuals(nodes)
}

function previewGesture(event: MouseEvent, world: Point2D): void {
  if (!nodeGesture) return
  const { node, kind, index, startY } = nodeGesture
  if (kind === 'move') {
    previewNode(new MoveNodeCommand(node.id, { ...node.position, z: node.elevation }, { ...world, z: node.elevation }))
  } else if (kind === 'vertex') {
    previewNode(new AdjustNodeCommand(node.id, { kind, index, point: world }))
  } else {
    const vertex = node.polygonVertices[index]
    const handle = junctionHandles(node)[index]
    const dy = (startY-event.clientY)*.03
    const d = handle.length || 2
    const direction = event.shiftKey
      ? { x: handle.direction.x*d, y: handle.direction.y*d+dy, z: handle.direction.z*d }
      : { x: world.x-vertex.x, y: handle.direction.y*d, z: world.y-vertex.y }
    previewNode(new AdjustNodeCommand(node.id, { kind, index, direction, length: Math.hypot(direction.x, direction.y, direction.z) }))
  }
}

gizmoControls.setOnTransform((id, target) => {
  const node = roadStore.getNode(id)
  if (!node || !gizmoControls.isDragging()) return
  const p = target.position
  if (nodeAdjustStore.gizmoMode === 'TRANSLATE') {
    previewNode(new MoveNodeCommand(id, { ...node.position, z: node.elevation }, { x: p.x, y: p.z, z: p.y }))
  } else {
    const x = new THREE.Vector3(1,0,0).applyQuaternion(target.quaternion)
    previewNode(new AdjustNodeCommand(id, { kind: 'transform', radians: Math.atan2(x.z,x.x), sx: target.scale.x, sy: target.scale.z }))
  }
})

function cancelNodeGesture(): void {
  if (!nodeGesture && !nodeDraft && !gizmoControls.isDragging()) return
  nodeDraft = null
  nodeGesture = null
  if (gizmoControls.isDragging()) gizmoControls.detach()
  syncRendererWithStore()
  updateNodeAdjustVisuals()
}

function commitGizmoDrag(): void {
  const command = nodeDraft
  nodeDraft = null
  nodeGesture = null
  if (!command) return
  const session = editorStore.historySessionId
  if (session === null) return
  void executeHistoryCommand(command, session).catch(err => {
    syncRendererWithStore()
    updateNodeAdjustVisuals()
    editorStore.showNotification({ type: 'warning', message: err instanceof Error ? err.message : '无法调整节点', durationMs: 2500 })
  })
}

function clearPreview(): void {
  const scene = sceneRef.value
  if (previewGroup && scene) {
    scene.remove(previewGroup)
    previewGroup.traverse((child) => {
      if (child instanceof THREE.Mesh || child instanceof THREE.Line) {
        if (child.geometry!==dividerMarker) child.geometry.dispose()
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
    metrics: `${modeLabel[roadStore.drawingContext.currentElevationMode]} · 起点高程 ${(target.elevation ?? roadStore.drawingContext.endElevation).toFixed(2)}m · F1/F2/F3 换层 · Ctrl+Shift+A 切换例外`,
    reason,
    invalid: !!reason,
  }
  drawCursor.value = reason ? 'not-allowed' : target.kind === 'NODE' || target.kind === 'SEGMENT' ? 'copy' : 'crosshair'
  updateSnapVisuals(toSnapResult(target, null), target.elevation)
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

function updateDrawFeedback(path: DrawPath) {
  const ctx = roadStore.drawingContext
  const profile = pendingProfile ?? getProfileById(editorStore.activeProfileId)
  const { target, guide, line, control } = path
  const startZ = ctx.startElevation, endZ = target.elevation ?? ctx.endElevation
  const mode = isRampProfile(profile) ? rampElevationMode(ctx.currentElevationMode,startZ,endZ) : ctx.currentElevationMode
  const elevation = { startZ, endZ, mode }
  roadStore.updatePreview(target.point, control ?? null)
  updateSnapVisuals(toSnapResult(target, guide ?? null), endZ)
  const hud = buildDrawHud(target, profile, line, elevation)
  if (control) hud.snapLabel = `控制点 (${control.x.toFixed(1)}, ${control.y.toFixed(1)}) · 终点已锁定`
  if (guide) hud.snapLabel = '约束：' + ({ PARALLEL: '平行', PERPENDICULAR: '垂直', ANGLE: '15° 倍数' })[guide.type]
  drawHud.value = hud
  drawCursor.value = hud.invalid ? 'not-allowed' : 'crosshair'
  drawPreviewRoad(line, profile, elevation)
  return { hud, elevation }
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
  // 异高起笔时 raw 仍在原落笔平面，不能把视差当成第一笔位移。
  const first = target.elevation !== undefined && drawPointer ? screenToWorld(drawPointer) : raw
  if (first && distance(start, first) >= 0.5) updateDrawPreview(first)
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
  const { hud, elevation } = updateDrawFeedback(path)
  if (hud.invalid) {
    shakeDrawHud()
    return
  }

  const endResolved = materializeDrawNode(finalTarget, elevation.endZ)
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
  elevation.endZ = endResolved.node.elevation
  elevation.startZ = startResolved.node.elevation
  submitting = origin
  try {
    const meshData = await buildSegmentGeometry(centerLine, profile, elevation)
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

function blurHeight(event: KeyboardEvent) {
  const input = event.target as HTMLInputElement
  input.blur()
}

function detachDrawStart() {
  const { startPoint } = drawContext.value
  if (!startPoint || !startAttached.value || submitting) return
  pendingStart = { kind:'FREE', point:{...startPoint}, distancePx:0 }
  pendingAngles = []
  roadStore.detachDrawStart()
  startAttached.value = false
  editorStore.showNotification({type:'info',message:'修改起点高程后与原路分层，同高仍会连接',durationMs:3000})
}

function setDrawHeight(event: Event, start: boolean) {
  const input = event.target as HTMLInputElement
  const z = input.valueAsNumber
  const ctx = drawContext.value
  if (!Number.isFinite(z) || (start && startAttached.value) || submitting) {
    input.value = String(start && ctx.startPoint ? ctx.startElevation : ctx.endElevation)
    return
  }
  // 数值输入不受 PageUp 步进夹紧。按两端实际高程选择坡度限制，保留用户显式例外。
  const from = start ? z : ctx.startElevation
  const to = start && ctx.startPoint ? ctx.endElevation : z
  if (ctx.currentElevationMode !== 'ANARCHY') roadStore.setElevationMode(rampElevationMode('GROUND',from,to))
  if (!start || !ctx.startPoint) fixedDrawHeight = true
  if (start && ctx.startPoint) {
    roadStore.setDrawStartElevation(z)
    if (lastDrawRaw) updateDrawPreview(lastDrawRaw,false)
  } else setDrawPlane(z)
}

/** 高程步进：夹紧后刷新预览与 HUD */
function applyElevationDelta(delta: number): void {
  const ctx = roadStore.drawingContext
  fixedDrawHeight = false
  setDrawPlane(adjustElevation(delta === 0 ? 0 : ctx.endElevation, ctx.currentElevationMode, delta))
}

function setDrawPlane(nextEnd: number) {
  const ctx = roadStore.drawingContext
  if (ctx.state === 'IDLE') {
    roadStore.setIdleElevation(nextEnd)
  } else if (ctx.startPoint) {
    if (curveEnd.value && !sameElevation(nextEnd, curveEnd.value.elevation ?? ctx.endElevation)) {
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
  if ((event.target as Element)?.closest('.draw-heights')) return
  if (roadStore.drawingContext.state === 'IDLE') return
  event.preventDefault()
  event.stopPropagation()
  const step = event.shiftKey ? ELEVATION_WHEEL_FINE : ELEVATION_WHEEL_COARSE
  applyElevationDelta(event.deltaY > 0 ? -step : step)
}

/** 鼠标离开视口 / 窗口失焦：取消未确认段，不退出工具 */
function onPointerLeave(event: Event): void {
  environmentBrush.value?.clearPreview()
  if (addingNode.value) clearInsertPreview()
  if (editorStore.activeTool==='LANE_RESTRICTION') cancelDivider()
  if (connectorPress) {
    clearLaneConnectorState()
    updateLaneAnchorMeshes()
  }
  cancelNodeGesture()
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
  if (editorStore.activeTool==='ENVIRONMENT') {
    environmentBrush.value?.move(screenToWorld(event))
    return
  }
  if (addingNode.value) {
    clearInsertPreview()
    const hit = !event.buttons && pickInsertPosition(event)
    if (!hit) return
    if ('error' in hit) {
      splitHint.value = hit.error
      return
    }
    const { plan, segmentId } = hit
    splitHint.value = `${plan.arc.toFixed(1)} m ＋ ${(plan.length-plan.arc).toFixed(1)} m`
    updateSnapVisuals(toSnapResult({ kind: 'SEGMENT', point: plan.projection, segmentId, distancePx: 0 }, null), plan.elevation)
    return
  }
  if (editorStore.activeTool==='LANE_RESTRICTION') {
    if (brushMode.value==='junction') previewJunctionLine(event.buttons ? null : pickJunction(event))
    else previewDivider(event.buttons ? null : pickDivider(event))
    return
  }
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
  if (nodeGesture) {
    if (event.buttons & 1) previewGesture(event, world)
    else cancelNodeGesture()
    return
  }
  if (editorStore.activeTool === 'ROAD_DRAW') {
    if (cameraControls.state.isDragging || cameraControls.state.isOrbiting) return
    updateDrawPreview(world)
    return
  }
  clearSnapVisuals()
}

function pickSceneObject(event: MouseEvent) {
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
      point: {x:intersects[0].point.x,y:intersects[0].point.z},
      segmentId: object.userData.segmentId as string | undefined,
      nodeId: object.userData.nodeId as string | undefined,
    }
  }
  return null
}

const markingBrushes = [
  {type:'SOLID_WHITE',label:'白实线'},
  {type:'DASHED_WHITE',label:'白虚线'},
  {type:'NONE',label:'擦除'},
  {type:'AUTO',label:'恢复默认'},
] as const
const markingBrush = ref<typeof markingBrushes[number]['type']>('SOLID_WHITE')
const brushMode = ref<'range'|'whole'|'junction'>('range')
const wholeDivider = computed(()=>brushMode.value==='whole')
const junctionTools = {curve:'转向曲线',manual:'手调曲线',straight:'直线',erase:'擦除',toggle:'直行线开关'} as const
const junctionTool = ref<keyof typeof junctionTools>('curve')
const lineType = ref<JunctionLine['type']>('DASHED_WHITE')
const lineDraft = shallowRef<{ nodeId: string; start: Point2D; end?: Point2D; anchor?: TurnAnchor } | null>(null)
type DividerHit = NonNullable<ReturnType<typeof pickDivider>>
const dividerStart = shallowRef<DividerHit | null>(null)
const dividerLength = ref(0)
const dividerMarker = new THREE.SphereGeometry(.48,12,8)
const dividerHighlight = new THREE.MeshBasicMaterial({color:0x48dfff,side:THREE.DoubleSide,transparent:true,opacity:.8})

function cancelDivider() {
  lineDraft.value = null
  dividerStart.value = null
  dividerLength.value = 0
  if (previewGroup?.name.startsWith('divider:')) clearPreview()
}

function pickJunction(event: MouseEvent) {
  // 忽略节点黄球与预览，保留上层路面对下层路口的遮挡。
  if (!screenToWorld(event)) return null
  const [hit] = raycaster.intersectObjects([
    ...roadRenderer.intersectionMeshes.values(), ...roadRenderer.segmentMeshes.values(),
  ],false)
  if (!hit) return null
  const auto = junctionTool.value==='curve'
  const {segmentId,nodeId} = hit.object.userData
  const segment = auto && segmentId ? roadStore.getSegment(segmentId) : undefined
  const ids = segment ? [segment.startNodeId,segment.endNodeId] : [nodeId]
  const candidates = ids.flatMap(id=>{
    const node = roadStore.getNode(id)
    const layout = roadRenderer.layouts.get(id)
    const surface = roadRenderer.intersectionMeshes.get(id)?.geometry
    if (!node || !layout || !surface) return []
    const point = {x:hit.point.x-node.position.x,y:hit.point.z-node.position.y}
    const erase = junctionTool.value==='erase' ? nearestJunctionLine(node.junctionLines ?? [],point) : -1
    const targets = auto ? layout.arms.flatMap(arm=>{
      const seg = roadStore.getSegment(arm.id)
      const sections = seg && roadRenderer.getSections(seg)
      if (!seg || !sections) return []
      return turnTargets(node.position,arm,seg,sections,roadRenderer.signalEnds(seg),
        roadRenderer.startCut(seg),markingOverrides.value.get(seg.id))
    }) : []
    const snap = nearestTurnAnchor(point,targets,segmentId)
    if (segment && !snap) return []
    return [{node,layout,point,erase,surface,targets,snap,range:snap ? distance(point,snap.point) : Infinity}]
  })
  // 短路段两头都可能在拾取范围内，优先最近的切口。
  const closest = candidates.sort((a,b)=>a.range-b.range)[0]
  if (!closest || (lineDraft.value && lineDraft.value.nodeId!==closest.node.id)) return null
  return closest
}

type JunctionHit = NonNullable<ReturnType<typeof pickJunction>>

function draftLine(hit: JunctionHit): JunctionLine | undefined {
  const draft = lineDraft.value
  if (junctionTool.value==='erase') return hit.node.junctionLines?.[hit.erase]
  if (!draft) return
  if (draft.anchor) return hit.snap && autoTurn(draft.anchor,hit.snap,lineType.value)
  return {start:draft.start,end:draft.end ?? hit.point,type:lineType.value,
    ...(draft.end ? {control:hit.point} : {})}
}

function previewJunctionLine(hit: JunctionHit | null) {
  clearPreview()
  if (!hit || !sceneRef.value || junctionTool.value==='toggle') return
  const group = new THREE.Group()
  group.name = 'divider:junction'
  const line = draftLine(hit)
  const {node,surface} = hit
  if (line) {
    const geometry = junctionLineGeometry(node.position,[line],surface,true)
    if (geometry) group.add(new THREE.Mesh(geometry,dividerHighlight))
  }
  if (junctionTool.value!=='erase') {
    const height = junctionHeight(surface)
    const draft = lineDraft.value
    const auto = junctionTool.value==='curve'
    const points = auto ? hit.targets.map(t=>t.anchor.point) : [draft?.start,draft?.end,hit.point]
    for (const p of points) {
      if (!p) continue
      const x = p.x+node.position.x, y = p.y+node.position.y
      const marker = new THREE.Mesh(dividerMarker,dividerHighlight)
      if (auto) marker.scale.setScalar(p===hit.snap?.point || (draft && distance(p,draft.start)<.01) ? 1.35 : .65)
      marker.position.set(x,(height(x,y) ?? node.elevation)+.1,y)
      group.add(marker)
    }
  }
  previewGroup = group
  sceneRef.value.add(group)
}

async function paintJunction(event: MouseEvent, session: HistorySessionId) {
  const hit = pickJunction(event)
  const warn = (message: string) => editorStore.showNotification({type:'warning',message,durationMs:2200})
  if (junctionTool.value==='curve' && !hit?.snap) return warn('请点击同一路口的蓝色分界线端点，或使用手调曲线')
  if (!hit) return warn('请在同一路口的铺面内点选')
  const {node,layout,point,erase,snap} = hit
  let command: SetJunctionMarkingsCommand
  if (junctionTool.value==='toggle') {
    if (layout.arms.length<3 || layout.drawnRamp || layout.transition) return warn('请选择普通交叉路口')
    command = new SetJunctionMarkingsCommand(node.id,{hideStraight:!node.hideStraightGuides})
  } else if (junctionTool.value==='erase') {
    if (erase<0) return warn('请点击手绘标线，自动线用直行线开关控制')
    command = new SetJunctionMarkingsCommand(node.id,{erase})
  } else {
    const draft = lineDraft.value
    if (!draft) {
      lineDraft.value = {nodeId:node.id,start:snap?.point ?? point,anchor:snap}
      return previewJunctionLine(hit)
    }
    if (!draft.end && distance(draft.start,snap?.point ?? point)<.5) return warn('标线起终点至少相距 0.5 m')
    if (!draft.end && junctionTool.value==='manual') {
      lineDraft.value = {...draft,end:point}
      return previewJunctionLine(hit)
    }
    const line = draftLine(hit)
    if (!line) return warn('请在另一条路的分界线上选择终点')
    const geometry = junctionLineGeometry(node.position,[line],hit.surface)
    if (!geometry) return warn('标线超出路口铺面，请调整落点')
    geometry.dispose()
    command = new SetJunctionMarkingsCommand(node.id,{add:line})
  }
  await executeHistoryCommand(command,session)
  cancelDivider()
}

function pickDivider(event:MouseEvent) {
  const hit = pickSceneObject(event)
  const seg = hit?.segmentId && roadStore.getSegment(hit.segmentId)
  if (!seg || !hit) return null
  const sections = roadRenderer.getSections(seg) ?? roadSections(seg.centerLine,seg.elevation)
  let best = 1.5, chosen
  // 与真实道路的裁切、曲率和车道顺序一致。只允许点中同向车道间的边界。
  for (const {kind,laneIndex,offset} of buildMarkingSpecs(seg.profile)) {
    if (kind!=='WHITE_DASHED' || laneIndex===undefined) continue
    const path = sections.map(s=>({x:s.x+s.nx*offset,y:s.y+s.ny*offset}))
    // 先投影到偏移后的分界线，再插值同一对断面的中心线里程，弯道内外侧长度并不相等。
    for (let i=1;i<path.length;i++) {
      const a = path[i-1], b = path[i]
      const t = projectTOnSegment(hit.point,a,b)
      const d = distance(hit.point,{x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t})
      if (d>=best) continue
      best = d
      const raw = sections[i-1].arc + (sections[i].arc-sections[i-1].arc)*t
      const bounds = dividerBounds(sections.at(-1)!.arc,seg.profile.lanes[laneIndex].direction,roadRenderer.signalEnds(seg))
      const {lo,hi} = bounds
      const snap = Math.min(1,(hi-lo)/4)
      const arc = raw<=lo+snap ? lo : raw>=hi-snap ? hi : raw
      chosen = {seg,sections,offset,laneIndex,arc,bounds}
    }
  }
  return chosen ?? null
}

function sameDivider(a:DividerHit,b:DividerHit) {
  return a.seg.id===b.seg.id && a.laneIndex===b.laneIndex
}

function previewDivider(hit:DividerHit | null) {
  const start = dividerStart.value
  const target = start && (!hit || !sameDivider(start,hit)) ? start : hit
  clearPreview()
  dividerLength.value = 0
  if (!target || !sceneRef.value) return
  const {seg,laneIndex,sections,offset,arc,bounds} = target
  const from = wholeDivider.value ? bounds.lo : start?.arc ?? arc
  const to = wholeDivider.value ? bounds.hi : arc
  previewGroup = new THREE.Group()
  previewGroup.name = 'divider:'+seg.id+':'+laneIndex
  dividerLength.value = Math.abs(to-from)
  if (dividerLength.value>=.1) {
    const slice = interval(sections,Math.min(from,to),Math.max(from,to))
    const ribbon = triangulateRibbon(slice,.18,offset,.08)
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position',new THREE.BufferAttribute(ribbon.positions,3))
    geometry.setIndex(new THREE.BufferAttribute(ribbon.indices,1))
    previewGroup.add(new THREE.Mesh(geometry,dividerHighlight))
  }
  for (const point of new Set([from,to])) {
    const s = cutAt(sections,point)
    const marker = new THREE.Mesh(dividerMarker,dividerHighlight)
    marker.position.set(s.x+s.nx*offset,s.z+.1,s.y+s.ny*offset)
    previewGroup.add(marker)
  }
  sceneRef.value.add(previewGroup)
}

async function paintDivider(event:MouseEvent,session:HistorySessionId) {
  const target = pickDivider(event)
  if (!target) return
  const {seg,laneIndex,arc,bounds} = target
  const lane = roadStore.getLanesBySegment(seg.id).find(l=>l.index===laneIndex)
  if (!lane) return
  const previous = trafficRuleStore.laneRestrictions.get(lane.id)
  const defaults = defaultRestriction(lane,seg.profile,simStore.runtime.speedLimit)
  const base = previous ?? defaults
  const brush = markingBrush.value
  let next:LaneRestriction
  if (wholeDivider.value) {
    next = {...base,...markingRule(brush==='AUTO' ? defaults.markingType : brush)}
    delete next.markingRanges
  } else {
    const anchor = dividerStart.value
    if (anchor && !sameDivider(anchor,target)) return
    if (base.markingType.includes('YELLOW')) {
      editorStore.showNotification({type:'warning',message:'请先用整段模式恢复默认，再分段绘制白线'})
      return
    }
    if (!anchor) {
      dividerStart.value = target
      previewDivider(target)
      return
    }
    if (Math.abs(anchor.arc-arc)<.1) return
    const cut = roadRenderer.startCut(seg)
    const lo = Math.min(anchor.arc,arc), hi = Math.max(anchor.arc,arc)
    const start = lo===bounds.lo ? 0 : Math.max(0,(cut+lo)/seg.length)
    const end = hi===bounds.hi ? 1 : Math.min(1,(cut+hi)/seg.length)
    if (end<=start) return
    // 旧整段实线、擦除转成显式区间，局部改回虚线时不再沿用整段禁变道。
    let ranges = base.markingRanges ?? []
    next = {...base}
    if (base.markingType==='SOLID_WHITE' || base.markingType==='NONE') {
      ranges = [{start:0,end:1,type:base.markingType}]
      Object.assign(next,markingRule(defaults.markingType))
    }
    next.markingRanges = editDivider(ranges,start,end,brush,bounds,cut,seg.length)
    if (!next.markingRanges.length) delete next.markingRanges
  }
  cancelDivider()
  if (JSON.stringify(base)===JSON.stringify(next)) return
  const reset = brush==='AUTO' && next.markingType===defaults.markingType && !next.markingRanges &&
    next.allowLeftChange===defaults.allowLeftChange && next.allowRightChange===defaults.allowRightChange &&
    next.speedLimit===defaults.speedLimit && next.isBusOnly===defaults.isBusOnly &&
    next.allowedVehicleTypes.join()===defaults.allowedVehicleTypes.join()
  await executeHistoryCommand(new SetLaneRestrictionCommand(reset ? {laneId:lane.id,reset:true} : next),session)
}

function handleSelect(event: MouseEvent): void {
  const picked = pickSceneObject(event)
  roadStore.clearSelection()
  if (picked?.segmentId) roadStore.selectSegment(picked.segmentId)
  else if (picked?.nodeId) roadStore.selectNode(picked.nodeId)
  else roadStore.clearSelection()
}

function clearInsertPreview() {
  splitHint.value = ''
  clearSnapVisuals()
}

watch(addingNode, clearInsertPreview)
watch(() => roadStore.topologyVersion, () => { if (addingNode.value) clearInsertPreview() })

function pickInsertPosition(event: MouseEvent) {
  if (!screenToWorld(event)) return
  // 同时拾取路口铺面，避免透过上层路口切开下层道路。
  const [hit] = raycaster.intersectObjects([
    ...roadRenderer.intersectionMeshes.values(), ...roadRenderer.segmentMeshes.values(),
  ], false)
  const segmentId = hit?.object.userData.segmentId as string | undefined
  if (!segmentId) return
  const point = { x: hit.point.x, y: hit.point.z }
  const result = resolveSegmentPlacement({ kind: 'SEGMENT', point, segmentId, distancePx: 0 })
  return 'error' in result ? result : { segmentId, plan: result.plan }
}

async function handleRoadEdit(event: MouseEvent, session: HistorySessionId) {
  if (roadTool.value) {
    if (!event.shiftKey) roadTools.pick(pickSceneObject(event))
    return
  }
  if (addingNode.value) {
    if (event.shiftKey) return
    const hit = pickInsertPosition(event)
    try {
      if (!hit) throw new Error('请点击路口以外的路面')
      if ('error' in hit) throw new Error(hit.error)
      await executeHistoryCommand(new InsertRoadNodeCommand(hit.segmentId, hit.plan.projection, genId(), genId), session)
    } catch (error) {
      if (isCurrentHistorySession(session)) editorStore.showNotification({
        type: 'warning', message: error instanceof Error ? error.message : '添加节点失败', durationMs: 2500,
      })
    }
    return
  }
  const picked = pickSceneObject(event)
  if (!picked?.nodeId) {
    roadStore.clearSelection()
    if (picked?.segmentId) roadStore.selectSegment(picked.segmentId)
    return
  }
  roadStore.clearSelection()
  roadStore.selectNode(picked.nodeId)
  const node = roadStore.getNode(picked.nodeId)
  if (!node) return
  nodeGesture = { node, kind: 'move', index: -1, startY: event.clientY }
  cameraControls.state.isDragging = false
  cameraControls.state.isOrbiting = false
}

function onPointerUp(event: MouseEvent): void {
  if (editorStore.activeTool==='ENVIRONMENT') {
    if (event.button===0) void environmentBrush.value?.finish(screenToWorld(event))
    return
  }
  if (event.button === 2 && editorStore.activeTool === 'ROAD_DRAW' && rightClickStart) {
    rightClickStart = null
    cancelOrExitDrawing()
    return
  }
  if (event.button !== 0) return
  if (connectorPress) {
    const press = connectorPress
    connectorPress = null
    const session = editorStore.historySessionId
    if (session !== null && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4) {
      if (pickLaneAnchor(event)) void handleLaneConnector(event, session)
      else {
        clearLaneConnectorState()
        updateLaneAnchorMeshes()
      }
    }
    return
  }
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
  if (nodeGesture) commitGizmoDrag()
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
    const meshData = await buildSegmentGeometry(segment.centerLine, profile, segment.elevation)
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
    draft.segment.meshData = await buildSegmentGeometry(draft.segment.centerLine, profile, draft.segment.elevation)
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

function anchorAt(lane: Lane, nodeId: string): LaneAnchor {
  const segment = roadStore.segments.get(lane.segmentId)!
  const sections = roadRenderer.getSections(segment) ?? roadSections(segment.centerLine, segment.elevation)
  const start = segment.startNodeId === nodeId
  const s = sections[start ? 0 : sections.length - 1]
  const offset = laneLayout(segment.profile).centers[lane.index]
  return {
    nodeId, segmentId: segment.id, laneId: lane.id, laneIndex: lane.index, ...lanePort(s,offset,start),
  }
}

function updateLaneAnchorMeshes(): void {
  const scene = sceneRef.value
  if (!scene) return
  for (const mesh of laneAnchorMeshes.values()) scene.remove(mesh)
  laneAnchorMeshes.clear()
  if (editorStore.activeTool !== 'LANE_CONNECTOR' && editorStore.activeTool !== 'LANE_ARROW') return

  const source = selectedLaneAnchor.value
  const anchors: LaneAnchor[] = []
  for (const [nodeId, junction] of trafficRuleStore.movements.junctions) {
    if (!source) {
      for (const { lane } of junction.incoming.values()) anchors.push(anchorAt(lane, nodeId))
    } else if (nodeId === source.nodeId) {
      for (const lane of junction.outgoing.values()) {
        if (lane.id !== source.laneId) anchors.push(anchorAt(lane, nodeId))
      }
    }
  }
  const selected = roadStore.selectedSegmentIds
  anchors.sort((a, b) => Number(selected.has(b.segmentId)) - Number(selected.has(a.segmentId)))
  if (source) anchors.push(source)
  for (const anchor of anchors) {
    const mat = anchor === source ? selectedLaneAnchorMaterial : source ? exitMaterial : laneAnchorMaterial
    const mesh = new THREE.Mesh(laneAnchorGeometry, mat)
    mesh.position.set(anchor.point.x, anchor.elevation + 0.5, anchor.point.y)
    mesh.userData.laneAnchor = anchor
    scene.add(mesh)
    laneAnchorMeshes.set(`${anchor.nodeId}:${anchor.laneId}`, mesh)
  }
}

function updateLaneConnectorMeshes(): void {
  const scene = sceneRef.value
  if (!scene) return
  for (const line of laneConnectorMeshes.values()) {
    scene.remove(line)
    line.geometry.dispose()
  }
  laneConnectorMeshes.clear()
  if (editorStore.activeTool !== 'LANE_CONNECTOR') return
  for (const [nodeId, junction] of trafficRuleStore.movements.junctions) {
    for (const row of junction.incoming.values()) {
      if (!row.movements.length) continue
      const from = anchorAt(row.lane, nodeId)
      for (const { link, banned, excluded, automatic } of row.movements) {
        const to = anchorAt(junction.outgoing.get(link.toLaneId)!, nodeId)
        const guide = connectorGuide(roadStore.nodes.get(nodeId)!, from, to)
        const points = Array.from({length:65},(_,i)=>{
          const p = guide.sample(i/64)
          return new THREE.Vector3(p.x,p.z+.18,p.y)
        })
        const geom = new THREE.BufferGeometry().setFromPoints(points)
        const line = new THREE.Line(geom, banned || excluded ? conflictMaterial : automatic ? automaticLinkMaterial : laneConnectorMaterial)
        line.userData.connectorId = link.id
        scene.add(line)
        laneConnectorMeshes.set(link.id, line)
      }
    }
  }
}

let connectorPress: Point2D | null = null
function clearLaneConnectorState(): void {
  connectorPress = null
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
    connectorPress = { x: event.clientX, y: event.clientY }
    roadStore.clearSelection()
    roadStore.selectSegment(anchor.segmentId)
    selectedLaneAnchor.value = anchor
    updateLaneAnchorMeshes()
    return
  }
  if (selectedLaneAnchor.value.laneId === anchor.laneId) return
  const from = selectedLaneAnchor.value
  const connector: LaneConnector = {
    id: `lc_${genId()}`,
    fromLaneId: from.laneId,
    toLaneId: anchor.laneId,
    fromAnchor: { x: from.point.x, y: from.point.y },
    toAnchor: { x: anchor.point.x, y: anchor.point.y },
  }
  if (anchor.nodeId !== from.nodeId || connectorNode(roadStore, connector) !== from.nodeId) {
    editorStore.showNotification({ type: 'warning', message: '请选择同一路口方向明确的出口' })
    return
  }
  const existing = Array.from(trafficRuleStore.laneConnectors.values()).find(
    c => c.fromLaneId === connector.fromLaneId && c.toLaneId === connector.toLaneId,
  )
  await executeHistoryCommand(existing
    ? new RemoveLaneConnectorCommand(existing.id)
    : new SetLaneConnectorCommand(connector), sessionId)
  if (!isCurrentHistorySession(sessionId)) return
  if (existing) {
    editorStore.showNotification({ type: 'success', message: '已取消手动连接' })
  } else if (!trafficRuleStore.movements.allowed.has(connector.id)) {
    editorStore.showNotification({ type: 'warning', message: '连接与禁转或手动箭头冲突，请检查规则' })
  }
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
  const { nodeId, laneId } = anchor
  const row = trafficRuleStore.movements.junctions.get(nodeId)?.incoming.get(laneId)
  if (!row) return
  roadStore.clearSelection()
  roadStore.selectSegment(anchor.segmentId)
  arrowPickerLaneId.value = laneId
  arrowPickerNodeId.value = nodeId
  arrowPickerDirections.value = [...row.directions]
  arrowPickerManual.value = row.manual
  arrowPickerLabel.value = `${anchor.segmentId.slice(0, 6)} · 进口车道 #${anchor.laneIndex + 1}`
  arrowPickerPosition.value = pickerPosition(event)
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
      isManualOverride: data.allowedDirections.length > 0,
    }),
    sessionId,
  )
  const row = trafficRuleStore.movements.junctions.get(data.nodeId)?.incoming.get(data.laneId)
  if (row && (!row.exits.length || row.movements.some(m => m.excluded))) {
    editorStore.showNotification({ type: 'warning', message: '有连接被排除或没有可用出口，请检查规则' })
  }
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
  roadStore.clearSelection()
  roadStore.selectNode(node.id)
  trPickerNodeId.value = node.id
  trPickerFromSegId.value = trSources.value[0]?.id ?? ''
  chooseDestination()
  if (!trSources.value.length || !trJunction.value?.outgoing.size) {
    editorStore.showNotification({ type: 'warning', message: '该路口缺少进口或出口' })
    return
  }
  trPickerPosition.value = pickerPosition(event)
  trPickerVisible.value = true
}

async function onTurnRestrictionApply(): Promise<void> {
  trPickerVisible.value = false
  const sessionId = editorStore.historySessionId
  if (sessionId === null || !trPickerToSegId.value) return
  const nodeId = trPickerNodeId.value
  const fromSegmentId = trPickerFromSegId.value
  const toSegmentId = trPickerToSegId.value
  const restriction = trPickerRestriction.value
  const existing = [...trafficRuleStore.turnRestrictions.values()].find(t =>
    t.nodeId === nodeId && t.fromSegmentId === fromSegmentId && t.toSegmentId === toSegmentId)
  if ((existing?.restriction ?? 'NONE') === restriction) return
  await executeHistoryCommand(
    new SetTurnRestrictionCommand({ nodeId, fromSegmentId, toSegmentId, restriction }), sessionId,
  )
  if (restriction !== 'NONE' && [...(trJunction.value?.incoming.values() ?? [])].some(row =>
    row.lane.segmentId === fromSegmentId &&
    row.movements.some(m => roadStore.lanes.get(m.link.toLaneId)?.segmentId === toSegmentId))) {
    editorStore.showNotification({ type: 'warning', message: '禁转与已有连接器冲突，请检查规则' })
  }
}

function onTurnRestrictionCancel(): void {
  trPickerVisible.value = false
}

async function handleTrafficLight(event: MouseEvent, sessionId: HistorySessionId): Promise<void> {
  if (simStore.state!=='IDLE') return
  const picked = pickSceneObject(event)
  const hit = raycaster.intersectObjects([...roadRenderer.trafficLightGroups.values()],true)[0]
  const id = picked?.nodeId ?? hit?.object.parent?.userData.nodeId
  if (!id) return
  const node = roadStore.getNode(id)
  if (!node) return
  const existing = [...trafficRuleStore.trafficLights.values()].find(light => light.nodeId === node.id)
  if (!existing || node.controlMode !== 'TRAFFIC_LIGHT') {
    await executeHistoryCommand(new SetNodeControlModeCommand(node.id, 'TRAFFIC_LIGHT'), sessionId)
  }
  if (!isCurrentHistorySession(sessionId)) return
  roadStore.clearSelection()
  roadStore.selectNode(node.id)
  editorStore.setPanelState({ rightPanelOpen: true, propertiesTab: 'rules' })
}

async function onPointerDown(event: MouseEvent): Promise<void> {
  if (editorStore.activeTool==='ENVIRONMENT') {
    if (event.button!==0) return void environmentBrush.value?.clearPreview()
    const point = screenToWorld(event)
    if (!point || !environmentBrush.value || event.shiftKey) return
    if (event.altKey) {
      // screenToWorld 已设置相机射线。斜视时优先命中名称及楼体，再取地面格。
      const hit = raycaster.intersectObjects(neighborhood.group.children.filter(o=>
        o.visible && (o.userData.manual || o instanceof THREE.InstancedMesh && o.name==='buildings')),false)[0]
      if (hit?.object.userData.manual) {
        const {x,z} = hit.object.position
        return environmentBrush.value.pick({x,y:z})
      }
      if (hit?.object instanceof THREE.InstancedMesh && hit.instanceId!==undefined) {
        const matrix = new THREE.Matrix4()
        hit.object.getMatrixAt(hit.instanceId,matrix)
        return environmentBrush.value.pick({x:matrix.elements[12],y:matrix.elements[14]})
      }
      return environmentBrush.value.pick(point)
    }
    if (event instanceof PointerEvent) containerRef.value?.setPointerCapture(event.pointerId)
    environmentBrush.value.start(point)
    return
  }
  if (event.button === 2 && editorStore.activeTool === 'ROAD_DRAW') {
    rightClickStart = { x: event.clientX, y: event.clientY }
    return
  }
  if (event.button !== 0) return
  if (editorStore.activeTool==='LANE_RESTRICTION' && event.shiftKey) return
  if (event.shiftKey && ['LANE_ARROW', 'LANE_CONNECTOR', 'TURN_RESTRICTION'].includes(editorStore.activeTool)) return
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
  else if (editorStore.activeTool === 'LANE_RESTRICTION') {
    if (brushMode.value==='junction') await paintJunction(event,sessionId)
    else await paintDivider(event,sessionId)
  }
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
  else if (editorStore.activeTool === 'ROAD_EDIT') await handleRoadEdit(event, sessionId)
  else if (editorStore.activeTool === 'NODE_ADJUST') handleNodeAdjust(event)
  else if (editorStore.activeTool === 'MEASURE') await handleMeasure(event, sessionId)
}

function renderNetwork(nodes: Map<string, RoadNode>, segments: Map<string, RoadSegment>, partial = false) {
  const layouts = roadRenderer.layouts
  if (!partial) {
    layouts.clear()
    for (const id of roadRenderer.segmentMeshes.keys()) if (!segments.has(id)) roadRenderer.removeSegment(id)
    for (const id of roadRenderer.nodeMarkers.keys()) if (!nodes.has(id)) roadRenderer.removeNode(id)
    for (const id of roadRenderer.intersectionMeshes.keys()) {
      if (!nodes.has(id)) roadRenderer.updateIntersectionPolygon(id, [])
    }
  }
  const adjacent = new Set<string>()
  for (const node of nodes.values()) {
    if (partial) for (const id of node.connectedSegmentIds) adjacent.add(id)
    roadRenderer.addNode(node)
    const marker = roadRenderer.nodeMarkers.get(node.id)
    if (marker) marker.visible = showNodeMarkers.value
    layouts.delete(node.id)
    const layout = junctionLayout(node, segments)
    let surface = layout && junctionSurface(node, layout)
    if (!surface && layout && !node.tangentHandles?.length && !matchesLayout(node,layout)) {
      // 只替换能按旧算法复算的自动边界。保持工程、历史与手工边界不变。
      const legacy = legacyBoundary(node,segments)
      if (legacy.length === node.polygonVertices.length &&
        legacy.every(v => node.polygonVertices.some(p => distance(v,p) < 1e-5))) {
        surface = junctionSurface({...node,polygonVertices:layout.vertices},layout)
      }
    }
    if (layout && surface) {
      layouts.set(node.id, layout)
      roadRenderer.updateIntersectionSurface(node.id, surface)
    } else {
      roadRenderer.updateIntersectionPolygon(node.id, node.polygonVertices, node.elevation)
    }
  }
  for (const node of nodes.values()) roadRenderer.updateJunctionDetails(node,segments)
  if (partial) {
    for (const id of adjacent) roadRenderer.addSegment(segments.get(id)!,segments)
    return adjacent
  }
  for (const seg of segments.values()) roadRenderer.addSegment(seg,segments)
}

function focusJunction({ nodeId }: { nodeId: string }) {
  const node = roadStore.nodes.get(nodeId)
  if (!node) return
  const { target, spherical } = cameraControls.state
  target.set(node.position.x, node.elevation, node.position.y)
  spherical.set(85, Math.PI / 8, 0)
  cameraControls.updateCamera()
}

function fitTemplate({viaduct}: {viaduct?:boolean}): void {
  const camera = cameraRef.value
  if (!camera || !roadStore.nodes.size) return cameraControls.reset()
  const points = Array.from(roadStore.nodes.values(), node =>
    new THREE.Vector3(node.position.x, node.elevation, node.position.y))
  for (const segment of roadStore.segments.values()) {
    for (const p of segment.centerLine) points.push(new THREE.Vector3(p.x, segment.elevation.startZ, p.y))
  }
  const sphere = new THREE.Sphere().setFromPoints(points)
  const { target, spherical } = cameraControls.state
  target.copy(sphere.center)
  const halfFov = Math.atan(Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * Math.min(1, camera.aspect))
  const radius = sphere.radius + 12
  spherical.set(THREE.MathUtils.clamp(radius / Math.sin(halfFov), 40, 2000), Math.PI / 6, 0)
  // 桥头样例向四周伸出长引道。按投影边界留白，避免近端被底栏截断。
  if (roadStore.segments.has('gannan') || roadStore.segments.has('bayi')) {
    const phi=.38, tan=Math.tan(THREE.MathUtils.degToRad(camera.fov/2))
    const distance=points.reduce((max,p)=>{
      const x=p.x-target.x,y=p.y-target.y,z=p.z-target.z
      const extent=Math.max(Math.abs(x)/camera.aspect,Math.abs(y*Math.sin(phi)-z*Math.cos(phi)))
      return Math.max(max,y*Math.cos(phi)+z*Math.sin(phi)+extent*1.12/tan)
    },40)
    spherical.set(Math.min(2000,distance),phi,0)
  }
  if (viaduct) {
    // 沿主线斜看，避免俯视时高架完全遮住桥下十字。按画幅给近端留白。
    target.x -= sphere.radius*.32
    spherical.set(Math.min(2000,radius*.98/Math.min(1,camera.aspect)),1.29,-1.27)
  }
  cameraControls.updateCamera()
}

// 同一轮有其他拓扑修改时仍走全网重建。桥墩避让依赖其他道路宽度，也保留全网路径。
let pendingSection: { segmentId: string; version: number } | undefined
function onSectionChanged({ segmentId }: { segmentId: string }): void {
  pendingSection = { segmentId, version: roadStore.topologyVersion }
}

function syncRendererWithStore(sectionId?: string): void {
  const { nodes, segments } = roadStore
  const section = sectionId && segments.get(sectionId)
  const start = section && nodes.get(section.startNodeId)
  const end = section && nodes.get(section.endNodeId)
  let changed: Set<string> | undefined
  if (start && end && !Array.from(segments.values()).some(s => s.elevation?.mode === 'BRIDGE')) {
    // 两端切口会改变相邻路面长度，包括其另一端的停止线位置。
    const ends = new Map([[start.id, start], [end.id, end]])
    changed = renderNetwork(ends, segments, true)
    const neighbors = new Set<string>()
    for (const node of ends.values()) for (const id of node.connectedSegmentIds) {
      const seg = segments.get(id)!
      neighbors.add(seg.startNodeId === node.id ? seg.endNodeId : seg.startNodeId)
    }
    for (const id of neighbors) {
      const node = nodes.get(id)
      if (!ends.has(id) && node?.controlMode === 'TRAFFIC_LIGHT') roadRenderer.updateJunctionDetails(node, segments)
    }
  } else {
    renderNetwork(nodes, segments)
  }
  syncEvaluation()
  updateTrafficLightRender()
  decalRenderer.syncAllDecals(changed)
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
        seg.elevation,
      )
      if (!sceneRef.value) return
      if (roadStore.getSegment(seg.id) !== seg) continue
      roadStore.rebuildSegmentMeshData(seg.id, meshData)
      roadRenderer.addSegment(seg,roadStore.segments)
    } catch {
      // fallback geometry 已在 syncRendererWithStore 中设置，无需额外处理
    }
  }

  // 重建路口多边形和贴花
  if (!sceneRef.value) return
  syncEvaluation()
  updateTrafficLightRender()
  decalRenderer.syncAllDecals()
}

function onContextMenu(event: MouseEvent): void {
  event.preventDefault()
  if (roadTool.value) { toolPicks.value.pop(); return }
  if (editorStore.activeTool==='LANE_RESTRICTION') return cancelDivider()
  cancelNodeGesture()
  cancelCurveEdit()
  if (editorStore.activeTool === 'ROAD_DRAW' || editorStore.activeTool === 'NODE_ADJUST') return
  roadStore.cancelDrawing()
  curveEnd.value = null
  clearPreview()
  clearLaneConnectorState()
  updateLaneAnchorMeshes()
  clearMeasureState()
  clearNodeAdjustState()
  cancelDeleteGesture()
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
  // 删除后节点仍选中。连续按键和仿真期间也不能回落到删除路口及相连道路。
  if (editorStore.activeTool==='TRAFFIC_LIGHT' && (event.key==='Delete' || event.key==='Backspace')) {
    event.preventDefault()
    if (!event.repeat && mapSignal.value) void signalMap.value?.removeSignal()
    return
  }
  if (event.key==='Escape' && mapSignal.value) {
    editorStore.setActiveTool('SELECT')
    return
  }
  if (editorStore.activeTool==='ENVIRONMENT') {
    if (event.key==='Delete' || event.key==='Backspace') {
      event.preventDefault()
      if (!event.repeat && !environmentBrush.value?.clearPreview()) environmentBrush.value?.remove()
      return
    }
    if (event.key==='Escape') {
      if (!environmentBrush.value?.clearPreview()) editorStore.setActiveTool('SELECT')
      return
    }
    if ((event.ctrlKey || event.metaKey) && ['z','y'].includes(event.key.toLowerCase())) {
      if (environmentBrush.value?.clearPreview()) return event.preventDefault()
    }
  }
  if (roadTool.value && event.key==='Enter') {
    event.preventDefault()
    void applyTool()
    return
  }
  if ((event.ctrlKey || event.metaKey) && ['z','y'].includes(event.key.toLowerCase())) cancelNodeGesture()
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
    if (editMode.value) {
      editMode.value = null
      return
    }
    if (editorStore.activeTool==='LANE_RESTRICTION') {
      if (dividerStart.value || lineDraft.value) return cancelDivider()
      editorStore.setActiveTool('SELECT')
    }
    if (curveEdit.value) {
      cancelCurveEdit()
      return
    }
    // 画路：先取消未确认段（回 Hover），再次 Esc 退出工具
    if (editorStore.activeTool === 'ROAD_DRAW') {
      cancelOrExitDrawing()
      return
    }
    cancelNodeGesture()
    roadStore.cancelDrawing()
    curveEnd.value = null
    clearPreview()
    clearLaneConnectorState()
    updateLaneAnchorMeshes()
    clearMeasureState()
    arrowPickerVisible.value = false
    trPickerVisible.value = false
    cancelDeleteGesture()
  } else if ((event.ctrlKey || event.metaKey) && event.key === 'z' && !event.shiftKey) {
    event.preventDefault()
    // 画路：先取消未确认段，未确认段不存在时才撤销上一段
    if (dividerStart.value || lineDraft.value) return cancelDivider()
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
    if (event.repeat) return
    const mode = roadStore.drawingContext.currentElevationMode
    if (mode === 'ANARCHY') roadStore.setElevationMode(previousMode)
    else {
      previousMode = mode
      roadStore.setElevationMode('ANARCHY')
    }
    if (lastDrawRaw && editorStore.activeTool === 'ROAD_DRAW') updateDrawPreview(lastDrawRaw, false)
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
    if (event.repeat || boxSelectStart.value || toolRings.value.length) return
    emit('request-delete', {
      segmentIds: [...roadStore.selectedSegmentIds], nodeIds: [...roadStore.selectedNodeIds],
    })
  } else if (editorStore.activeTool === 'NODE_ADJUST' && ['w','e','r'].includes(event.key.toLowerCase()) && !event.ctrlKey && !event.metaKey && !event.altKey && !isEditableTarget(event)) {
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

// WebGL 默认不保留帧缓冲。按当前相机重绘并同步取图，隔离非窗末的车辆和导航。
function captureHeatmap() {
  const state = renderer.state.value
  if (!state || state.renderer.getContext().isContextLost()) throw Error('视口未就绪')
  const { scene, camera, renderer: webgl } = state
  const previous = evaluationStore.evalMode
  const hidden = [...scene.children.filter(o => o.userData.simVehicle || o.name === 'flightLines'),
    ...roadRenderer.trafficLightGroups.values(),neighborhood.group].filter(o => o.visible)
  try {
    for (const object of hidden) object.visible = false
    let mode = previous
    if (mode === 'NONE' || mode === 'LIVE' || !scene.children.some(o => o.name === 'heatmap')) {
      mode = 'VOLUME'
      heatmap.sync(mode, evaluationStore.segmentMetrics, roadRenderer.segmentMeshes)
    }
    if (!scene.children.some(o => o.name === 'heatmap')) throw Error('路网热力图未就绪')
    // 保持相机朝向，用路网包围球调整截图距离，不移动编辑器相机。
    const bounds = new THREE.Box3()
    for (const mesh of roadRenderer.segmentMeshes.values()) bounds.expandByObject(mesh)
    const sphere = bounds.getBoundingSphere(new THREE.Sphere())
    const reportCamera = camera.clone()
    const halfAngle = THREE.MathUtils.degToRad(reportCamera.getEffectiveFOV()/2)
    const distance = sphere.radius * 1.12 / (Math.sin(halfAngle) * Math.min(1,reportCamera.aspect))
    reportCamera.position.copy(sphere.center).addScaledVector(camera.getWorldDirection(new THREE.Vector3()), -distance)
    reportCamera.far = Math.max(reportCamera.far, distance + 2*sphere.radius)
    reportCamera.updateProjectionMatrix()
    webgl.render(scene,reportCamera)
    const canvas = document.createElement('canvas')
    const source = webgl.domElement
    const ratio = Math.min(1, 1400/source.width, 1000/source.height)
    canvas.width = Math.round(source.width*ratio)
    canvas.height = Math.round(source.height*ratio)
    const ctx = canvas.getContext('2d')
    if (!ctx || !canvas.width || !canvas.height) throw Error('无法截取热力图')
    ctx.drawImage(source,0,0,canvas.width,canvas.height)
    const image = canvas.toDataURL('image/jpeg',.92).split(',')[1]
    const legend = mode === 'LOS' ? metricTitle.value + '    绿 A 至红 F'
      : mode === 'DELAY' ? metricTitle.value + (evaluationStore.estimateBySpeed ? '    绿 0% 至红 100%' : '    绿 0 至红 80')
      : heatScales[mode].title + (mode === 'SPEED' ? '    红 0 至绿 20' : '    绿 0 至红 ' + heatScales[mode].max)
    return { image, legend }
  } finally {
    for (const object of hidden) object.visible = true
    heatmap.sync(previous, mapMetrics.value, roadRenderer.segmentMeshes, liveCounts.value)
    webgl.render(scene,camera)
  }
}
defineExpose({captureHeatmap})

function syncEvaluation() {
  const mode = evaluationStore.evalMode
  heatmap.sync(mode, mapMetrics.value, roadRenderer.segmentMeshes, liveCounts.value)
  const badges = losBadges.value
  if (!badges) return
  badges.clearLOSBadges()
  if (mode !== 'LOS' || evaluationStore.estimateBySpeed) return
  for (const [id, result] of evaluationStore.results) {
    const node = roadStore.getNode(id)
    if (node) badges.updateLOSBadge(id, node.position.x, node.position.y, node.elevation, result.grade)
  }
}

watch([() => evaluationStore.evalMode, mapMetrics, () => evaluationStore.results, liveCounts], syncEvaluation)

watch(
  [() => roadStore.topologyVersion, () => trafficRuleStore.ruleVersion],
  ([version, rules], [previous, previousRules]) => {
    if (version === previous) {
      decalRenderer.syncAllDecals()
      updateLaneConnectorMeshes()
      updateTrafficLightRender()
      return
    }
    const section = pendingSection
    pendingSection = undefined
    const singleUpgrade = version === previous + 1 && rules === previousRules + 1 && section?.version === version
    syncRendererWithStore(singleUpgrade ? section.segmentId : undefined)
    arrowPickerVisible.value = trPickerVisible.value = false
    if (editorStore.activeTool === 'LANE_CONNECTOR' || editorStore.activeTool === 'LANE_ARROW') {
      clearLaneConnectorState()
      updateLaneAnchorMeshes()
    }
    updateLaneConnectorMeshes()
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
watch([() => editorStore.activeTool, () => roadStore.topologyVersion, markingBrush, brushMode, junctionTool, lineType,
  markingOverrides, () => trafficRuleStore.crossings, () => editorStore.historySessionId],cancelDivider)
watch([() => editorStore.activeTool, () => nodeAdjustStore.gizmoMode], cancelNodeGesture)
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
    if (editorStore.activeTool !== 'LANE_ARROW') arrowPickerVisible.value = false
    if (editorStore.activeTool !== 'TURN_RESTRICTION') trPickerVisible.value = false
    // 切换工具时立即丢弃未确认段
    if (editorStore.activeTool !== 'ROAD_DRAW') clearDrawInteraction()
    if (editorStore.activeTool !== 'LANE_CONNECTOR') {
      clearLaneConnectorState()
    }
    updateLaneConnectorMeshes()
    if (editorStore.activeTool !== 'NODE_ADJUST') clearNodeAdjustState()
    updateLaneAnchorMeshes()
    updateNodeAdjustVisuals()
  },
)

const showNodeMarkers = computed(()=>simStore.state==='IDLE' &&
  !(editorStore.activeTool==='LANE_RESTRICTION' && brushMode.value==='junction'))
watch(showNodeMarkers, visible=>{
  for (const marker of roadRenderer.nodeMarkers.values()) marker.visible = visible
})

/** Clear evaluation data when simulation resets */
watch(
  () => simStore.state,
  (newState) => {
    groundGrid.setAxesVisible(newState==='IDLE')
    if (newState === 'IDLE') {
      updateTrafficLightRender()
      vehicleRenderer.clear()
      evaluationStore.clear()
      syncEvaluation()
    }
  },
)

watch(()=>mapSignal.value?.node.id,()=>{
  updateAngleAnnotations()
  updateTrafficLightRender(false)
})
watch(()=>editorStore.signalStepId,()=>updateTrafficLightRender(false))

/** Sync traffic light 3D models with store data */
function updateTrafficLightRender(refresh = true): void {
  const models = roadRenderer.signals
  if (refresh) {
    const live = new Set(Array.from(trafficRuleStore.trafficLights.values(), l=>l.nodeId))
    for (const id of models.groups.keys()) {
      if (!live.has(id) || roadStore.getNode(id)?.controlMode !== 'TRAFFIC_LIGHT') models.remove(id)
    }
  }
  for (const light of trafficRuleStore.trafficLights.values()) {
    const node = roadStore.getNode(light.nodeId)
    if (!node || node.controlMode !== 'TRAFFIC_LIGHT') continue
    if (refresh) models.rebuild(node, roadRenderer.layouts.get(node.id), roadStore.segments,
      trafficRuleStore.movements.junctions.get(node.id))
    const frame = simStore.signals.get(light.nodeId)
    const preview = mapSignal.value?.light.id===light.id
    const step = preview ? previewStep(light,editorStore.signalStepId) : light.steps[frame?.stepIndex ?? light.currentStepIndex]
    models.updates.get(node.id)?.(step,preview ? 'GREEN' : frame?.phase ?? 'GREEN')
  }
}

// 断面草稿重算两端的临时切口，不改工程或历史。关闭、切换工具或拒绝提交时恢复当前 Store 中的路面。
watch(
  () => {
    if (!csEditor.previewDirty || !csEditor.profile || editorStore.activeTool !== 'SELECT' ||
      !editorStore.panelState.leftPanelOpen || roadStore.selectedSegmentIds.size !== 1) return
    const segment = roadStore.getSegment([...roadStore.selectedSegmentIds][0])
    if (!segment) return
    return { segment, profile: csEditor.profile, version: roadStore.topologyVersion }
  },
  (draft, previous) => {
    if (previous && previous.segment.id !== draft?.segment.id) syncRendererWithStore()
    if (!draft) return
    const {segment, profile} = draft
    const segments = new Map(roadStore.segments)
    segments.set(segment.id, {...segment, profile, meshData: undefined})
    const ends = new Map<string,RoadNode>()
    try {
      for (const id of [segment.startNodeId, segment.endNodeId]) {
        const node = roadStore.getNode(id)
        if (!node) continue
        ends.set(id, node.connectedSegmentIds.length > 1 && profile.totalWidth !== segment.profile.totalWidth
          ? sectionBoundary(node, roadStore.nodes, roadStore.segments, segments) : node)
      }
    } catch {
      // 无法保留手动调整时不绘制错位草稿，确认时由命令给出具体原因。
      syncRendererWithStore()
      return
    }
    renderNetwork(ends, segments, true)
  },
  { flush: 'post' },
)

onMounted(() => {
  // renderer.state.value is already set by the composable's own onMounted
  vehicleRenderer.init(simStore.runtime.specs)
  groundGrid.init()
  groundGrid.setMask('terrain',terrain.value)
  scheduleNeighborhood()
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
  containerRef.value?.addEventListener('pointercancel', onPointerLeave)
  // 滚轮调整高程：捕获阶段拦截，避免相机缩放抢先处理
  containerRef.value?.addEventListener('wheel', onWheel, { capture: true, passive: false })
  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('keyup', onKeyUp)
  window.addEventListener('blur', onPointerLeave)
  storeEventBus.on('road-network:segment-upgraded', onSectionChanged)
  storeEventBus.on('scene:mesh-rebuild-needed', onMeshRebuildNeeded)
  storeEventBus.on('scene:fit-template', fitTemplate)
  storeEventBus.on('scene:focus-junction', focusJunction)
  // 初次打开或另存重开时，工程加载完成后才挂载视口，之前发出的重建事件无法收到。
  void onMeshRebuildNeeded()
  renderer.startRenderLoop(() => {
    neighborhood.update(cameraRef.value)
    if (trafficLabels.value && cameraRef.value) trafficLabels.value.update(cameraRef.value)
    if (laneSigns.value && cameraRef.value) laneSigns.value.update(cameraRef.value)
    if (signalMap.value && cameraRef.value) signalMap.value.update(cameraRef.value)
    positionCurveGuide()
    roadTools.project()
    if (simStore.state === 'RUNNING') {
      if (!simTickInFlight) {
        simTickInFlight = true
        void simStore.tick().then(frame => {
          if (!frame) return
          // 只读取已发布的批次，避免共享缓冲写入中途读到新位置和旧车数。
          const { paths, ids } = vehiclePaths.value
          vehicleRenderer.updateFromBuffer(simStore.getVehicleView(), frame.vehicleCount, paths, ids)
          updateTrafficLightRender(false)
        }).catch((error: unknown) => {
          editorStore.setError(error instanceof Error ? '仿真暂停：' + error.message : '仿真计算失败，已暂停')
        }).finally(() => {
          simTickInFlight = false
        })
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
  containerRef.value?.removeEventListener('pointercancel', onPointerLeave)
  containerRef.value?.removeEventListener('wheel', onWheel, { capture: true })
  window.removeEventListener('keydown', onKeyDown)
  window.removeEventListener('keyup', onKeyUp)
  window.removeEventListener('blur', onPointerLeave)
  storeEventBus.off('road-network:segment-upgraded', onSectionChanged)
  storeEventBus.off('scene:mesh-rebuild-needed', onMeshRebuildNeeded)
  storeEventBus.off('scene:fit-template', fitTemplate)
  storeEventBus.off('scene:focus-junction', focusJunction)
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
  dividerHighlight.dispose()
  dividerMarker.dispose()
  previewNearLimitMaterial.dispose()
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
  exitMaterial.dispose()
  conflictMaterial.dispose()
  laneConnectorMaterial.dispose()
  automaticLinkMaterial.dispose()
  nodeAdjustVertexGeometry.dispose()
  nodeAdjustVertexMaterial.dispose()
  nodeAdjustOutlineMaterial.dispose()
  // FR2.2: tangent handle resources
  tangentHandleGeometry.dispose()
  tangentHandleMaterial.dispose()
  tangentLineMaterial.dispose()
  vehicleRenderer.dispose()
  decalRenderer.dispose()
  roadRenderer.dispose()
  groundGrid.dispose()
  neighborhood.clear()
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
  width: max-content;
  max-width: 94%;
  box-sizing: border-box;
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
.marking-brush { gap: 5px; width: max-content; max-width: 95%; flex-wrap: wrap; justify-content: center; }
.draw-heights { flex-wrap: wrap; justify-content: center; width: max-content; max-width: 94%; }
.draw-heights span { color: #aad8ff; font-size: 12px; }
.draw-heights input:disabled { color: #a9b5c4; opacity: .8; }
.brush-separator { height: 22px; border-left: 1px solid #516584; margin: 0 3px; }
.marking-brush button { background: #222f42; }
.marking-brush button[aria-pressed=true] { background: #185f9d; border-color: #66b9ff; }
.tool-actions {
  display:flex; align-items:center; justify-content:center; gap:8px; flex-wrap:wrap;
  width:100%; padding-top:7px; border-top:1px solid #38475e; font-size:12px;
}
.tool-result { white-space:normal; color:#71ebd9; }
.tool-result.invalid { color:#ffbe85; }
.tool-actions .tool-apply { background:#1665ae; border-color:#68bbff; }
.tool-preview { position:absolute; inset:0; width:100%; height:100%; pointer-events:none; z-index:4; }
.tool-preview polyline { fill:none; stroke:#48ffe0; stroke-width:3; stroke-linejoin:round; }
.tool-preview polyline.branch { stroke:#c1d3ea; stroke-width:2; stroke-dasharray:6 5; }
.ring-guide { stroke:#ffc763; fill:#ffae32; }
.ring-guide line { stroke-width:2; stroke-dasharray:4 4; }
.ring-guide .radius-handle { stroke:#fff4d5; stroke-width:2; cursor:grab; pointer-events:all; touch-action:none; }
.ring-guide .radius-handle:active { cursor:grabbing; }
.tool-preview rect { fill:#0b4352; stroke:#76ffdf; stroke-width:2; }
.tool-preview text { fill:white; font-size:12px; font-weight:600; }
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
  z-index: 4;
  bottom: 16px;
  right: 16px;
  width: 236px;
  padding: 10px 12px;
  background: rgba(20, 22, 28, 0.85);
  color: #eee;
  border-radius: 6px;
  font-size: 12px;
}
.flight-key { display: grid; gap: 6px; }
.flight-key label, .type-key { display: flex; justify-content: space-between; align-items: center; }
.flight-key select { background: #262d38; border: 1px solid #566175; border-radius: 4px; color: #fff; padding: 3px; }
.viewport-legend small { display: block; color: #b9c2d1; margin-top: 5px; font-size: 11px; }
.delay-scope { margin-top:7px; border:1px solid #536985; background:#203248; color:#cce6ff; border-radius:4px; padding:4px 8px; cursor:pointer; }
.flight-key + .legend-title { margin-top: 10px; border-top: 1px solid #485161; padding-top: 8px; }
.legend-title { margin-bottom: 6px; font-weight: 600; }
.legend-bar {
  height: 8px;
  border-radius: 4px;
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
  justify-content: space-between;
  margin-top: 4px;
}
.grade-column { display:grid; justify-items:center; gap:4px; }
.grade-count { font-size:11px; color:#e5ecf6; font-variant-numeric:tabular-nums; }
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
.los-cell[data-grade='C'] { color: #1f232b; }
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
