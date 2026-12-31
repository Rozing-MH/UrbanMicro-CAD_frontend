<template>
  <svg ref="overlay" class="traffic-labels" aria-hidden="true">
    <line v-for="item in placed" :key="'line-'+item.key" :data-role="item.role"
      :class="{strong:item.highlighted}" :style="{color:item.color}"
      :x1="item.x" :y1="item.y" :x2="item.cx" :y2="item.cy" />
    <g v-for="item in placed" :key="item.key" :data-id="item.id" :style="{color:item.color}" :class="[item.role,{highlighted:item.highlighted}]">
      <circle v-if="item.role!=='count'" :cx="item.x" :cy="item.y" :r="item.highlighted ? 6 : 4" />
      <rect :x="item.cx-item.half" :y="item.cy-11" :width="item.half*2" height="22" rx="6" />
      <text :x="item.cx" :y="item.cy+4" text-anchor="middle">{{ item.text }}</text>
    </g>
  </svg>
</template>

<script setup lang="ts">
import { computed, shallowRef } from 'vue'
import { Matrix4, Vector3, type PerspectiveCamera } from 'three'
import { useEditorStateStore, type FlowMarker } from '@/stores/editorStateStore'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { cutAt, roadSections } from '@/services/roadElevation'

const props = defineProps<{counts?: Map<string,number>; metrics?: Map<string,{ text:string; color:string }>}>()
const editor = useEditorStateStore()
const road = useRoadNetworkStore()
const overlay = shallowRef<SVGSVGElement>()
interface Anchor {
  key: string
  id: string
  role: FlowMarker['role'] | 'count' | 'metric'
  color?: string
  text: string
  highlighted: boolean
  point: Vector3
}
type Label = Anchor & { x:number; y:number; cx:number; cy:number; half:number }
const placed = shallowRef<Label[]>([])
const anchors = computed(()=>{
  const list: Anchor[] = []
  for (const {id,label,role,highlighted} of editor.flowMarkers) {
    const node = road.getNode(id)
    if (!node) continue
    const prefix = role==='origin' ? '从 ' : role==='destination' ? '到 ' : ''
    list.push({key:'node:'+id,id,role,highlighted,text:prefix+label,
      point:new Vector3(node.position.x,node.elevation,node.position.y)})
  }
  for (const [id,value] of props.counts ?? props.metrics ?? []) {
    const segment = road.getSegment(id)
    if (!segment || segment.centerLine.length<2) continue
    const sections = roadSections(segment.centerLine,segment.elevation)
    const mid = cutAt(sections, sections[sections.length-1].arc/2)
    const label = typeof value === 'number' ? {role:'count' as const,text:String(value)} : {role:'metric' as const,...value}
    list.push({key:label.role+':'+id,id,...label,highlighted:false,
      point:new Vector3(mid.x,mid.z,mid.y)})
  }
  return list
})

const projection = new Matrix4(), previous = new Matrix4()
let last: Anchor[] | undefined
let width = 0, height = 0

// 相机在 Three 内部原位更新，随主渲染循环投影。静止视图不重复写入 DOM。
function update(camera: PerspectiveCamera) {
  const svg = overlay.value
  if (!svg) return
  camera.updateMatrixWorld()
  projection.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse)
  const items = anchors.value
  const w = svg.clientWidth, h = svg.clientHeight
  if (last===items && w===width && h===height && previous.equals(projection)) return
  last = items
  width = w
  height = h
  previous.copy(projection)
  const labels: Label[] = []
  for (const item of items) {
    const p = item.point.clone().applyMatrix4(projection)
    if (Math.abs(p.x)>1 || Math.abs(p.y)>1 || Math.abs(p.z)>1) continue
    const x = (p.x+1)*w/2, y = (1-p.y)*h/2
    // 总览优先显示延误大的路段，拉近后再展开相邻标记。
    if (item.role==='metric' && labels.some(l=>Math.hypot(l.x-x,l.y-y)<58)) continue
    const half = 9 + Array.from(item.text).reduce((n,c)=>n+(c.charCodeAt(0)>127 ? 6 : 3.5),0)
    const cx = Math.max(half+3,Math.min(w-half-3,x))
    // 同侧端点可相距数个像素，沿引线交替上下错开。路端优先于车数。
    for (const dy of item.role==='metric' ? [-26,26] : [-26,26,-53,53,-80,80]) {
      const cy = y+dy
      if (cy<13 || cy>h-13) continue
      if (labels.some(l=>Math.abs(l.cx-cx)<l.half+half+5 && Math.abs(l.cy-cy)<26)) continue
      labels.push({...item,x,y,half,cx,cy})
      break
    }
  }
  placed.value = labels
}
defineExpose({update})
</script>

<style scoped>
.traffic-labels { position:absolute; inset:0; width:100%; height:100%; pointer-events:none; z-index:3; }
g, line { color:#bcc9da; }
.origin, [data-role=origin] { color:#7fc6ff; }
.destination, [data-role=destination] { color:#ffb56a; }
.count, [data-role=count] { color:#d7e2f2; }
line, rect { stroke:currentColor; stroke-width:1.5; }
rect { fill:#121d2c; }
.origin rect { fill:#154f91; }
circle { fill:currentColor; stroke:#102033; stroke-width:1.5; }
text { font-size:12px; fill:currentColor; font-weight:600; }
.origin text, .count text, .metric text { fill:white; }
.strong, .highlighted rect { stroke-width:3; }
.highlighted.destination rect { fill:#713b0e; }
.highlighted text { fill:white; }
</style>
