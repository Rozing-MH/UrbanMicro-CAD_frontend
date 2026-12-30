import { computed, ref, shallowRef, watch, type Ref } from 'vue'
import { Vector3, type PerspectiveCamera } from 'three'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useEditorStateStore } from '@/stores/editorStateStore'
import { historyStack } from '@/commands/HistoryStack'
import { ringFrame } from '@/commands/createRoadRing'
import { isConnection, RoadToolCommand, type RoadMode, type RoadPick } from '@/commands/RoadToolCommand'
import { roadSections } from '@/services/roadElevation'
import { roadCycles, roadNodePath } from '@/services/roadNodePath'
import { outsideLoop } from '@/services/roadConnections'
import { polylineLength, projectArcOnPolyline } from '@/services/polylineGeometry'
import type { Point2D } from '@/types/road-network'

const hints:Record<RoadMode,string>={
  remove:'点选两段之间的节点 · 保留线位并合并路段',
  line:'按顺序选至少 3 个节点 · 固定首尾，等距拉直',
  circle:'沿环依次选至少 3 个节点 · 围绕选点中心均布，不补缺口',
  slope:'沿路逐个选至少 3 个相邻节点 · 固定首尾高程',
  loop:'点两个路端 · 沿原路方向绕行 · 并排断头自动 U 型折返',
  connect:'依次点两段靠近路端处 · 圆弧 — 直线 — 圆弧',
  curve:'依次点两段靠近路端处 · 曲线与两端相切',
}

type Hit={nodeId?:string;segmentId?:string;point:Point2D}
type Overlay={lines:{points:string;branch:boolean}[];dots:{x:number;y:number;label:string}[]
  ring?:{center:Point2D;handle:Point2D}}

export function useRoadTools(camera:Ref<PerspectiveCamera|null>,container:Ref<HTMLElement|null>,genId:()=>string) {
  const road=useRoadNetworkStore(), editor=useEditorStateStore()
  const mode=ref<RoadMode|'insert'|null>(null)
  const tool=computed(()=>mode.value==='insert'?null:mode.value)
  const picks=ref<RoadPick[]>([])
  const manual=ref(false)
  const roundabout=ref(false)
  const size=ref<number|''>('')
  const frame=computed(()=>{
    if (tool.value!=='loop' || picks.value.length!==2) return
    const [p,q]=picks.value
    const a=road.nodes.get(p.nodeId), b=road.nodes.get(q.nodeId)
    const from=road.segments.get(p.segmentId!), to=road.segments.get(q.segmentId!)
    if (!a || !b || !from || !to) return
    try {
      const f=ringFrame(a,b,from,to)
      const {u,v}=f
      const parallel=Math.abs(u.x*v.y-u.y*v.x)<1e-7 && u.x*v.x+u.y*v.y>0
      const outside=outsideLoop(a.position,u,b.position,{x:-v.x,y:-v.y},from.profile.totalWidth/2,size.value || undefined)
      return {...f,z:(a.elevation+b.elevation)/2,parallel,outside}
    }
    catch { return undefined } // 由命令显示具体错误
  })
  const loopLabel=computed(()=>frame.value?.parallel?'U 型 / 折返':frame.value?.outside?'外绕回路':'连续回路')
  const sizeHint=computed(()=>!roundabout.value && frame.value?.outside ? frame.value.outside.radius.toFixed(1) : '自动')
  const guide=computed(()=>{
    const f=frame.value
    if (!f) return
    if (!roundabout.value) return f.outside && {...f.outside,max:Infinity,z:f.z}
    if (f.max<f.min) return
    const r=size.value || f.radius
    return {...f,handle:{x:f.center.x+f.normal.x*r,y:f.center.y+f.normal.y*r},
      radiusAt:(point:Point2D)=>Math.hypot(point.x-f.center.x,point.y-f.center.y)}
  })
  const auto=computed(()=>!manual.value && (tool.value==='line' || tool.value==='slope'))
  const autoRing=computed(()=>!manual.value && tool.value==='circle')
  const ringIndex=ref(0)
  const rings=computed(()=>autoRing.value && picks.value[0] ?
    roadCycles(road,picks.value[0].nodeId,picks.value[0].segmentId) : [])
  // 保留用户点下的端点，退一步只撤回终点，不让自动选中的节点变成新的输入。
  const selection=computed<RoadPick[]>(()=>{
    if (autoRing.value) {
      const ids=rings.value[ringIndex.value] ?? []
      return ids.map((nodeId,i)=>{
        const next=road.nodes.get(ids[(i+1)%ids.length])!
        const segmentId=road.nodes.get(nodeId)!.connectedSegmentIds.find(id=>next.connectedSegmentIds.includes(id))
        return {nodeId,segmentId}
      })
    }
    if (!auto.value || picks.value.length!==2) return picks.value
    const [from,to]=picks.value
    return roadNodePath(road,from.nodeId,to.nodeId).map(nodeId=>({nodeId}))
  })
  const selected=computed(()=>selection.value.length ? selection.value : picks.value)
  watch(()=>autoRing.value?selection.value:null,(ring,previous)=>{
    if (!ring && !previous) return
    road.clearSelection()
    for (const p of ring ?? []) {
      road.selectNode(p.nodeId,true)
      if (p.segmentId) road.selectSegment(p.segmentId,true)
    }
  })
  const pending=ref(false)
  const overlay=shallowRef<Overlay>({lines:[],dots:[]})
  const hint=computed(()=>{
    if (!tool.value) return ''
    if (tool.value==='loop' && roundabout.value) return '独立环岛 · 两侧引路接入 · 拖橙点调整半径'
    if (tool.value==='loop' && frame.value?.outside) return '沿两端外侧绕行 · 拖橙点调整弯道半径 · Esc 退出'
    if (autoRing.value) return '点击环上任一节点或路段 · 自动选中整圈 · Esc 退出'
    if (!auto.value) return hints[tool.value]+' · Esc 退出'
    const action=['点选起点','点选终点','再点可更换终点'][picks.value.length]
    return action+' · 沿最短道路自动选点 · Esc 退出'
  })
  const parameter=computed(()=>{
    if (tool.value==='curve') return '控制距'
    if (tool.value==='loop' && !roundabout.value && frame.value?.parallel) return '延伸'
    return ['circle','loop','connect'].includes(tool.value ?? '')?'半径':''
  })
  function reset() {
    picks.value=[]
    roundabout.value=false
    ringIndex.value=0
    size.value=''
  }
  watch(mode,()=>{manual.value=false; reset()},{flush:'sync'})
  watch([roundabout,parameter],()=>{size.value=''},{flush:'sync'})
  watch(manual,reset,{flush:'sync'})
  watch(()=>editor.activeTool,()=>{mode.value=null})
  watch(()=>road.topologyVersion,()=>{ if (tool.value) reset() })
  function warn(message:string) {
    editor.showNotification({type:'warning',message,durationMs:2800})
  }
  function pick(hit:Hit|null) {
    const m=tool.value
    if (!m || pending.value) return
    let nodeId=hit?.nodeId, segmentId=hit?.segmentId
    if (autoRing.value && !nodeId && segmentId) nodeId=road.segments.get(segmentId)?.startNodeId
    if (isConnection(m)) {
      if (nodeId) {
        const ids=road.nodes.get(nodeId)?.connectedSegmentIds
        if (ids?.length!==1) return warn('请点路段靠近该节点的路面，指定接入方向')
        segmentId=ids[0]
      } else if (segmentId && hit) {
        const s=road.segments.get(segmentId)!
        const arc=projectArcOnPolyline(hit.point,s.centerLine)!
        nodeId=arc<polylineLength(s.centerLine)/2?s.startNodeId:s.endNodeId
      }
    }
    if (!nodeId) return warn(isConnection(m)?'请点选路段或独立路端':'请点选道路节点')
    const i=picks.value.findIndex(p=>p.nodeId===nodeId)
    if (autoRing.value) {
      ringIndex.value=0
      picks.value=i>=0 && picks.value[i].segmentId===segmentId?[]:[{nodeId,segmentId}]
      return
    }
    if (auto.value) {
      if (i>=0) picks.value.splice(i)
      else if (picks.value.length===2) picks.value[1]={nodeId}
      else picks.value.push({nodeId})
      return
    }
    if (i>=0) { picks.value.splice(i,1); return }
    if (m==='remove') picks.value=[]
    if (isConnection(m) && picks.value.length===2) picks.value.pop()
    picks.value.push({nodeId,segmentId})
  }
  const draft=computed(()=>{
    const m=tool.value
    if (!m) return null
    const required=m==='remove' || autoRing.value?1:(isConnection(m) || auto.value)?2:3
    if (picks.value.length<required) return null
    if (autoRing.value && !selection.value.length) return {error:'此处不在闭合环路上，可切换逐点选择'}
    if (!selection.value.length) return {error:'起终点之间没有相连的道路，请更换终点'}
    if (auto.value && selection.value.length===2) return {error:'两点间没有中间节点，请换远一点的终点'}
    const command=new RoadToolCommand(m,[...selection.value],genId,size.value===''?undefined:size.value,roundabout.value)
    try { return {command,plan:command.plan()} }
    catch (e) { return {error:e instanceof Error?e.message:'无法生成预览'} }
  })
  async function apply() {
    const command=draft.value?.command, session=editor.historySessionId
    if (!command || session===null || pending.value) return
    const newRing=tool.value==='loop' && roundabout.value
    pending.value=true
    try {
      await historyStack.execute(command,session)
      reset()
      if (newRing && mode.value==='loop' && historyStack.isSessionActive(session)) mode.value='circle'
    } catch (e) { warn(e instanceof Error?e.message:'请重新选择') }
    finally { pending.value=false }
  }

  function dragRadius(event:PointerEvent) {
    const f=guide.value,cam=camera.value,rect=container.value?.getBoundingClientRect()
    if (!f || !cam || !rect || f.max<f.min || !(event.buttons&1)) return
    const p=new Vector3((event.clientX-rect.left)*2/rect.width-1,1-(event.clientY-rect.top)*2/rect.height,.5)
      .unproject(cam).sub(cam.position)
    if (Math.abs(p.y)<1e-8) return
    p.multiplyScalar((f.z-cam.position.y)/p.y).add(cam.position)
    const r=f.radiusAt({x:p.x,y:p.z})
    size.value=Math.min(f.max,Math.max(f.min,Math.round(r*10)/10))
  }

  // 投影结果仅在相机、选点或草稿变化时更新，预览不参与 Three 拾取。
  const geometry=computed(()=>{
    const plan=draft.value?.plan
    const order=new Map(selected.value.map((p,i)=>[p.nodeId,i]))
    const lines=plan?.preview.map(s=>{
      const a=order.get(s.startNodeId), b=order.get(s.endNodeId)
      const gap=a===undefined || b===undefined ? 0 : Math.abs(a-b)
      const branch=(auto.value || autoRing.value) && gap!==1 && !(autoRing.value && gap===order.size-1)
      return {branch,sections:roadSections(s.centerLine,s.elevation)}
    }) ?? []
    const dots=selected.value.flatMap(({nodeId},i)=>{
      const n=plan?.network.nodes.get(nodeId) ?? road.nodes.get(nodeId)
      if (!n) return []
      const label=tool.value==='slope'?n.elevation.toFixed(2)+' m':String(i+1)
      return [{...n.position,z:n.elevation,label}]
    })
    const f=guide.value
    const ring=f ? {
      center:{...f.center,z:f.z},
      handle:{...f.handle,z:f.z},
    } : undefined
    return {lines,dots,ring}
  })
  let last:typeof geometry.value|undefined, view=''
  function project() {
    if (!tool.value || !camera.value || !container.value) return
    const cam=camera.value, w=container.value.clientWidth,h=container.value.clientHeight
    const key=[w,h,...cam.matrixWorld.elements,...cam.projectionMatrix.elements].join()
    const g=geometry.value
    if (last===g && view===key) return
    last=g
    view=key
    const point=(p:Point2D & {z:number})=>{
      const v=new Vector3(p.x,p.z,p.y).project(cam)
      return {x:(1+v.x)*w/2,y:(1-v.y)*h/2}
    }
    overlay.value={
      ring:g.ring ? {center:point(g.ring.center),handle:point(g.ring.handle)} : undefined,
      lines:g.lines.map(({branch,sections})=>({
        branch,points:sections.map(p=>{const {x,y}=point(p); return x+','+y}).join(' '),
      })),
      dots:g.dots.map(p=>({...point(p),label:p.label})),
    }
  }
  return {mode,tool,hint,picks,manual,selected,parameter,size,pending,draft,overlay,reset,pick,apply,project,
    rings,ringIndex,roundabout,loopLabel,sizeHint,dragRadius}
}
