<template>
  <div ref="overlay" class="signal-map" aria-label="路口信号编辑" @pointerdown.stop @pointerup.stop
       @mousedown.stop @pointermove.stop @wheel.stop @contextmenu.stop.prevent>
    <div class="phase-bar">
      <select aria-label="地图步阶" :value="step?.id" @change="changeStep">
        <option v-for="(s,i) in light.steps" :key="s.id" :value="s.id">步阶 {{ i+1 }} / {{ light.steps.length }}</option>
      </select>
      <button title="新建一个空步阶" aria-label="地图新增步阶" @click="addStep">＋</button>
      <template v-if="step">
        <select aria-label="地图放行方向" :value="step.movement ?? 'ALL'" @change="changeMovement">
          <option value="ALL">全部方向</option>
          <option value="THROUGH">直行和右转</option>
          <option value="LEFT">左转和掉头</option>
        </select>
        <span class="timing">{{ step.minGreenTime }}{{ step.maxGreenTime!==step.minGreenTime ? '–'+step.maxGreenTime : '' }} s</span>
      </template>
      <button @click="emit('focus')">俯视路口</button>
      <button class="delete-signal" title="仅移除此路口信号灯、步阶和传感器，保留道路 (Delete)"
              @click="removeSignal">删除信号灯</button>
      <button class="done" @click="editor.setActiveTool('SELECT')">完成</button>
    </div>
    <svg class="routes" aria-hidden="true">
      <defs>
        <marker id="signal-out" viewBox="0 0 12 12" refX="10" refY="6" markerWidth="13" markerHeight="13"
                markerUnits="userSpaceOnUse" orient="auto">
          <path d="M1 1 11 6 1 11 4 6Z" fill="context-stroke" />
        </marker>
      </defs>
      <g v-for="card in cards" :key="card.segmentId">
        <line :x1="card.x+card.w/2" :y1="card.y+card.h/2" :x2="card.pin.x" :y2="card.pin.y"
              stroke="#cae1f8" stroke-opacity=".68" stroke-width="1.6" stroke-dasharray="4 3"/>
        <g v-for="item in card.items" :key="item.lane.id">
          <g v-if="!hovered || hovered===item.lane.id">
            <template v-for="route in item.paths" :key="route.id">
              <g v-if="hovered || (item.checked && route.matches)" :data-from="item.lane.id" :data-to="route.id">
                <path :d="route.d" fill="none" stroke="#09151f" :stroke-width="hovered ? 7 : 5" opacity=".85"/>
                <path :d="route.d" fill="none" :stroke="!route.matches ? '#c3cad6' : item.checked ? '#47ffae' : '#ffd36f'"
                      :stroke-width="hovered ? 4 : 3" :stroke-dasharray="route.matches ? undefined : '5 4'"
                      marker-end="url(#signal-out)"/>
              </g>
            </template>
          </g>
          <circle :cx="item.entry.x" :cy="item.entry.y" :r="hovered===item.lane.id ? 6 : 4" stroke="#0b151f"
                  stroke-width="1.5" :fill="color(item)"/>
        </g>
      </g>
    </svg>
    <section v-for="card in cards" :key="card.segmentId" class="signal-arm" :data-segment="card.segmentId"
             :style="{left:card.x+'px',top:card.y+'px',width:card.w+'px'}">
      <header>
        <svg width="17" height="17" viewBox="-9 -9 18 18" :style="{transform:'rotate('+card.angle+'deg)'}">
          <path d="M-8 -2H1V-6L8 0 1 6V2H-8Z" fill="#85ccff"/>
        </svg>
        <strong>{{ card.side }}驶入</strong>
        <button :disabled="!card.ids.length" :title="card.side+'本步阶可放行的车道'" @click="toggleLanes(step,card.ids)">
          {{ card.all ? '全关' : '全开' }}
        </button>
      </header>
      <div class="lamps">
        <button v-for="item in card.items" :key="item.lane.id" class="lamp" :data-lane="item.lane.id"
                :aria-pressed="item.checked" :aria-label="describe(item)" :aria-disabled="!item.enabled && !item.checked && !!item.exits.length"
                :style="{color:color(item)}" :class="{tracked:hovered===item.lane.id}"
                @mouseenter="track(item.lane.id)" @mouseleave="track('')" @focus="track(item.lane.id)" @blur="track('')"
                @click="switchLane(item)">
          <svg viewBox="-15 -15 30 30" width="29" height="29">
            <circle r="13" fill="currentColor"/>
            <path v-for="turn in item.turns" :key="turn" :d="symbols[turn]" :transform="'rotate('+(item.angle+90)+')'" fill="none" stroke="#0a1b24"
                  stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>
            <text v-if="!item.turns.length" text-anchor="middle" y="5" font-size="15" font-weight="bold">?</text>
          </svg>
          <span>{{ item.lane.index+1 }} 道</span>
        </button>
      </div>
    </section>
    <div class="explanation" :class="{warning: !detail && plan.warning}">
      {{ detail || plan.warning || tip }}
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef } from 'vue'
import { Matrix4, Vector3, type PerspectiveCamera } from 'three'
import type { Lane, RoadNode, TurnDirection } from '@/types/road-network'
import type { SignalStep, TrafficLightController } from '@/types/traffic-rule'
import { useSignalEditing } from '@/composables/useSignalEditing'
import { useEditorStateStore } from '@/stores/editorStateStore'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { connectorGuide, type lanePort } from '@/services/connectorGuide'
import { signalApproaches, placeSignalPanel, type SignalLane, type PanelBox } from '@/services/signalMap'

const props = defineProps<{node:RoadNode; light:TrafficLightController; anchor:(lane:Lane,nodeId:string)=>ReturnType<typeof lanePort>}>()
const emit = defineEmits<{focus:[]}>()
const road = useRoadNetworkStore(), rules = useTrafficRuleStore(), editor = useEditorStateStore()
const {step,addStep,removeSignal,setStep,toggleLanes} = useSignalEditing(()=>props.light)
const overlay = shallowRef<HTMLDivElement>()
const symbols:Record<TurnDirection,string> = {
  LEFT:'M0 8V1Q0 -4 -5 -4H-9M-5 -8L-9 -4 -5 0',
  RIGHT:'M0 8V1Q0 -4 5 -4H9M5 -8L9 -4 5 0',
  STRAIGHT:'M0 8V-9M-4 -5L0 -9 4 -5',
  U_TURN:'M3 8V-3A5 5 0 0 0 -7 -3V3M-10 0L-7 3 -4 0',
}
const plan = computed(()=>step.value ? signalApproaches(props.node,road.segments,road.getLanesBySegment,
  rules.movements.junctions.get(props.node.id),step.value) : {arms:[],warning:''})
const hovered = computed(()=>editor.signalLaneId)
const detail = computed(()=>{
  const item = plan.value.arms.flatMap(a=>a.lanes).find(l=>l.lane.id===hovered.value)
  return item && describe(item)
})
const tip = computed(()=>!step.value ? '点击 ＋ 新建步阶' : !plan.value.arms.length ? '此节点没有进口车道' :
  plan.value.arms.some(a=>a.lanes.some(l=>!l.exits.length)) ? '问号表示无有效出口，可先配灯 · 用「车道」连接进出口并核对禁转' :
    '点灯切换绿灯 · 悬停看去向 · 灰灯表示本步不放行的方向')

function describe(item:SignalLane) {
  const active = item.exits.filter(e=>e.matches).map(e=>e.label)
  const other = item.exits.filter(e=>!e.matches).map(e=>e.label)
  const status = !item.exits.length ? (item.checked ? '已勾选' : '未勾选')+' · 无有效出口，请检查车道连接、箭头和禁转' :
    !active.length ? (item.checked ? '本步已勾选但无匹配方向，可点灯移除' : '本步无匹配方向') :
    (item.checked ? '绿灯' : '红灯')+' · '+active.join('、')
  return item.label+' → '+status+(other.length ? '　其他方向 · '+other.join('、') : '')
}
function color(item:SignalLane) {
  if (!item.exits.length) return item.checked ? '#81d7b3' : '#e59999'
  return item.enabled ? (item.checked ? '#44e69c' : '#ff7878') : item.checked ? '#ffbd70' : '#8090a5'
}
function changeStep(event:Event) {
  editor.previewSignal((event.target as HTMLSelectElement).value)
  ;(event.target as HTMLSelectElement).blur()
}
function changeMovement(event:Event) {
  setStep(step.value,{movement:(event.target as HTMLSelectElement).value as SignalStep['movement']})
  ;(event.target as HTMLSelectElement).blur()
}
function track(id:string) {
  if (step.value) editor.previewSignal(step.value.id,id)
}
function switchLane(item:SignalLane) {
  if (item.checked || item.enabled || !item.exits.length) toggleLanes(step.value,[item.lane.id])
}
onBeforeUnmount(()=>editor.previewSignal(''))

type Point = {x:number;y:number}
type Lamp = SignalLane & {entry:Point; angle:number; turns:TurnDirection[]; paths:{id:string; matches:boolean; d:string}[]}
type Card = PanelBox & {segmentId:string;side:string;pin:Point;angle:number;items:Lamp[];ids:string[];all:boolean}
const cards = shallowRef<Card[]>([])
const matrix = new Matrix4(), last = new Matrix4()
let lastPlan:typeof plan.value | undefined, width=0, height=0, version=-1

// 只在相机、路网或信控变化时重投影。使用与连接器和车辆相同的铺面切口及转弯轨迹。
function update(camera:PerspectiveCamera) {
  const root = overlay.value
  if (!root) return
  camera.updateMatrixWorld()
  matrix.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse)
  if (lastPlan===plan.value && version===road.topologyVersion && last.equals(matrix) &&
      width===root.clientWidth && height===root.clientHeight) return
  lastPlan = plan.value
  last.copy(matrix)
  version = road.topologyVersion
  width = root.clientWidth
  height = root.clientHeight
  function project(x:number,y:number,z:number) {
    const p = new Vector3(x,z,y).applyMatrix4(matrix)
    return {x:(1+p.x)*width/2,y:(1-p.y)*height/2,z:p.z}
  }
  const node = props.node
  const center = project(node.position.x,node.position.y,node.elevation)
  const placed:Card[] = []
  if (Math.abs(center.z)>1 || center.x<0 || center.x>width || center.y<0 || center.y>height) {
    cards.value = []
    return
  }
  // 相邻进口也可能挡住本车道的去向。先收齐所有进出口，再摆放第一张卡片。
  const ports:Point[] = []
  const arms = plan.value.arms.map(arm=>{
    const items:Lamp[] = arm.lanes.map(item=>{
      const from = props.anchor(item.lane,node.id)
      const entry = project(from.point.x,from.point.y,from.elevation)
      ports.push(entry)
      const ahead = project(from.point.x-from.outward.x,from.point.y-from.outward.y,from.elevation)
      const angle = Math.atan2(ahead.y-entry.y,ahead.x-entry.x)*180/Math.PI
      const paths = item.exits.map(exit=>{
        const to = props.anchor(exit.lane,node.id)
        ports.push(project(to.point.x,to.point.y,to.elevation))
        const guide = connectorGuide(node,from,to)
        const points = Array.from({length:25},(_,i)=>{
          const s = guide.sample(i/24)
          const p = project(s.x,s.y,s.z)
          return p.x.toFixed(1)+','+p.y.toFixed(1)
        })
        return {id:exit.lane.id,matches:exit.matches,d:'M'+points.join(' L')}
      })
      const turns = [...new Set(item.exits.filter(e=>e.matches || !item.enabled).map(e=>e.direction))]
      return {...item,entry,angle,paths,turns}
    })
    return {arm,items}
  })
  for (const {arm,items} of arms) {
    const pin = items.reduce((p,l)=>({x:p.x+l.entry.x/items.length,y:p.y+l.entry.y/items.length}),{x:0,y:0})
    const angle = items[Math.floor(items.length/2)].angle
    // 俯视时按屏幕从左到右、从上到下排列。反向绘制或相机绕行后同样对应实际车道。
    const horizontal = Math.abs(pin.y-center.y)>Math.abs(pin.x-center.x)
    items.sort((a,b)=>horizontal ? a.entry.x-b.entry.x : a.entry.y-b.entry.y)
    const ids = items.filter(l=>l.enabled || !l.exits.length).map(l=>l.lane.id)
    const all = !!ids.length && ids.every(id=>step.value.greenLanes.includes(id))
    const w = Math.max(136,Math.min(6,items.length)*39+12)
    const box = placeSignalPanel(pin,center,w,37+Math.ceil(items.length/6)*55,width,height,placed,ports)
    placed.push({...box,segmentId:arm.segmentId,side:arm.side,pin,angle,items,ids,all})
  }
  cards.value = placed
}
defineExpose({update,removeSignal})
</script>

<style scoped>
.signal-map,.routes { position:absolute; inset:0; width:100%; height:100%; pointer-events:none; }
.signal-map { z-index:9; overflow:hidden; font-size:12px; color:#ebf5ff; cursor:default; }
.phase-bar,.signal-arm,.explanation { position:absolute; background:#101c2df5; border:1px solid #55718c; border-radius:10px; box-shadow:0 4px 14px #030b1959; }
.phase-bar,.signal-arm { pointer-events:auto; }
.phase-bar,.explanation { left:50%; transform:translateX(-50%); width:max-content; max-width:96%; }
.phase-bar { top:9px; display:flex; align-items:center; padding:5px; gap:5px; overflow:auto; z-index:1; }
.explanation { bottom:10px; padding:7px 13px; text-align:center; line-height:1.5; }
.warning { color:#ffd283; border-color:#dfaa58; }
button,select { color:inherit; font:inherit; background:#203550; border:1px solid #435c79; border-radius:5px; cursor:pointer; padding:5px 7px; white-space:nowrap; }
button:hover:not(:disabled),select:hover { border-color:#8dcbff; background:#284b70; }
button:disabled { opacity:.5; cursor:default; }
.timing { color:#76e8ac; white-space:nowrap; padding:0 4px; }
.done { background:#265f99; }
.delete-signal { color:#ffb1ae; background:#3b2330; border-color:#91515c; }
.delete-signal:hover:not(:disabled) { background:#73313b; border-color:#ff9191; }
.signal-arm { padding:5px 6px 6px; box-sizing:border-box; }
header,.lamps,.lamp { display:flex; align-items:center; }
header { gap:4px; height:23px; margin-bottom:4px; }
header button { margin-left:auto; font-size:11px; padding:2px 5px; }
.lamps { justify-content:center; gap:3px; flex-wrap:wrap; }
.lamp { flex-direction:column; gap:2px; background:#091423; border:1px solid #30445b; width:36px; height:52px; padding:2px 0; box-sizing:border-box; font-size:11px; }
.lamp span { color:#d7e4f5; }
.lamp[aria-pressed=true] { border-color:currentColor; }
.lamp.tracked { outline:2px solid #ffda8a; }
.lamp[aria-disabled=true] { cursor:help; }
</style>
