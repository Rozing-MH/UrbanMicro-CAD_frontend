<template>
  <svg ref="overlay" class="lane-signs" aria-label="所选路段车道规则">
    <line v-for="p in placed" :key="'line-'+p.lane.id" :x1="p.x" :y1="p.y" :x2="p.cx" :y2="p.cy"
      :stroke="p.color" stroke-width="1.6"/>
    <g v-for="p in placed" :key="p.lane.id" :data-lane="p.lane.id" :aria-label="p.label" :style="{color:p.color}">
      <g :transform="`translate(${p.x} ${p.y}) rotate(${p.angle})`">
        <path d="M-9 -5 L8 0 L-9 5 L-6 0 Z" fill="currentColor" stroke="#0b1724" stroke-width="1.5"/>
        <path v-if="p.lane.direction==='BOTH'" d="M-9 -5 L8 0 L-9 5 L-6 0 Z"
          transform="translate(-14 0) rotate(180)" fill="currentColor" stroke="#0b1724" stroke-width="1.5"/>
      </g>
      <g :transform="`translate(${p.cx} ${p.cy})`">
        <rect x="-66" y="-18" width="132" height="36" rx="8" fill="#101c2bf5" stroke="currentColor"/>
        <text x="-46" y="4" fill="currentColor">{{ p.lane.index+1 }} 道</text>
        <circle cx="-13" r="13" stroke="#f04444" stroke-width="3" fill="white"/>
        <text class="speed" x="-13" y="4" fill="#121822" :font-size="p.speed>=100 ? 11 : 13">{{ p.speed }}</text>
        <component :is="icons[p.vehicle]" x="7" y="-9" :size="18" :color="p.denied ? '#ff8b83' : '#e5f6ff'"/>
        <path v-if="p.denied" d="M6 10 L26 -10" stroke="#ff625a" stroke-width="2.5"/>
        <text x="45" y="4" :fill="p.denied ? '#ff9b94' : 'white'">{{ p.access }}</text>
      </g>
    </g>
  </svg>
</template>

<script setup lang="ts">
import { computed, shallowRef } from 'vue'
import { Matrix4, Vector3, type PerspectiveCamera } from 'three'
import { Bike, Bus, Car, TramFront, Truck } from '@lucide/vue'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useSimulationStore } from '@/stores/simulationStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { defaultRestriction, vehicleLabels, vehicleTypes } from '@/services/laneRestrictions'
import { cutAt, type RoadSection } from '@/services/roadElevation'
import { laneLayout } from '@/utils/roadProfiles'
import type { RoadSegment } from '@/types/road-network'
import type { VehicleType } from '@/types/simulation'

const props = defineProps<{ segment: RoadSegment; sections: RoadSection[] }>()
const sim = useSimulationStore()
const road = useRoadNetworkStore(), rules = useTrafficRuleStore()
const icons = { BIKE: Bike, BUS: Bus, CAR: Car, TRAM: TramFront, TRUCK: Truck }
const overlay = shallowRef<SVGSVGElement>()
const signs = computed(() => {
  const { segment } = props
  const { centers } = laneLayout(segment.profile)
  return road.getLanesBySegment(segment.id).map(lane => {
    const rule = rules.laneRestrictions.get(lane.id) ?? defaultRestriction(lane, segment.profile, sim.runtime.speedLimit)
    const allowed: VehicleType[] = rule.isBusOnly ? ['BUS'] :
      vehicleTypes.filter(type => !rule.allowedVehicleTypes.length || rule.allowedVehicleTypes.includes(type))
    const only = allowed.length === 1 ? allowed[0] : undefined
    const vehicle = only ?? 'TRUCK'
    const denied = !allowed.includes(vehicle)
    const access = only ? '专用' : denied ? '禁货' : '允许'
    const speed = rule.speedLimit
    const label = `${lane.index+1} 车道，限速 ${speed} km/h，准入 ${allowed.map(t=>vehicleLabels[t]).join('、')}`
    const color = lane.direction === 'BACKWARD' ? '#ffc580' : '#79e1ff'
    return { lane, offset:centers[lane.index], speed, vehicle, access, denied, label, color }
  })
})

type Sign = typeof signs.value[number]
type Placed = Sign & { x:number; y:number; cx:number; cy:number; angle:number }
const placed = shallowRef<Placed[]>([])
const projection = new Matrix4(), previous = new Matrix4()
let last: Sign[] | undefined
let lastSections: RoadSection[] | undefined
let width = 0, height = 0

// 固定像素大小的标牌放在路侧，引线落在裁切后铺面的车道中心，箭头随相机朝向旋转。
function update(camera: PerspectiveCamera) {
  const svg = overlay.value
  if (!svg) return
  camera.updateMatrixWorld()
  projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
  const items = signs.value, w = svg.clientWidth, h = svg.clientHeight
  if (last === items && lastSections === props.sections && width === w && height === h && previous.equals(projection)) return
  last = items
  lastSections = props.sections
  width = w
  height = h
  previous.copy(projection)
  const labels: Placed[] = []
  const sections = props.sections
  const length = sections.at(-1)!.arc
  function point(arc: number, d: number) {
    const s = cutAt(sections, arc)
    const p = new Vector3(s.x+d*s.nx, s.z, s.y+d*s.ny).applyMatrix4(projection)
    return { x:(1+p.x)*w/2, y:(1-p.y)*h/2, z:p.z }
  }
  for (const item of items) {
    const side = Math.sign(item.offset) || 1
    const peers = items.filter(other => (Math.sign(other.offset) || 1) === side)
    const fraction = (peers.indexOf(item)+1)/(peers.length+1)
    // 放大或平移后，沿仍在屏内的那部分车道分布。
    const visible = []
    for (let i=1; i<64; i++) {
      const arc = length*i/64
      const p = point(arc, item.offset)
      if (Math.abs(p.z)<=1 && p.x>8 && p.x<w-8 && p.y>8 && p.y<h-8) visible.push(arc)
    }
    if (!visible.length) continue
    const arc = visible[Math.floor(visible.length*fraction)]
    const {x,y} = point(arc, item.offset)
    const next = point(arc+Math.min(.1,length/128), item.offset)
    const angle = Math.atan2(next.y-y,next.x-x)*180/Math.PI + (item.lane.direction==='BACKWARD' ? 180 : 0)
    const edge = point(arc, side*(props.segment.profile.totalWidth/2+1))
    const vertical = Math.abs(edge.x-x) > Math.abs(edge.y-y)
    const dx = vertical ? Math.sign(edge.x-x)*88 : 0
    const dy = vertical ? 0 : Math.sign(edge.y-y)*49
    for (const shift of [0,-1,1,-2,2,-3,3,-4,4]) {
      const cx = Math.max(69, Math.min(w-69, edge.x+dx+(vertical ? 0 : shift*138)))
      const cy = Math.max(21, Math.min(h-21, edge.y+dy+(vertical ? shift*42 : 0)))
      if (labels.some(p=>Math.abs(p.cx-cx)<136 && Math.abs(p.cy-cy)<40)) continue
      labels.push({...item,x,y,cx,cy,angle})
      break
    }
  }
  placed.value = labels
}
defineExpose({update})
</script>

<style scoped>
.lane-signs { position:absolute; inset:0; width:100%; height:100%; pointer-events:none; z-index:4; }
text { text-anchor:middle; font-weight:700; }
text:not(.speed) { font-size:12px; }
.speed { font-family:Arial,sans-serif; }
</style>
