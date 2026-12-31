<template>
  <section class="flow">
    <header>方向车流 <small>辆 / 小时</small></header>
    <p v-if="!entry">没有可达的路网端点，随机车流无法发车。按 L 检查车道方向和连接，封闭路网可手动添加 OD。</p>
    <template v-else>
      <div class="map-key">
        <span>蓝色起点</span><span>橙色去向</span><span v-if="hasOther">灰色不可达</span>
        <button @click="storeEventBus.emit('scene:fit-template', {})">全图定位</button>
      </div>
      <nav aria-label="车流入口">
        <button v-for="item in entries" :key="item.id" :title="'从' + name(item.id) + '驶入'" :aria-label="labels.get(item.id)+'口'"
          @mouseenter="hovered = item.id" @mouseleave="hovered = ''"
          @focus="focused = item.id" @blur="focused = ''"
          :aria-pressed="item.id === entry.id" @click="selected = item.id">
          {{ labels.get(item.id) }}口<small v-if="showHeight">{{ height(item.id) }}</small>
        </button>
      </nav>
      <p v-if="directions.hasCycleways" class="cycle-count">自行车在线 {{ bikeCount }} 辆 · 橙色车身</p>
      <fieldset :disabled="sim.isRunning">
        <label class="total">
          从{{ labels.get(entry.id) }}口驶入 · 合计
          <input type="number" min="0" step="1" aria-label="入口合计" :value="total" @change="edit($event)" />
        </label>
        <label v-for="(to,i) in entry.exits" :key="to" :title="name(entry.id) + ' → ' + name(to)"
          class="exit" @mouseenter="hovered = to" @mouseleave="hovered = ''"
          @focusin="focused = to" @focusout="focused = ''">
          <span>到{{ labels.get(to) }}口 <small v-if="showHeight">{{ height(to) }}</small></span>
          <small>{{ total ? Math.round(values[i]*100/total) : 0 }}%</small>
          <input type="number" min="0" step="1" :aria-label="'到'+labels.get(to)+'口'" :value="values[i]" @change="edit($event,to)" />
        </label>
        <footer>
          <button @click="reset(true)">全部归零</button>
          <button :disabled="!custom" @click="reset(false)">恢复随机</button>
        </footer>
      </fieldset>
      <p v-if="sim.isRunning">暂停后可调整，修改后重新开始仿真。</p>
      <p v-else-if="!custom">当前随机发车。首次调整时，各入口按可达出口均分初始流量。</p>
      <p v-else>按地图方位标注。调整合计按比例分配，设为 0 停发。这里仅统计可达端点间的需求。</p>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watchEffect } from 'vue'
import { storeEventBus } from '@/stores/storeEventBus'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { useSimulationStore } from '@/stores/simulationStore'
import { useEditorStateStore } from '@/stores/editorStateStore'
import { historyStack } from '@/commands/HistoryStack'
import { SetDirectionalFlowCommand } from '@/commands/simulationCommands'
import { changeFlows, distribute, flowDirections, initialFlows } from '@/services/directionalFlow'
import type { ODPair } from '@/types/simulation'

const emit = defineEmits<{configured:[]}>()
const rules = useTrafficRuleStore()
const sim = useSimulationStore()
const editor = useEditorStateStore()
const selected = ref('')
const hovered = ref('')
const focused = ref('')
const road = useRoadNetworkStore()
const directions = computed(()=>{
  const input = rules.simulationInput({pairs:[]},sim.vehicleMix)
  return flowDirections(input.topology,input.rules,sim.vehicleMix)
})
const entries = computed(()=>directions.value.entries)
const labels = computed(()=>directions.value.labels)
const bikeCount = computed(()=>[...sim.flights.values()].filter(f=>f.type==='BIKE').length)
const entry = computed(()=>entries.value.find(e=>e.id===selected.value) ?? entries.value[0])
const hasOther = computed(()=>editor.flowMarkers.some(item=>item.role==='other'))
const showHeight = computed(()=>new Set([...labels.value.keys()].map(id=>road.getNode(id)?.elevation)).size > 1)
function height(id: string) {
  const z = road.getNode(id)?.elevation ?? 0
  return (z > 0 ? '+' : '') + Number(z.toFixed(2)) + ' m'
}
function name(id: string) {
  return labels.value.get(id) + '口' + (showHeight.value ? ' ' + height(id) : '')
}

watchEffect(()=>{
  const from = entry.value
  if (!from || !editor.panelState.leftPanelOpen) return editor.setFlowMarkers([])
  const exits = new Set(from.exits)
  const ids = new Set([from.id,...exits,...entries.value.map(e=>e.id)])
  editor.setFlowMarkers([...ids].map(id=>({
    id, label: name(id), highlighted: id === (hovered.value || focused.value),
    role: id===from.id ? 'origin' : exits.has(id) ? 'destination' : 'other',
  })))
})
onBeforeUnmount(()=>editor.setFlowMarkers([]))
const custom = computed(()=>sim.odMatrix.pairs.length>0)
const pairs = computed(()=>custom.value ? sim.odMatrix.pairs : initialFlows(entries.value,sim.defaultFlow))
const values = computed(()=>entry.value?.exits.map(to=>pairs.value.reduce((sum,p)=>
  p.fromNodeId===entry.value.id && p.toNodeId===to ? sum+p.volumePerHour : sum,0)) ?? [])
const total = computed(()=>values.value.reduce((n,v)=>n+v,0))

function apply(next: ODPair[]) {
  const session = editor.historySessionId
  if (!session || sim.isRunning) return
  historyStack.execute(new SetDirectionalFlowCommand(next),session)
  if (next.length >= 6) emit('configured')
}
function edit(event: Event, to?: string) {
  const input = event.target as HTMLInputElement
  const amount = input.valueAsNumber
  const {id,exits} = entry.value
  if (!Number.isSafeInteger(amount) || amount < 0) {
    input.value = String(to ? values.value[exits.indexOf(to)] : total.value)
    return
  }
  const split = distribute(amount,values.value)
  apply(changeFlows(pairs.value,id,to ? new Map([[to,amount]]) : new Map(exits.map((end,i)=>[end,split[i]]))))
}
function reset(zero: boolean) {
  if (custom.value && !window.confirm('将替换全部 OD，包括手动添加的记录。继续吗？')) return
  apply(zero ? initialFlows(entries.value,0) : [])
}
</script>

<style scoped>
.flow { font-size:12px; padding:6px 2px; }
header, label, footer { display:flex; align-items:center; justify-content:space-between; gap:8px; }
header { color:#e3ecf8; font-weight:600; }
.map-key { display:flex; gap:10px; align-items:center; margin-top:9px; font-size:11px; color:#8ccaff; }
.map-key span:nth-child(2) { color:#ffc07b; }
.map-key span:nth-child(3) { color:#bcc9da; }
.map-key button { flex:none; margin-left:auto; padding:3px 7px; }
nav { display:grid; grid-template-columns:repeat(auto-fit,minmax(55px,1fr)); gap:4px; margin:8px 0 12px; }
nav:has(button:nth-child(5)) { grid-template-columns:repeat(3,1fr); }
nav small { display:block; margin-top:2px; }
.cycle-count { color:#ffab8e; }
nav button:hover { border-color:#8ccaff; }
.exit:hover, .exit:focus-within { color:#ffc07b; background:#392f27; border-radius:4px; }
.exit span { flex:1; }
button, input { background:#191e26; border:1px solid #384354; border-radius:4px; color:#d7e1ee; padding:5px; font:inherit; }
button { flex:1; cursor:pointer; white-space:nowrap; }
button[aria-pressed=true] { background:#254970; color:white; border-color:#589ee4; }
:disabled { cursor:default; opacity:.55; }
fieldset { border:none; padding:0; margin:0; min-width:0; }
label { margin-bottom:5px; }
.total { padding-bottom:6px; border-bottom:1px solid #364150; color:#9dceff; }
input { width:84px; text-align:right; }
small, p { font-size:11px; color:#a3b1c5; font-weight:400; }
p { line-height:1.6; margin:6px 0; }
footer { margin-top:10px; }
</style>
