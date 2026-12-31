<template>
  <aside class="right-panel" :class="{ collapsed: !editor.panelState.rightPanelOpen }">
    <div class="panel-tabs">
      <button class="collapse-btn" @click="toggleCollapse" title="收起面板">
        <ChevronRightIcon :size="14" />
      </button>
      <button
        v-for="tab in tabs"
        :key="tab.id"
        class="tab-btn"
        :class="{ active: editor.panelState.propertiesTab === tab.id }"
        :title="tab.title"
        @click="editor.setPanelState({ propertiesTab: tab.id })"
      >
        <component :is="tab.icon" :size="13" />
        <span class="tab-label">{{ tab.label }}</span>
      </button>
    </div>

    <div v-if="editor.panelState.propertiesTab !== 'evaluation'" class="panel-body">
      <section v-if="rampJoins.length && editor.panelState.propertiesTab !== 'validation'" class="prop-group">
        <h3 class="prop-title">接合匝道端点</h3>
        <p class="corner-tip">移动所选匝道的一端，接到附近路端并匹配高程。目标道路保持原位。</p>
        <button v-for="{source,target,host,start,gap} in rampJoins" :key="source.id + ':' + target.id"
          class="join-ramp" type="button"
          @click="executePanelCommand(new JoinRampCommand(source.connectedSegmentIds[0], source.id, target.id))">
          {{ start ? '起点' : '终点' }}接至 {{ host.profile.name }} · {{ target.elevation.toFixed(2) }} m
          <small>坐标 ({{ target.position.x.toFixed(1) }}, {{ target.position.y.toFixed(1) }}) · 平移 {{ gap.toFixed(1) }} m</small>
        </button>
      </section>
      <section v-if="editor.panelState.propertiesTab === 'validation'" class="prop-group">
        <h3 class="prop-title">规则校验</h3>
        <div class="val-header">
          <button class="primary-btn val-run-btn" @click="onRunValidation">运行验证</button>
          <span v-if="valResult" class="val-summary">
            {{ valErrorCount }} 错误 / {{ valWarningCount }} 警告
          </span>
        </div>
        <div v-if="valResult && valResult.issues.length === 0" class="val-ok">所有规则验证通过</div>
        <ul v-else class="val-list">
          <li
            v-for="(issue, index) in valSortedIssues"
            :key="index"
            class="val-item"
            :class="issue.severity"
          >
            <span class="val-severity">
              <CircleXIcon v-if="issue.severity === 'error'" :size="12" />
              <TriangleAlertIcon v-else :size="12" />
            </span>
            <span class="val-msg">{{ issue.message }}</span>
            <button v-if="issue.nodeId && road.nodes.has(issue.nodeId)" class="locate" @click="locate(issue)">定位</button>
          </li>
        </ul>
      </section>
      <div v-else-if="!selectedSegment && !selectedNode" class="placeholder">
        <MousePointerClickIcon :size="24" />
        <span>请在视口中选择一个对象</span>
      </div>

      <section v-else-if="selectedSegment" class="prop-group">
        <h3 class="prop-title">道路段</h3>
        <div class="prop-row">
          <label>ID</label>
          <span class="mono">{{ selectedSegment.id.slice(0, 8) }}…</span>
        </div>
        <div class="prop-row">
          <label>长度 (m)</label>
          <span>{{ selectedSegment.length.toFixed(1) }}</span>
        </div>
        <div class="prop-row">
          <label>是否曲线</label>
          <input
            type="checkbox"
            :checked="selectedSegment.isCurved"
            @change="onSegmentCurvedChange"
          />
        </div>
        <div class="prop-row">
          <label>高程模式</label>
          <select :value="selectedSegment.elevation.mode" @change="onElevationModeChange">
            <option value="GROUND">地面</option>
            <option value="BRIDGE">桥梁</option>
            <option value="TUNNEL">隧道</option>
            <option value="ANARCHY">自由</option>
          </select>
        </div>
        <div class="prop-row">
          <label>起点高程</label>
          <input
            type="number"
            step="0.5"
            :value="selectedSegment.elevation.startZ"
            @change="onElevationStartChange"
          />
        </div>
        <div class="prop-row">
          <label>终点高程</label>
          <input
            type="number"
            step="0.5"
            :value="selectedSegment.elevation.endZ"
            @change="onElevationEndChange"
          />
        </div>

        <h4 class="sub-title">车道</h4>
        <ul class="lane-list">
          <li v-for="(lane, i) in selectedSegment.profile.lanes" :key="lane.id" class="lane-row">
            <span class="lane-idx">{{ i + 1 }}</span>
            <span class="lane-type">{{ laneTypeLabel(lane.type) }}</span>
            <span class="lane-dir">{{ directionLabel(lane.direction) }}</span>
            <span class="lane-w">{{ lane.width.toFixed(1) }} m</span>
          </li>
        </ul>

        <h4 class="sub-title">车道规则 · 限速 km/h</h4>
        <div v-for="{ lane, rule } in selectedLaneRules" :key="lane.id" class="rule-row">
          <span class="mono">{{ lane.index + 1 }}</span>
          <input
            type="number"
            min="5"
            max="120"
            step="1"
            aria-label="限速 km/h"
            :value="rule.speedLimit"
            @change="onLaneSpeedChange(lane.id, $event)"
          />
          <select aria-label="车道标线" :value="rule.markingRanges?.length ? 'PARTIAL' : rule.markingType"
            title="选取线型会覆盖整段标线" @change="onLaneMarkingChange(lane.id, $event)">
            <option v-if="rule.markingRanges?.length" disabled value="PARTIAL">分段标线</option>
            <option value="DASHED_WHITE">白虚线</option>
            <option value="SOLID_WHITE">白实线</option>
            <option value="SOLID_YELLOW">黄实线</option>
            <option value="DASHED_YELLOW">黄虚线</option>
            <option value="DOUBLE_SOLID_YELLOW">双黄线</option>
            <option value="NONE">无</option>
          </select>
          <label class="mini-check">
            <input
              type="checkbox"
              :checked="rule.isBusOnly"
              @change="onLaneBusOnlyChange(lane.id, $event)"
            />
            公交专用
          </label>
          <div class="vehicles">
            <span>准入</span>
            <label v-for="type in vehicleTypes" :key="type" class="mini-check">
              <input type="checkbox" :value="type" :checked="rule.allowedVehicleTypes.includes(type)"
                @change="onVehicleChange(rule, type, $event)" />
              {{ vehicleLabels[type] }}
            </label>
            <button v-if="rules.laneRestrictions.has(lane.id)" class="locate"
              @click="executePanelCommand(new SetLaneRestrictionCommand({ laneId: lane.id, reset: true }))">恢复断面默认</button>
          </div>
        </div>

        <h4 class="sub-title">车道连接</h4>
        <ul v-if="segmentConnectors.length" class="connector-list">
          <li v-for="conn in segmentConnectors" :key="conn.id" class="connector-row">
            <span class="mono">{{ laneLabel(conn.fromLaneId) }} → {{ laneLabel(conn.toLaneId) }}</span>
            <span v-if="!rules.laneConnectors.has(conn.id)" class="auto-link">自动</span>
            <button v-else class="conn-delete" title="删除连接" @click="removeConnector(conn.id)"><XIcon :size="12" /></button>
          </li>
        </ul>
        <p v-else class="no-connectors">暂无连接器</p>

        <ul v-if="orphanArrows.length" class="arrow-list">
          <li v-for="arrow in orphanArrows" :key="arrow.nodeId + arrow.laneId" class="arrow-row">
            {{ laneLabel(arrow.laneId) }} · 无效箭头
            <button class="conn-delete" title="删除箭头" @click="removeArrow(arrow.nodeId, arrow.laneId)"><XIcon :size="12" /></button>
          </li>
        </ul>

        <div class="prop-actions">
          <button class="primary-btn" @click="applyActiveProfile"><ArrowUpIcon :size="14" /> 应用当前断面</button>
          <button class="danger-btn" @click="deleteSelected"><Trash2Icon :size="14" /> 删除该路段</button>
        </div>
      </section>

      <section v-else-if="selectedNode" class="prop-group">
        <h3 class="prop-title">节点</h3>
        <div class="prop-row">
          <label>ID</label>
          <span class="mono">{{ selectedNode.id.slice(0, 8) }}…</span>
        </div>
        <div class="prop-row">
          <label>位置</label>
          <span>({{ selectedNode.position.x.toFixed(1) }}, {{ selectedNode.position.y.toFixed(1) }})</span>
        </div>
        <div class="prop-row">
          <label>高程 (m)</label>
          <input
            type="number"
            step="0.5"
            :value="selectedNode.elevation"
            @change="onNodeElevationChange"
          />
        </div>
        <div class="prop-row">
          <label>控制方式</label>
          <select aria-label="控制方式" :value="selectedNode.controlMode" @change="onControlModeChange">
            <option value="NONE">无控</option>
            <option value="YIELD">让行</option>
            <option value="TRAFFIC_LIGHT">信号灯</option>
            <option value="ROUNDABOUT">环岛</option>
          </select>
        </div>
        <div class="prop-row">
          <label>连接段</label>
          <span>{{ selectedNode.connectedSegmentIds.length }} 条</span>
        </div>

        <label v-if="showStraightOption" class="prop-row">
          显示直行辅助线
          <input type="checkbox" :checked="!selectedNode.hideStraightGuides"
            @change="executePanelCommand(new SetJunctionMarkingsCommand(selectedNode.id, {hideStraight: !selectedNode.hideStraightGuides}))" />
        </label>
        <TrafficLightEditor v-if="selectedLight" :key="selectedLight.id" :light="selectedLight"
                            :focus-id="focusSignal" />
        <template v-if="selectedNode.connectedSegmentIds.length > 1">
          <h4 class="sub-title">路口形状</h4>
          <div class="prop-row">
            <label for="corner-radius">圆角半径 (m)</label>
            <input id="corner-radius" type="number" min="0" max="50" step="0.5"
              :value="cornerRadius" placeholder="多值" @change="setRadius" />
          </div>
          <p class="corner-tip">统一设置会重置切线方向。空间不足时缩小圆角。按 N 可逐角调整。</p>
          <button type="button" @click="executePanelCommand(new AdjustNodeCommand(selectedNode.id, { kind: 'reset' }))">重置路口形状</button>
        </template>
        <h4 class="sub-title">转向限制</h4>
        <ul v-if="nodeTurnRestrictions.length" class="connector-list">
          <li v-for="tr in nodeTurnRestrictions" :key="`${tr.fromSegmentId}:${tr.toSegmentId}:${tr.restriction}`" class="connector-row">
            <span class="mono">{{ segShort(tr.fromSegmentId) }} → {{ segShort(tr.toSegmentId) }}: {{ restrictionLabel(tr.restriction) }}</span>
            <button class="conn-delete" title="删除限制" @click="removeTurnRestriction(tr)"><XIcon :size="12" /></button>
          </li>
        </ul>
        <p v-else class="no-connectors">暂无转向限制</p>

        <h4 class="sub-title">人行横道</h4>
        <p v-if="rules.legacyCrosswalks.has(selectedNode.id)" class="no-connectors">
          旧工程已开启，未指定方位。请选择下方路臂或
          <button class="locate" @click="executePanelCommand(new ClearLegacyCrosswalkCommand(selectedNode.id))">关闭横道</button>
        </p>
        <div class="crosswalk-grid">
          <label v-for="pos in crosswalkPositions" :key="pos" class="crosswalk-item">
            <input
              type="checkbox"
              :disabled="!arms.get(pos) && !crosswalkAt(pos)?.isActive"
              :checked="crosswalkAt(pos)?.isActive ?? false"
              @change="onCrosswalkToggle(pos, $event)"
            />
            {{ crosswalkPositionLabel(pos) }}
            <span v-if="!arms.get(pos)" class="blocked">{{ arms.has(pos) ? '多路臂' : '无路臂' }}</span>
          </label>
        </div>
      </section>

      <section v-if="approaches.length && editor.panelState.propertiesTab !== 'validation'" class="prop-group">
        <h3 class="prop-title">进口车道与允许出口</h3>
        <div v-for="row in approaches" :key="row.nodeId + row.lane.id" class="approach"
             :data-lane="row.lane.id" :data-node="row.nodeId"
             :class="{ focused: focusLane === row.lane.id && focusNode === row.nodeId && !focusExit }">
          <strong :title="row.lane.id">{{ laneLabel(row.lane.id) }} · {{ row.manual ? '手动' : '自动' }}</strong>
          <button v-if="row.manual" class="reset-arrow" @click="removeArrow(row.nodeId, row.lane.id)">恢复自动</button>
          <div>路口 {{ row.nodeId.slice(0, 6) }} · {{ row.directions.map(d => turnLabel[d]).join('、') || '无箭头' }}</div>
          <div v-if="!row.exits.length" class="blocked">无允许出口</div>
          <div v-for="m in row.movements" :key="m.link.id" :title="m.link.toLaneId"
               :class="{ blocked: m.banned || m.excluded }">
            → {{ laneLabel(m.link.toLaneId) }} · {{ turnLabel[m.direction] }}
            {{ m.automatic ? '自动衔接' : '手动连接' }}
            {{ m.banned ? '禁转' : m.excluded ? '箭头排除' : '' }}
          </div>
        </div>
      </section>
      <section v-if="focusExit && editor.panelState.propertiesTab !== 'validation' &&
                    road.lanes.get(focusLane)?.segmentId === selectedSegment?.id" class="prop-group">
        <div class="approach focused blocked" :data-lane="focusLane">
          出口 {{ laneLabel(focusLane) }} · 路口 {{ focusNode.slice(0, 6) }} 无可达进口
        </div>
      </section>

    </div>

    <div v-else class="panel-body">
      <section class="prop-group">
        <h3 class="prop-title">评估指标</h3>
        <button class="report-link" @click="emit('reports')">导出 CSV、PDF 与查看归档</button>
        <template v-if="simState === 'RUNNING' && evalStore.segmentMetrics.size === 0 && evalStore.results.size === 0">
          <div class="eval-loading"><LoaderIcon :size="16" class="spin" /> 仿真运行中，正在采集数据…</div>
        </template>
        <template v-else-if="evalStore.segmentMetrics.size === 0 && evalStore.results.size === 0">
          <div class="val-ok">请先运行仿真以生成评估数据</div>
        </template>
        <template v-else>
          <p class="corner-tip">统计时段 {{ simStore.stats.windowEnd - METRIC_WINDOW_SECONDS }}–{{ simStore.stats.windowEnd }} s · 每 {{ METRIC_WINDOW_SECONDS }} 秒更新</p>
          <p v-if="evalStore.estimateBySpeed" class="corner-tip">基准取限速、期望速度和车型上限中最低值。按车秒加权计算速度比，含起步影响。取满 1 车秒中速度比最低的车道，均不足时取样本最长者。LOS 仅供参考，导出表保留信控口径。</p>
          <p v-else class="corner-tip">按本窗通过信控口的车辆估计延误，含跨窗等待。无样本显示 —，不评级。</p>
          <template v-if="evalSelectedSegmentMetric">
            <h4 class="sub-title">选中路段 · {{ evalSelectedSegmentMetric.segmentId.slice(-6) }}</h4>
            <div class="prop-row"><label>平均速度</label><span>{{ evalSelectedSegmentMetric.avgSpeed?.toFixed(1) ?? '—' }} m/s</span></div>
            <div class="prop-row"><label>密度</label><span>{{ evalSelectedSegmentMetric.density.toFixed(1) }} veh/km</span></div>
            <div class="prop-row"><label>流量</label><span>{{ evalSelectedSegmentMetric.volume.toFixed(0) }} veh/hr</span></div>
            <div class="prop-row"><label>路段流容比</label><span>{{ evalSelectedSegmentMetric.volumeCapacity.toFixed(2) }}</span></div>
            <div class="prop-row"><label>单道最高流容比</label><span>{{ evalSelectedSegmentMetric.peakLaneRatio.toFixed(2) }}</span></div>
            <div v-if="evalSelectedSegmentMetric.estimate" class="prop-row">
              <label>着色车道 · 速度比</label>
              <span>{{ evalSelectedSegmentMetric.estimate.laneNumber }} 道 · {{ (evalSelectedSegmentMetric.estimate.speedRatio*100).toFixed(1) }}%</span>
            </div>
            <div class="prop-row"><label>{{ evalStore.estimateBySpeed ? '该道延误估算' : '信控延误估计' }}</label><span>{{ delayText(evalSelectedSegmentMetric.delay) }}{{ evalSelectedSegmentMetric.delay === Infinity ? '' : ' 秒/车' }}</span></div>
            <div class="prop-row">
              <label>{{ evalStore.estimateBySpeed ? '路段' : '进口' }} LOS 参考</label>
              <span class="los-grade-inline" :data-grade="evalSelectedSegmentMetric.los">{{ evalSelectedSegmentMetric.los ?? '—' }}</span>
            </div>
            <!-- Per-lane metrics table -->
            <template v-if="evalSelectedLanes.length > 0">
              <h4 class="sub-title">车道级指标</h4>
              <p class="corner-tip">排队为窗末 / 峰值（辆），车速低于 0.5 m/s 计入。流量按车型折算，每道容量按 1800 pcu/h 估算。</p>
              <div class="lane-scroll">
                <table class="lane-metric-table">
                  <thead>
                    <tr><th>#</th><th>速度<br>m/s</th><th>流量<br>pcu/h</th><th>密度<br>辆/km</th><th>排队<br>末/峰</th><th>流容<br>比</th><th>延误<br>秒/车</th><th>LOS</th></tr>
                  </thead>
                  <tbody>
                    <tr v-for="item in evalSelectedLanes" :key="item.laneId">
                      <td>{{ item.index + 1 }}</td>
                      <td>{{ item.avgSpeed?.toFixed(1) ?? '—' }}</td>
                      <td>{{ item.pcuPerHour.toFixed(0) }}</td>
                      <td>{{ item.density.toFixed(1) }}</td>
                      <td>{{ item.currentQueueLen }}/{{ item.maxQueueLen }}</td>
                      <td>{{ item.congestionRatio.toFixed(2) }}</td>
                      <td>{{ delayText(item.avgDelay) }}</td>
                      <td>{{ item.estimate?.grade ?? (item.avgDelay === null ? '—' : delayToLOS(item.avgDelay)) }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </template>
          </template>
          <!-- Selected intersection LOS -->
          <template v-if="evalSelectedIntersectionResult">
            <h4 class="sub-title">交叉口服务水平</h4>
            <div class="prop-row"><label>通过车次</label><span>{{ evalSelectedIntersectionResult.sampleCount }}</span></div>
            <div class="prop-row"><label>信控延误估计</label><span>{{ evalSelectedIntersectionResult.averageDelay.toFixed(1) }} 秒/车</span></div>
            <div class="prop-row"><label>吞吐量</label><span>{{ evalSelectedIntersectionResult.throughput.toFixed(0) }} veh/hr</span></div>
            <div class="prop-row"><label>窗末排队 (辆)</label><span>{{ evalSelectedIntersectionResult.queueLength }}</span></div>
            <div class="prop-row">
              <label>LOS 评级</label>
              <span class="los-grade-inline" :data-grade="evalSelectedIntersectionResult.grade">{{ evalSelectedIntersectionResult.grade }}</span>
            </div>
            <template v-if="evalSelectedIntersectionResult.approachDelays.length > 0">
              <h4 class="sub-title">进口道延误</h4>
              <table class="lane-metric-table">
                <thead>
                  <tr><th>路段</th><th>延误 (秒/车)</th></tr>
                </thead>
                <tbody>
                  <tr v-for="ad in evalSelectedIntersectionResult.approachDelays" :key="ad.fromSegmentId">
                    <td>{{ ad.fromSegmentId.slice(-6) }}</td>
                    <td>{{ ad.delay.toFixed(1) }}</td>
                  </tr>
                </tbody>
              </table>
            </template>
          </template>
          <p v-else-if="selectedNode" class="corner-tip">此节点本窗无信控通行样本。</p>
          <template v-if="evalStore.networkLOS">
            <h4 class="sub-title">路网总览</h4>
            <div class="prop-row">
              <label>路网 LOS</label>
              <span class="los-grade-inline" :data-grade="evalStore.networkLOS">{{ evalStore.networkLOS }}</span>
            </div>
          </template>
          <div v-if="!selectedSegment && !selectedNode" class="val-ok">选择路段或交叉口查看指标</div>
        </template>
      </section>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch, type Component } from 'vue'
import { turnLabel } from '@/services/laneMovements'
import { junctionLayout } from '@/services/junctionGeometry'
import type { ValidationIssue } from '@/types/validation'
import { storeEventBus } from '@/stores/storeEventBus'
import {
  ChevronRightIcon,
  MousePointerClickIcon,
  XIcon,
  CircleXIcon,
  TriangleAlertIcon,
  RulerIcon,
  ShieldIcon,
  BarChart3Icon,
  ScrollTextIcon,
  Trash2Icon,
  ArrowUpIcon,
  LoaderIcon,
} from '@lucide/vue'
import { useEditorStateStore } from '@/stores/editorStateStore'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { delayToLOS } from '@/types/evaluation'
import { delayText } from '@/services/segmentDelay'
import { useEvaluationStore } from '@/stores/evaluationStore'
import { useSimulationStore } from '@/stores/simulationStore'
import { METRIC_WINDOW_SECONDS } from '@/types/simulation'
import { historyStack, type HistorySessionId } from '@/commands/HistoryStack'
import {
  RemoveLaneConnectorCommand,
  SetCrosswalkCommand,
  SetElevationCommand,
  SetLaneArrowCommand,
  SetLaneRestrictionCommand,
  SetNodeControlModeCommand,
  SetTurnRestrictionCommand,
  UpdateNodeCommand,
  AdjustNodeCommand,
  UpdateSegmentCommand,
  UpgradeSegmentCommand,
} from '@/commands/roadCommands'
import { buildSegmentGeometry, rebuildCurvedCenterLine, calculatePolylineLength } from '@/utils/roadGeometry'
import { getProfileById } from '@/utils/roadProfiles'
import TrafficLightEditor from '@/components/panels/TrafficLightEditor.vue'
import { useRuleValidation } from '@/composables/useRuleValidation'
import type { DeleteTargets } from '@/commands/deleteRoadCommand'
import type { ElevationMode, LaneDirection, Point2D, RoadSegment } from '@/types/road-network'
import { ClearLegacyCrosswalkCommand, SetJunctionMarkingsCommand } from '@/commands'
import { JoinRampCommand, rampJoinOptions } from '@/commands/JoinRampCommand'
import { crosswalkArms } from '@/services/crosswalks'
import { defaultRestriction, markingRule, vehicleLabels, vehicleRule, vehicleTypes } from '@/services/laneRestrictions'
import type { VehicleType } from '@/types/simulation'
import type { Crosswalk, LaneRestriction, MarkingType, TurnRestriction } from '@/types/traffic-rule'

const emit = defineEmits<{ reports: []; 'request-delete': [targets: DeleteTargets] }>()
const editor = useEditorStateStore()
const road = useRoadNetworkStore()
const rules = useTrafficRuleStore()
const simStore = useSimulationStore()
const { lastResult: valResult, runValidation } = useRuleValidation()

interface TabDef { id: string; icon: Component; label: string; title: string }
const tabs: TabDef[] = [
  { id: 'geometry',    icon: RulerIcon,      label: '几何', title: '几何属性' },
  { id: 'rules',       icon: ScrollTextIcon, label: '规则', title: '交通规则' },
  { id: 'evaluation',  icon: BarChart3Icon,  label: '评估', title: '评估指标' },
  { id: 'validation',  icon: ShieldIcon,     label: '验证', title: '规则校验' },
]

const selectedSegment = computed<RoadSegment | null>(() => {
  const id = Array.from(road.selectedSegmentIds)[0]
  if (!id) return null
  return road.segments.get(id) ?? null
})

const selectedNode = computed(() => {
  const id = Array.from(road.selectedNodeIds)[0]
  if (!id) return null
  return road.nodes.get(id) ?? null
})

const showStraightOption = computed(() => {
  const node = selectedNode.value
  if (!node || node.connectedSegmentIds.length < 3) return false
  const layout = junctionLayout(node,road.segments)
  return layout && !layout.transition && !layout.drawnRamp
})

const rampJoins = computed(() => {
  const node = selectedNode.value
  const segment = selectedSegment.value ?? (node && road.getSegment(node.connectedSegmentIds[0]))
  return segment ? rampJoinOptions(road,segment,selectedSegment.value ? undefined : node?.id) : []
})

const cornerRadius = computed(() => {
  const corners = selectedNode.value?.tangentHandles?.filter((_,i) => i%3 === 2)
  if (!corners?.length) return '0'
  return corners.every(h => h.length === corners[0].length) ? String(+corners[0].length.toFixed(3)) : ''
})

const selectedLight = computed(() => {
  const node = selectedNode.value
  if (node?.controlMode !== 'TRAFFIC_LIGHT') return null
  return [...rules.trafficLights.values()].find(light => light.nodeId === node.id)
})

const evalStore = useEvaluationStore()
const simState = computed(() => simStore.state)

const evalSelectedSegmentMetric = computed(() => {
  if (!selectedSegment.value) return null
  return evalStore.display.segments.get(selectedSegment.value.id) ?? null
})

const evalSelectedIntersectionResult = computed(() => {
  if (!selectedNode.value) return null
  return evalStore.results.get(selectedNode.value.id) ?? null
})

/** Per-lane metrics for the selected segment, joined with lane index */
const evalSelectedLanes = computed(() => {
  if (!selectedSegment.value) return []
  return road.getLanesBySegment(selectedSegment.value.id).flatMap(lane => {
    const lm = evalStore.display.lanes.get(lane.id)
    return lm ? [{ ...lm, index: lane.index }] : []
  })
})

const selectedLaneRules = computed(() => {
  const segment = selectedSegment.value
  if (!segment) return []
  return road.getLanesBySegment(segment.id).map(lane => ({
    lane, rule: rules.laneRestrictions.get(lane.id) ?? defaultRestriction(lane, segment.profile, simStore.runtime.speedLimit),
  }))
})

const segmentConnectors = computed(() => {
  if (!selectedSegment.value) return []
  const segId = selectedSegment.value.id
  const laneIds = new Set(road.getSegmentLaneIds(segId))
  const {startNodeId,endNodeId} = selectedSegment.value
  const automatic = [startNodeId,endNodeId].flatMap(id=>rules.movements.inferred.get(id) ?? [])
  return [...rules.laneConnectors.values(),...automatic].filter(
    (c) => laneIds.has(c.fromLaneId) || laneIds.has(c.toLaneId),
  )
})

function laneLabel(laneId: string): string {
  const lane = road.lanes.get(laneId)
  return lane ? `${segShort(lane.segmentId)} #${lane.index + 1}` : laneId.slice(0, 6)
}

const approaches = computed(() => {
  const { junctions } = rules.movements
  const segment = selectedSegment.value
  if (!segment) return [...(junctions.get(selectedNode.value?.id ?? '')?.incoming.values() ?? [])]
  return [segment.startNodeId, segment.endNodeId].flatMap(id =>
    [...(junctions.get(id)?.incoming.values() ?? [])].filter(r => r.lane.segmentId === segment.id))
})

const orphanArrows = computed(() => [...road.laneArrows.values()].filter(a =>
  road.lanes.get(a.laneId)?.segmentId === selectedSegment.value?.id &&
  !rules.movements.junctions.get(a.nodeId)?.incoming.has(a.laneId)))

const focusNode = ref('')
const focusLane = ref('')
const focusExit = ref(false)
const focusSignal = ref('')
function locate(issue: ValidationIssue) {
  if (!issue.nodeId) return
  focusNode.value = issue.nodeId
  focusExit.value = issue.checkId === 'DEAD_END_OUTGOING'
  const link = rules.laneConnectors.get(issue.entityId) ?? rules.movements.inferred.get(issue.nodeId)?.find(c=>c.id===issue.entityId)
  const signal = issue.ruleType === 'TRAFFIC_LIGHT' || issue.ruleType === 'SENSOR'
  focusSignal.value = signal ? issue.entityId : ''
  const lane = signal ? undefined : road.lanes.get(link?.fromLaneId ?? issue.entityId)
  focusLane.value = lane?.id ?? ''
  road.clearSelection()
  if (lane) road.selectSegment(lane.segmentId)
  else road.selectNode(issue.nodeId)
  editor.setPanelState({ propertiesTab: 'rules' })
  storeEventBus.emit('scene:focus-junction', { nodeId: issue.nodeId })
  nextTick(() => document.querySelector(signal ? '.light-editor .focused' : '.approach.focused')
    ?.scrollIntoView({ block: 'nearest' }))
}

watch([() => road.topologyVersion, () => rules.ruleVersion], () => {
  focusSignal.value = ''
  focusLane.value = ''
  focusExit.value = false
  if (editor.panelState.propertiesTab === 'validation') runValidation()
  else valResult.value = null
})

function removeArrow(nodeId: string, laneId: string): void {
  void executePanelCommand(new SetLaneArrowCommand({
    laneId,
    nodeId,
    allowedDirections: [],
    isManualOverride: false,
  }))
}

const nodeTurnRestrictions = computed<TurnRestriction[]>(() => {
  if (!selectedNode.value) return []
  const nodeId = selectedNode.value.id
  return Array.from(rules.turnRestrictions.values()).filter(
    (tr) => tr.nodeId === nodeId && tr.restriction !== 'NONE',
  )
})

function segShort(segId: string): string {
  const seg = road.segments.get(segId)
  return seg ? `${seg.id.slice(0, 6)}…` : segId.slice(0, 6)
}

function restrictionLabel(r: TurnRestriction['restriction']): string {
  const labels: Record<TurnRestriction['restriction'], string> = {
    NO_LEFT: '禁左',
    NO_RIGHT: '禁右',
    NO_STRAIGHT: '禁直',
    NO_UTURN: '禁掉头',
    NONE: '无限制',
  }
  return labels[r]
}

function removeTurnRestriction(tr: TurnRestriction): void {
  void executePanelCommand(new SetTurnRestrictionCommand({
    nodeId: tr.nodeId,
    fromSegmentId: tr.fromSegmentId,
    toSegmentId: tr.toSegmentId,
    restriction: 'NONE',
  }))
}

function removeConnector(connectorId: string): void {
  void executePanelCommand(new RemoveLaneConnectorCommand(connectorId))
}

function toggleCollapse(): void {
  editor.setPanelState({ rightPanelOpen: !editor.panelState.rightPanelOpen })
}

function directionLabel(d: LaneDirection): string {
  return d === 'FORWARD' ? '→ 正向' : d === 'BACKWARD' ? '← 反向' : '↔ 双向'
}

function laneTypeLabel(t: string): string {
  const labels: Record<string, string> = { CAR: '机动车', BUS: '公交', BIKE: '自行车', TRAM: '有轨电车', TRUCK: '货车' }
  return labels[t] ?? t
}

function isCurrentHistorySession(sessionId: HistorySessionId): boolean {
  return editor.historySessionId === sessionId && historyStack.isSessionActive(sessionId)
}

async function executePanelCommand(
  command: Parameters<typeof historyStack.execute>[0],
  sessionId = editor.historySessionId,
): Promise<void> {
  if (sessionId === null || !isCurrentHistorySession(sessionId)) return
  try {
    await historyStack.execute(command, sessionId)
  } catch (err) {
    editor.showNotification({
      type: 'error',
      message: err instanceof Error ? err.message : '属性更新失败，请检查当前选择状态',
    })
  }
}

async function onSegmentCurvedChange(ev: Event): Promise<void> {
  if (!selectedSegment.value) return
  const seg = selectedSegment.value
  const session = editor.historySessionId
  const checkbox = ev.target as HTMLInputElement
  const curved = checkbox.checked
  checkbox.checked = seg.isCurved
  const startNode = road.getNode(seg.startNodeId)
  const endNode = road.getNode(seg.endNodeId)
  if (!startNode || !endNode) return

  let newCenterLine: Point2D[]
  let newControlPoint: Point2D | undefined
  if (curved) {
    const midX = (startNode.position.x + endNode.position.x) / 2
    const midY = (startNode.position.y + endNode.position.y) / 2
    const dx = endNode.position.x - startNode.position.x
    const dy = endNode.position.y - startNode.position.y
    const len = Math.hypot(dx, dy) || 1
    const perpX = -dy / len
    const perpY = dx / len
    newControlPoint = { x: midX + perpX * len * 0.15, y: midY + perpY * len * 0.15 }
    newCenterLine = rebuildCurvedCenterLine({ ...seg, controlPoint: newControlPoint }, startNode.position, endNode.position)
  } else {
    newCenterLine = [startNode.position, endNode.position]
    newControlPoint = undefined
  }

  const meshData = await buildSegmentGeometry(newCenterLine, seg.profile, seg.elevation)
  if (road.getSegment(seg.id) !== seg || selectedSegment.value?.id !== seg.id) return
  await executePanelCommand(new UpdateSegmentCommand(seg.id, {
    isCurved: curved,
    controlPoint: newControlPoint,
    centerLine: newCenterLine,
    length: calculatePolylineLength(newCenterLine),
    meshData,
  }), session)
}

function setLaneRestriction(laneId: string, patch: Partial<LaneRestriction>): void {
  const row = selectedLaneRules.value.find(r => r.lane.id === laneId)
  if (!row) return
  const next = { ...row.rule, ...patch, laneId }
  if (patch.markingType) delete next.markingRanges
  void executePanelCommand(new SetLaneRestrictionCommand(next))
}

function readFiniteNumber(ev: Event): number | null {
  const rawValue = (ev.target as HTMLInputElement).value.trim()
  if (!rawValue) {
    editor.showNotification({ type: 'warning', message: '请输入有效数字' })
    return null
  }
  const value = Number(rawValue)
  if (Number.isFinite(value)) return value
  editor.showNotification({ type: 'warning', message: '请输入有效数字' })
  return null
}

function onLaneSpeedChange(laneId: string, ev: Event): void {
  const speedLimit = readFiniteNumber(ev)
  const current = selectedLaneRules.value.find(r => r.lane.id === laneId)?.rule.speedLimit
  if (current === undefined) return
  const input = ev.target as HTMLInputElement
  input.value = String(current)
  if (speedLimit === null || current === speedLimit) return
  if (speedLimit < 5 || speedLimit > 120) {
    editor.showNotification({ type: 'warning', message: '限速需在 5 到 120 km/h 之间' })
    return
  }
  setLaneRestriction(laneId, { speedLimit })
}

function onLaneMarkingChange(laneId: string, ev: Event): void {
  const markingType = (ev.target as HTMLSelectElement).value as MarkingType
  setLaneRestriction(laneId, markingRule(markingType))
}

function onVehicleChange(rule: LaneRestriction, type: VehicleType, ev: Event): void {
  const input = ev.target as HTMLInputElement
  const allowed = vehicleTypes.filter(t => t === type ? input.checked : rule.allowedVehicleTypes.includes(t))
  if (!allowed.length) {
    input.checked = true
    editor.showNotification({ type: 'warning', message: '请至少保留一种可通行车型' })
    return
  }
  setLaneRestriction(rule.laneId, vehicleRule(allowed))
}

function onLaneBusOnlyChange(laneId: string, ev: Event): void {
  const isBusOnly = (ev.target as HTMLInputElement).checked
  setLaneRestriction(laneId, vehicleRule(isBusOnly ? ['BUS'] : [...vehicleTypes]))
}

function onElevationModeChange(ev: Event): void {
  if (!selectedSegment.value) return
  const mode = (ev.target as HTMLSelectElement).value as ElevationMode
  ;(ev.target as HTMLSelectElement).value = String(selectedSegment.value.elevation.mode)
  if (mode === selectedSegment.value.elevation.mode) return
  void executePanelCommand(new SetElevationCommand(selectedSegment.value.id, { ...selectedSegment.value.elevation, mode }))
}

function onElevationStartChange(ev: Event): void {
  if (!selectedSegment.value) return
  const startZ = readFiniteNumber(ev)
  ;(ev.target as HTMLInputElement).value = String(selectedSegment.value.elevation.startZ)
  if (startZ === selectedSegment.value.elevation.startZ || startZ === null) return
  void executePanelCommand(new SetElevationCommand(selectedSegment.value.id, { ...selectedSegment.value.elevation, startZ }))
}

function onElevationEndChange(ev: Event): void {
  if (!selectedSegment.value) return
  const endZ = readFiniteNumber(ev)
  ;(ev.target as HTMLInputElement).value = String(selectedSegment.value.elevation.endZ)
  if (endZ === selectedSegment.value.elevation.endZ || endZ === null) return
  void executePanelCommand(new SetElevationCommand(selectedSegment.value.id, { ...selectedSegment.value.elevation, endZ }))
}

async function applyActiveProfile(): Promise<void> {
  const sessionId = editor.historySessionId
  if (sessionId === null || !selectedSegment.value) return
  const segment = selectedSegment.value
  const profile = getProfileById(editor.activeProfileId)
  let command: UpgradeSegmentCommand | null = null

  try {
    const meshData = await buildSegmentGeometry(segment.centerLine, profile, segment.elevation)
    if (!isCurrentHistorySession(sessionId) || selectedSegment.value !== segment) return
    command = new UpgradeSegmentCommand(segment.id, profile, meshData)
    await historyStack.execute(command, sessionId)
  } catch {
    editor.showNotification({
      type: command?.conflictMessage ? 'warning' : 'error',
      message: command?.conflictMessage ?? '断面升级失败，请检查当前路段与规则配置',
    })
    return
  }

  editor.clearError()
}

function deleteSelected(): void {
  if (!selectedSegment.value) return
  emit('request-delete', { segmentIds: [selectedSegment.value.id], nodeIds: [] })
}

function onNodeElevationChange(ev: Event): void {
  if (!selectedNode.value) return
  const elevation = readFiniteNumber(ev)
  ;(ev.target as HTMLInputElement).value = String(selectedNode.value.elevation)
  if (elevation === null || elevation === selectedNode.value.elevation) return
  void executePanelCommand(new UpdateNodeCommand(selectedNode.value.id, { elevation }))
}

async function setRadius(event: Event) {
  if (!selectedNode.value) return
  const input = event.target as HTMLInputElement
  await executePanelCommand(new AdjustNodeCommand(selectedNode.value.id, { kind: 'radius', radius: input.valueAsNumber }))
  input.value = cornerRadius.value
}

function onControlModeChange(ev: Event): void {
  if (!selectedNode.value) return
  const controlMode = (ev.target as HTMLSelectElement).value as 'NONE' | 'YIELD' | 'TRAFFIC_LIGHT' | 'ROUNDABOUT'
  void executePanelCommand(new SetNodeControlModeCommand(selectedNode.value.id, controlMode))
}

const arms = computed(() => selectedNode.value ? crosswalkArms(selectedNode.value, road.segments) : new Map())
const crosswalkPositions: Crosswalk['position'][] = ['NORTH', 'SOUTH', 'EAST', 'WEST']

function crosswalkPositionLabel(pos: Crosswalk['position']): string {
  const labels: Record<Crosswalk['position'], string> = { NORTH: '北', SOUTH: '南', EAST: '东', WEST: '西' }
  return labels[pos]
}

function crosswalkAt(pos: Crosswalk['position']) {
  return [...rules.crosswalks.values()].find(c => c.nodeId === selectedNode.value?.id && c.position === pos)
}

function onCrosswalkToggle(pos: Crosswalk['position'], ev: Event): void {
  if (!selectedNode.value) return
  const isActive = (ev.target as HTMLInputElement).checked
  const cwId = crosswalkAt(pos)?.id ?? `${selectedNode.value.id}:cw:${pos}`
  void executePanelCommand(new SetCrosswalkCommand({
    id: cwId,
    nodeId: selectedNode.value.id,
    position: pos,
    isActive,
  }))
}

const valErrorCount = computed(() => valResult.value?.issues.filter(i => i.severity === 'error').length ?? 0)
const valWarningCount = computed(() => valResult.value?.issues.filter(i => i.severity === 'warning').length ?? 0)
const valSortedIssues = computed(() =>
  (valResult.value?.issues ?? []).slice().sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'error' ? -1 : 1
    return a.checkId.localeCompare(b.checkId)
  }),
)

function onRunValidation(): void {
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
</script>

<style scoped>
.report-link { color: #83cfff; background: transparent; border: none; cursor: pointer; padding: 4px 0 10px; }
.right-panel {
  width: 320px;
  background: #1f232b;
  border-left: 1px solid #14171c;
  display: flex; flex-direction: column;
  color: #c8cdd5;
  transition: width 200ms ease;
  overflow: hidden;
}
.right-panel.collapsed { width: 0; border-left: none; }
.panel-tabs { display: flex; align-items: center; height: 36px; background: #181b21; border-bottom: 1px solid #14171c; }
.collapse-btn {
  display: flex; align-items: center; justify-content: center;
  width: 28px; height: 100%; background: transparent; border: none;
  color: #8e94a0; cursor: pointer; padding: 0;
}
.tab-btn {
  display: flex; align-items: center; justify-content: center; gap: 3px;
  flex: 1; padding: 8px 0; background: transparent; border: none;
  color: #8e94a0; cursor: pointer; font-size: 12px;
}
.tab-btn.active { color: #fff; border-bottom: 2px solid #4a8cd0; }
.tab-label { font-size: 11px; }
.panel-body { flex: 1; overflow-y: auto; padding: 12px; }
.placeholder {
  display: flex; flex-direction: column; align-items: center; gap: 8px;
  padding: 24px 12px; color: #6a7180; text-align: center; font-size: 12px;
}
.prop-group + .prop-group { margin-top: 16px; }
.join-ramp { display: block; width: 100%; padding: 7px; margin: 5px 0; text-align: left; font-size: 12px;
  background: #182a3c; color: #b8dcff; border: 1px solid #365878; border-radius: 4px; cursor: pointer; }
.join-ramp:hover { background: #254669; }
.join-ramp small { display: block; margin-top: 4px; font-size: 11px; color: #aab2bf; }
.prop-title { font-size: 13px; font-weight: 600; color: #6cb6ff; margin: 0 0 10px; padding-bottom: 6px; border-bottom: 1px solid #2a2f3a; }
.sub-title { font-size: 12px; color: #aab2bf; margin: 14px 0 6px; text-transform: uppercase; letter-spacing: 0.5px; }
.prop-row { display: flex; align-items: center; justify-content: space-between; padding: 4px 0; font-size: 12px; }
.prop-row label { color: #8e94a0; }
.prop-row input[type='number'], .prop-row select {
  width: 110px;
  padding: 3px 6px;
  background: #14171c; border: 1px solid #2a2f3a;
  color: #d8dde6; border-radius: 3px; font-size: 12px;
}
.lane-list { list-style: none; padding: 0; margin: 0; }
.lane-row { display: grid; grid-template-columns: 24px 1fr 30px 60px; gap: 6px; padding: 4px 0; font-size: 11px; border-bottom: 1px dashed #2a2f3a; }
.lane-idx { color: #6cb6ff; }
.lane-type { color: #d8dde6; }
.lane-dir { text-align: center; }
.lane-w { text-align: right; color: #aab2bf; }
.rule-row {
  display: grid;
  grid-template-columns: 16px 50px minmax(0, 1fr) auto;
  gap: 6px;
  align-items: center;
  margin-bottom: 5px;
  font-size: 11px;
}
.rule-row input[type='number'], .rule-row select {
  min-width: 0;
  padding: 3px 5px;
  background: #14171c; border: 1px solid #2a2f3a;
  color: #d8dde6; border-radius: 3px; font-size: 11px;
}
.vehicles {
  grid-column: 1 / -1;
  display: flex; flex-wrap: wrap; align-items: center; gap: 5px 9px;
  padding-bottom: 8px; border-bottom: 1px solid #323948; color: #8594ad;
}
.mini-check input { margin: 0; accent-color: #5496ed; }
.mini-check { display: flex; align-items: center; gap: 3px; color: #aab2bf; }
.prop-actions { margin-top: 16px; display: grid; gap: 8px; }
.primary-btn,
.danger-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  width: 100%; padding: 6px;
  color: #fff; border: none; border-radius: 4px;
  cursor: pointer; font-size: 12px;
}
.primary-btn { background: #2c5d99; }
.primary-btn:hover { background: #3670b8; }
.danger-btn { background: #a13c3c; }
.danger-btn:hover { background: #b94a4a; }
.mono { font-family: ui-monospace, Menlo, Consolas, monospace; color: #aab2bf; }
.connector-list { list-style: none; padding: 0; margin: 0; }
.auto-link { color:#46e4db; }
.connector-row { display: flex; align-items: center; justify-content: space-between; padding: 3px 0; font-size: 11px; border-bottom: 1px dashed #2a2f3a; }
.conn-delete {
  display: flex; align-items: center; justify-content: center;
  background: transparent; border: none; color: #a13c3c; cursor: pointer;
  padding: 0 4px;
}
.conn-delete:hover { color: #e05050; }
.no-connectors { font-size: 11px; color: #6a7180; margin: 4px 0; }
.arrow-list { list-style: none; padding: 0; margin: 0; }
.arrow-row { display: flex; align-items: center; justify-content: space-between; padding: 3px 0; font-size: 11px; border-bottom: 1px dashed #2a2f3a; gap: 6px; }
.approach { padding: 7px; border-bottom: 1px solid #323948; font-size: 12px; line-height: 1.7; }
.approach.focused { background: #203856; }
.blocked { color: #ffba72; }
.locate, .reset-arrow { color: #82c6ff; background: transparent; cursor: pointer; border: 0; white-space: nowrap; }
.reset-arrow { float: right; font-size: 11px; }
.crosswalk-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; }
.crosswalk-item { display: flex; align-items: center; gap: 4px; font-size: 11px; color: #aab2bf; cursor: pointer; }
.val-header { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
.val-run-btn { width: auto; padding: 5px 14px; }
.val-summary { font-size: 12px; color: #aab2bf; }
.val-ok { text-align: center; padding: 16px; color: #6cb6ff; font-size: 13px; }
.eval-loading { display: flex; align-items: center; gap: 8px; padding: 16px; color: #8e94a0; font-size: 12px; }
.eval-loading .spin { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
.val-list { list-style: none; padding: 0; margin: 0; }
.val-item { display: flex; align-items: flex-start; gap: 6px; padding: 5px 0; font-size: 11px; border-bottom: 1px dashed #2a2f3a; }
.val-item.error .val-severity { color: #a13c3c; }
.val-item.warning .val-severity { color: #e3a857; }
.val-severity { flex-shrink: 0; display: flex; align-items: center; justify-content: center; width: 14px; }
.val-msg { overflow-wrap: anywhere; flex: 1; color: #d8dde6; line-height: 1.4; }
.los-grade-inline {
  font-family: ui-monospace, Menlo, Consolas, monospace;
  font-weight: 700; font-size: 14px;
  padding: 1px 6px; border-radius: 3px; display: inline-block;
}
.los-grade-inline[data-grade='A'] { background: #2ecc71; color: #fff; }
.los-grade-inline[data-grade='B'] { background: #58c177; color: #fff; }
.los-grade-inline[data-grade='C'] { background: #f1c40f; color: #1f232b; }
.los-grade-inline[data-grade='D'] { background: #e67e22; color: #fff; }
.los-grade-inline[data-grade='E'] { background: #e74c3c; color: #fff; }
.los-grade-inline[data-grade='F'] { background: #c0392b; color: #fff; }
.lane-scroll { overflow-x: auto; white-space: nowrap; }
.lane-scroll .lane-metric-table th { padding: 3px; }
.lane-metric-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  margin-top: 6px;
}
.lane-metric-table th {
  text-align: left;
  padding: 3px 6px;
  border-bottom: 1px solid #383e4a;
  color: #8e94a0;
  font-weight: 600;
}
.lane-metric-table td {
  padding: 3px;
  border-bottom: 1px solid #2a2f3a;
  color: #d8dde6;
  font-family: ui-monospace, Menlo, Consolas, monospace;
}
.corner-tip { margin: 4px 0 8px; font-size: 12px; line-height: 1.5; opacity: .8; }
</style>
