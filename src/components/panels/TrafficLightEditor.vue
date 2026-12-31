<template>
  <div ref="panel" class="light-editor">
    <div class="steps-header">
      <h4 class="sub-title">路口信号灯</h4>
      <button class="remove delete-signal" :disabled="sim.state!=='IDLE'"
              :title="sim.state==='IDLE' ? '移除此路口的信控并改为无控，保留道路和其他规则' : '请先停止仿真'"
              @click="removeSignal">删除信号灯</button>
    </div>
    <div class="prop-row">
      <label>信控策略</label>
      <select aria-label="信控策略" :value="light.strategy" @change="onStrategyChange">
        <option value="FIXED">固定时间</option>
        <option value="ACTUATED">感应控制</option>
      </select>
    </div>
    <div class="prop-row">
      <label>周期范围 (s)</label>
      <span>{{ cycle('minGreenTime') }} – {{ cycle('maxGreenTime') }}</span>
    </div>
    <div v-if="actuated || light.sensors.length" class="steps-header">
      <h4 class="sub-title">虚拟传感器</h4>
      <button class="add-btn" :disabled="!lanes.size" @click="addSensor">+ 添加传感器</button>
    </div>
    <p v-if="!actuated && light.sensors.length" class="note">已保留感应配置，固定时间下不启用。</p>
    <div v-for="(sensor, i) in light.sensors" :key="sensor.id" class="sensor-card"
         :class="{ focused: focusId === sensor.id }">
      <div class="step-header">
        <span>传感器 {{ i + 1 }}</span>
        <button class="remove" title="删除传感器及全部绑定" @click="removeSensor(sensor.id)">删除</button>
      </div>
      <div class="fields">
        <label>进口车道
          <select :value="sensor.laneId" @change="setSensor(sensor.id, { laneId: ($event.target as HTMLSelectElement).value })">
            <option v-if="!lanes.has(sensor.laneId)" disabled :value="sensor.laneId">请重新选择</option>
            <option v-for="[id, label] in lanes" :key="id" :value="id">{{ label }}</option>
          </select>
        </label>
        <label>检测长度 (m)
          <input type="number" step="any" min="0" :value="sensor.detectionZoneLength"
                 @change="editPositive($event, sensor.detectionZoneLength, value => setSensor(sensor.id, { detectionZoneLength: value }))" />
        </label>
      </div>
    </div>
    <div class="steps-header" :class="{ focused: light.id === focusId }">
      <h4 class="sub-title">步阶列表</h4>
      <button v-if="!onMap" class="add-btn" @click="showStep(current?.id ?? '')">图上编辑</button>
      <button class="add-btn add-step-btn" @click="addStep">+ 添加步阶</button>
    </div>
    <p class="note">圆饼红灯时直行停车，右转让行。绿灯时直行、右转均可通行。禁转和全红清空仍有效。</p>
    <p v-if="!light.steps.length" class="note">暂无步阶</p>
    <div v-for="(step, i) in light.steps" :key="step.id" class="step-card"
         :class="{ focused: focusId === step.id, preview: onMap && current?.id===step.id }" :data-step="step.id"
         @pointerdown="selectStep(step.id)" @focusin="selectStep(step.id)">
      <div class="step-header">
        <span class="step-idx">步阶 {{ i + 1 }}</span>
        <button class="map-step" :aria-pressed="onMap && current?.id===step.id" @click="showStep(step.id)">
          {{ onMap && current?.id===step.id ? '图上编辑中' : '在图上查看' }}
        </button>
        <button v-if="light.steps.length > 1" class="remove step-remove" @click="removeStep(step.id)">删除步阶</button>
      </div>
      <div class="prop-row">
        <label :for="'movement-'+step.id">放行方向</label>
        <select :id="'movement-'+step.id" :value="step.movement ?? 'ALL'"
                @change="setStep(step, { movement: ($event.target as HTMLSelectElement).value as SignalStep['movement'] })">
          <option value="ALL">全部方向</option>
          <option value="THROUGH">直行和右转</option>
          <option value="LEFT">左转和掉头</option>
        </select>
      </div>
      <div class="note">绿灯车道 · 进口</div>
      <div class="lane-chips">
        <label v-for="[id, label] in lanes" :key="id" class="lane-chip" :data-lane="id" :title="id"
               :class="{ active: step.greenLanes.includes(id), tracked: onMap && current?.id===step.id && editor.signalLaneId===id }"
               @mouseenter="hover(step.id,id)" @mouseleave="hover(step.id,'')">
          <input type="checkbox" :checked="step.greenLanes.includes(id)" @change="toggleLanes(step, [id])" />
          {{ label }}
        </label>
        <span v-if="!lanes.size">无进口车道</span>
      </div>
      <button v-for="id in step.greenLanes.filter(id => !lanes.has(id))" :key="id" class="remove"
              @click="toggleLanes(step, [id])">移除非进口 {{ id }}</button>
      <div class="fields">
        <label v-for="field in timings" :key="field.key">{{ field.label }} (s)
          <input type="number" :min="field.min" :max="field.max" :step="field.step" :value="step[field.key]"
                 @change="editTiming($event, step, field.key)" />
        </label>
      </div>
      <template v-if="actuated">
        <div v-for="(sensor, j) in light.sensors" :key="sensor.id" class="binding">
          <label><input type="checkbox" :checked="!!binding(step, sensor.id)"
                        @change="toggleBinding(step, sensor.id)" />传感器 {{ j + 1 }}</label>
          <label v-if="binding(step, sensor.id)">延长 (s)
            <input type="number" step="any" min="0" :value="binding(step, sensor.id)!.extensionSeconds"
                   @change="editExtension($event, step, sensor.id)" />
          </label>
        </div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useEditorStateStore } from '@/stores/editorStateStore'
import { useSimulationStore } from '@/stores/simulationStore'
import { RemoveSignalStepCommand } from '@/commands/roadCommands'
import { useSignalEditing } from '@/composables/useSignalEditing'
import type { SignalStep, TrafficLightController, VirtualSensor } from '@/types/traffic-rule'
import { signalLanes, timings, timingError } from '@/services/signalPlan'

const props = defineProps<{ light: TrafficLightController, focusId: string }>()
const road = useRoadNetworkStore()
const editor = useEditorStateStore()
const actuated = computed(() => props.light.strategy === 'ACTUATED')
const lanes = computed(() => {
  const node = road.getNode(props.light.nodeId)
  return node ? signalLanes(node, road.segments, node.connectedSegmentIds.flatMap(id => road.getLanesBySegment(id)))
    : new Map<string, string>()
})

function cycle(key: 'minGreenTime' | 'maxGreenTime') {
  return props.light.steps.reduce((sum, step) => sum + step[key] + step.yellowTime + step.allRedTime, 0)
}

const {step:current,exec,addStep,removeSignal,update,setStep,toggleLanes} = useSignalEditing(()=>props.light)
const sim = useSimulationStore()
const panel = shallowRef<HTMLDivElement>()
const onMap = computed(()=>editor.activeTool==='TRAFFIC_LIGHT' && sim.state==='IDLE')
watch(()=>current.value?.id,()=>{
  if (!onMap.value || panel.value?.contains(document.activeElement)) return
  panel.value?.querySelector('.step-card.preview')?.scrollIntoView({block:'nearest'})
},{flush:'post'})
function showStep(id:string) {
  if (sim.state!=='IDLE') return editor.showNotification({type:'info',message:'停止仿真后可在图上编辑信号灯'})
  editor.setActiveTool('TRAFFIC_LIGHT')
  editor.previewSignal(id)
}
function selectStep(id:string) {
  if (onMap.value && current.value?.id!==id) editor.previewSignal(id)
}
function hover(stepId:string,laneId:string) {
  if (onMap.value && current.value?.id===stepId) editor.previewSignal(stepId,laneId)
}
watch(()=>props.focusId,id=>{
  if (id && onMap.value && props.light.steps.some(s=>s.id===id)) editor.previewSignal(id)
},{immediate:true})

function onStrategyChange(ev: Event): void {
  const strategy = (ev.target as HTMLSelectElement).value as 'FIXED' | 'ACTUATED'
  update({ strategy })
}

function genId(): string {
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
}

function removeStep(stepId: string): void {
  void exec(new RemoveSignalStepCommand(props.light.id, stepId))
}

function reject(input: HTMLInputElement, before: number, message: string) {
  input.value = String(before)
  editor.showNotification({ type: 'warning', message })
}

function editTiming(event: Event, step: SignalStep, key: typeof timings[number]['key']) {
  const input = event.target as HTMLInputElement
  const value = input.valueAsNumber
  const error = timingError({ ...step, [key]: value }, key)
  if (error) return reject(input, step[key], error)
  if (value !== step[key]) setStep(step, { [key]: value })
}

function editPositive(event: Event, before: number, apply: (value: number) => void) {
  const input = event.target as HTMLInputElement
  const value = input.valueAsNumber
  if (!Number.isFinite(value) || value <= 0) return reject(input, before, '请输入大于 0 的数值')
  if (value !== before) apply(value)
}

function addSensor() {
  const laneId = lanes.value.keys().next().value
  if (!laneId) return
  const sensor = { id: `${props.light.id}:sensor:${genId()}`, laneId, detectionZoneLength: 10 }
  update({ sensors: [...props.light.sensors, sensor] })
}

function setSensor(id: string, patch: Partial<VirtualSensor>) {
  update({ sensors: props.light.sensors.map(s => s.id === id ? { ...s, ...patch } : s) })
}

function removeSensor(id: string) {
  update({
    sensors: props.light.sensors.filter(s => s.id !== id),
    steps: props.light.steps.map(s => ({
      ...s, sensorBindings: s.sensorBindings.filter(b => b.sensorId !== id),
    })),
  })
}

function binding(step: SignalStep, id: string) {
  return step.sensorBindings.find(b => b.sensorId === id)
}

function toggleBinding(step: SignalStep, id: string) {
  const sensorBindings = binding(step, id)
    ? step.sensorBindings.filter(b => b.sensorId !== id)
    : [...step.sensorBindings, { sensorId: id, extensionSeconds: 3 }]
  setStep(step, { sensorBindings })
}

function editExtension(event: Event, step: SignalStep, id: string) {
  editPositive(event, binding(step, id)!.extensionSeconds, extensionSeconds => {
    setStep(step, { sensorBindings: step.sensorBindings.map(b => b.sensorId === id ? { ...b, extensionSeconds } : b) })
  })
}
</script>

<style scoped>
.light-editor { display: flex; flex-direction: column; gap: 8px; margin: 12px 0; color: #c4ccdc; font-size: 12px; }
.prop-row, .steps-header, .step-header, .binding { display: flex; align-items: center; justify-content: space-between; }
.sub-title { font-size: 12px; margin: 4px 0; }
.add-btn { padding: 4px 8px; background: #2c5d99; border: none; border-radius: 3px; color: white; cursor: pointer; }
.add-btn:hover { background: #3670b8; }
.add-btn:disabled { opacity: .55; cursor: default; }
.step-card, .sensor-card { background: #181b21; border: 1px solid #323949; border-radius: 4px; padding: 8px; }
.focused { outline: 2px solid #e7ac59; }
.step-card.preview { border-color:#65b1ff; }
.map-step { border:0; background:transparent; color:#b8c9df; cursor:pointer; font-size:11px; }
.map-step[aria-pressed=true],.map-step:hover { color:#73c9ff; }
.lane-chip.tracked { outline:2px solid #ffe28a; }
.step-idx { font-weight: 600; color: #6cb6ff; }
.remove { background: transparent; border: none; color: #f09191; font-size: 11px; cursor: pointer; overflow-wrap: anywhere; }
.delete-signal { font-size:12px; border:1px solid #83434a; border-radius:4px; padding:4px 8px; }
.delete-signal:hover:not(:disabled) { background:#73313b; color:white; }
.delete-signal:disabled { opacity:.5; cursor:default; }
.note { margin: 6px 0; color: #aab2bf; font-size: 11px; }
.fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; margin-top: 8px; }
.fields label, .binding { color: #aab2bf; font-size: 11px; }
.binding { margin-top: 6px; }
.binding input[type=number] { width: 64px; }
input[type=number], select {
  width: 100%; padding: 4px; margin-top: 2px; box-sizing: border-box;
  background: #14171c; border: 1px solid #394353; border-radius: 3px; color: #d8dde6; font-size: 12px;
}
.prop-row select { width: 110px; }
.lane-chips { display: flex; flex-wrap: wrap; gap: 4px; }
.lane-chip, .binding label { display: flex; align-items: center; gap: 4px; }
.lane-chip { padding: 4px 6px; border-radius: 3px; font-size: 11px; border: 1px solid #394353; cursor: pointer; }
.lane-chip.active { background: #1a3a5c; border-color: #4a8cd0; color: #8bc7ff; }
input[type=checkbox] { margin: 0; accent-color: #3670b8; }
</style>
