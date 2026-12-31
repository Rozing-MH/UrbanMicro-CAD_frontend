<template>
  <section class="environment" aria-label="环境画笔" @pointerdown.stop @pointermove.stop="hideCursor"
    @pointerup.stop @mousedown.stop @wheel.stop @contextmenu.stop.prevent>
    <div class="modes">
      <button v-for="(label,key) in modes" :key="key" type="button" :aria-pressed="mode===key"
        @click="choose(key)">{{ label }}</button>
    </div>
    <template v-if="painting">
      <div class="row">
        <select v-model.number="selected" aria-label="选择手绘区域">
          <option :value="0">新建{{ modes[mode] }}</option>
          <option v-for="area in areas" :key="area.id" :value="area.id">{{ area.name }}</option>
        </select>
        <button type="button" title="另起一个区域" @click="newArea">＋ 新建</button>
      </div>
      <div class="row">
        <input v-model="name" aria-label="区域名称" maxlength="24" :placeholder="placeholder"
          @change="rename" @keydown.enter="finishName" />
        <button type="button" class="remove" :disabled="!active" @click="remove">删除整区</button>
      </div>
    </template>
    <p v-else>{{ mode==='ERASE' ? '擦掉街区和河道，保留道路并留空。' : '移除笔迹和留白，恢复下方的自动背景。' }}</p>
    <label class="row">笔宽
      <input v-model.number="width" aria-label="笔宽" type="range" :min="mode==='BLOCK'?32:10" max="240" step="2" />
      <output>{{ width }} m</output>
    </label>
    <div class="options">
      <label><input type="checkbox" :checked="layer.autoBuildings" @change="toggle('autoBuildings')" /> 自动楼群</label>
      <label v-if="project.sceneSettings.river"><input type="checkbox" :checked="layer.autoRiver" @change="toggle('autoRiver')" /> 样例{{ project.sceneSettings.river.name }}</label>
      <span v-else>{{ layer.areas.length }} 个手绘区域</span>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { EditEnvironmentCommand } from '@/commands'
import { historyStack } from '@/commands/HistoryStack'
import type { useGroundGrid } from '@/composables/useGroundGrid'
import { BrushStroke, cellSize, deleteArea, paint, type BrushMode, type Environment } from '@/services/environment'
import { rasterize } from '@/services/environmentRaster'
import { useProjectStore } from '@/stores/projectStore'
import { useEditorStateStore } from '@/stores/editorStateStore'
import type { Point2D } from '@/types/road-network'

const props = defineProps<{ground: ReturnType<typeof useGroundGrid>}>()
const editor = useEditorStateStore()
const project = useProjectStore()
const layer = computed(()=>project.environment)
const modes = {BLOCK:'街区',RIVER:'河道',ERASE:'擦除',RESTORE:'还原'}
const mode = ref<BrushMode>('BLOCK')
const painting = computed(()=>mode.value==='BLOCK' || mode.value==='RIVER')
const width = ref(80)
const selected = ref(0)
const areas = computed(()=>layer.value.areas.filter(a=>a.kind===mode.value))
const active = computed(()=>areas.value.find(a=>a.id===selected.value))
const name = ref('')
const placeholder = computed(()=> {
  const names = new Set(areas.value.map(a=>a.name))
  let i = 1
  while (names.has(modes[mode.value]+i)) i++
  return modes[mode.value]+i
})
let stroke:BrushStroke | null = null
let frame = 0

function choose(key:BrushMode) {
  if (mode.value===key) return
  mode.value = key
  if (key==='BLOCK') width.value = Math.max(32,width.value)
  selected.value = areas.value.at(-1)?.id ?? 0
  name.value = active.value?.name ?? ''
}

function newArea() {
  selected.value = 0
  name.value = ''
}

watch(active,area=>{ name.value = area?.name ?? '' })
watch(layer,(next,previous)=>{
  if (next.spans!==previous.spans) clearPreview()
  if (!active.value) selected.value = 0
})

function fail(err:unknown) {
  editor.setError(err instanceof Error ? err.message : '环境编辑失败')
}

async function submit(after:Environment, description:string) {
  const session = editor.historySessionId
  if (session===null || JSON.stringify(after)===JSON.stringify(layer.value)) return
  try {
    await historyStack.execute(new EditEnvironmentCommand(project,layer.value,after,description),session)
    return project.environment===after
  } catch (err) { fail(err) }
}

function finishName(event:KeyboardEvent) {
  if (!event.isComposing) (event.target as HTMLInputElement).blur()
}

function rename() {
  const area = active.value
  if (!area) return
  name.value = name.value.trim() || area.name
  if (name.value===area.name) return
  void submit({...layer.value,areas:layer.value.areas.map(a=>a===area ? {...a,name:name.value} : a)},'修改环境名称')
}

function remove() {
  if (active.value) void submit(deleteArea(layer.value,active.value.id),'删除'+active.value.name)
}

function pick(point:Point2D) {
  const x = Math.floor(point.x/cellSize), y = Math.floor(point.y/cellSize)
  const id = layer.value.spans.find(([row,l,r])=>row===y && l<=x && x<r)?.[3]
  const area = layer.value.areas.find(a=>a.id===id)
  if (!area) {
    newArea()
    editor.showNotification({type:'info',message:'请点选手绘区域。自动背景可用擦除笔移除。'})
    return
  }
  choose(area.kind)
  selected.value = area.id
}

function toggle(key:'autoBuildings'|'autoRiver') {
  void submit({...layer.value,[key]:!layer.value[key]},'切换自动背景')
}

function hideCursor() {
  if (!stroke) props.ground.cursor(mode.value)
}

function clearPreview() {
  const drawing = !!stroke
  stroke = null
  cancelAnimationFrame(frame)
  frame = 0
  props.ground.setMask('trail',undefined)
  hideCursor()
  return drawing
}

function move(point:Point2D|null) {
  if (!point) return void clearPreview()
  props.ground.cursor(mode.value,point.x,point.y,width.value/2)
  if (!stroke) return
  try {
    stroke.add(point)
    if (!frame) frame = requestAnimationFrame(()=>{
      frame = 0
      if (stroke) props.ground.setMask('trail',rasterize(stroke.spans()))
    })
  } catch (err) {
    clearPreview()
    fail(err)
  }
}

function start(point:Point2D) {
  stroke = new BrushStroke(width.value/2)
  move(point)
}

async function finish(point:Point2D|null) {
  if (!stroke) return
  move(point)
  if (!stroke) return
  const spans = stroke.spans()
  clearPreview()
  try {
    const kind = mode.value
    if (kind==='ERASE' || kind==='RESTORE') {
      await submit(paint(layer.value,spans,kind),modes[kind]+'环境')
      return
    }
    const used = new Set(layer.value.areas.map(a=>a.id))
    let id = 1
    while (used.has(id)) id++
    if (!active.value && id>64) throw Error('最多 64 个区域，请先删除或选中已有区域续画')
    const area = active.value ?? {kind,id,name:name.value.trim() || placeholder.value}
    if (await submit(paint(layer.value,spans,area),'涂绘'+area.name)) selected.value = area.id
  } catch (err) { fail(err) }
}

onBeforeUnmount(clearPreview)
defineExpose({start,move,finish,clearPreview,pick,remove})
</script>

<style scoped>
.environment {
  position:absolute; top:52px; left:12px; z-index:10; cursor:default;
  width:248px; padding:10px; background:#151e2ef5; color:#e6edf7; font-size:13px;
  border:1px solid #43546a; border-radius:10px; box-shadow:0 6px 18px #0003;
  display:grid; gap:9px;
}
.row,.options,.modes { display:flex; gap:6px; align-items:center; }
.options { justify-content:space-between; color:#b9c9df; border-top:1px solid #354156; padding-top:8px; font-size:12px; }
.options label { display:flex; align-items:center; gap:4px; }
button,select,input:not([type=checkbox]) { border:1px solid #425573; border-radius:5px; background:#101826; color:inherit; padding:5px; font:inherit; }
button { cursor:pointer; }
.modes button { flex:1; }
button[aria-pressed=true] { border-color:#64b9f9; background:#215883; color:white; }
button:hover:not(:disabled) { border-color:#81caff; }
.remove { color:#ffb298; }
button:disabled { opacity:.4; cursor:default; }
select,input:not([type=checkbox]) { min-width:0; flex:1; }
input { accent-color:#6bbffa; }
output { width:44px; text-align:right; font-variant-numeric:tabular-nums; }
p { margin:0; color:#c0cfe1; line-height:1.5; }
</style>
