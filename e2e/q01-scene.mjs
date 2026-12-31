import '/src/__tests__/systemSections'
import {createApp} from 'vue'
import {createPinia} from 'pinia'
import {createRouter, createMemoryHistory} from 'vue-router'
import {Scene, Vector3} from 'three'
import App from '/src/App.vue'
import Editor from '/src/views/EditorView.vue'
import '/src/styles/index.css'
import {useRoadNetworkStore} from '/src/stores/roadNetworkStore'
import {useSimulationStore} from '/src/stores/simulationStore'
import {useTrafficRuleStore} from '/src/stores/trafficRuleStore'
import {useEditorStateStore} from '/src/stores/editorStateStore'
import {useEvaluationStore} from '/src/stores/evaluationStore'
import {useProjectStore} from '/src/stores/projectStore'
import {storeEventBus} from '/src/stores/storeEventBus'
import {createSegmentFromPoints, createLanesForSegment} from '/src/utils/roadGeometry'
import {DEFAULT_PROFILE,laneAnchors} from '/src/utils/roadProfiles'
import {recalculateBoundary} from '/src/services/topologyHealingService'

// Ten north/south corridors cross five east/west corridors. Only straight movements.
function grid() {
  const nodes = new Map(), segments = new Map(), sets = new Map(), pairs = []
  function node(x,y) {
    const id = x+'_'+y
    if (!nodes.has(id)) {
      nodes.set(id,{id,position:{x:140*(x-5.5),y:140*(y-3)},elevation:0,
        connectedSegmentIds:[],polygonVertices:[],controlMode:'NONE'})
      sets.set(id,{nodeId:id,laneRestrictions:[],laneConnectors:[],turnRestrictions:[],laneArrows:[]})
    }
    return nodes.get(id)
  }
  function corridor(path) {
    const roads = path.slice(1).map((b,i)=>{
      const a = path[i], id = a.id+'-'+b.id
      const segment = createSegmentFromPoints({id,startNodeId:a.id,endNodeId:b.id,
        centerLine:[a.position,b.position],profile:DEFAULT_PROFILE,elevation:{mode:'GROUND',startZ:0,endZ:0}})
      segments.set(id,segment)
      for (const end of [a,b]) end.connectedSegmentIds.push(id)
      return {id,anchors:laneAnchors(segment)}
    })
    for (const [from,to] of [[path[0],path.at(-1)],[path.at(-1),path[0]]]) {
      pairs.push({fromNodeId:from.id,toNodeId:to.id,volumePerHour:3600})
    }
    for (let i=1;i<roads.length;i++) {
      const n = path[i], set = sets.get(n.id)
      n.controlMode = 'TRAFFIC_LIGHT'
      const greenLanes = []
      for (const k of [0,1]) {
        const from = roads[i-1+k], to = roads[i-k]
        const fromLaneId = from.id+':lane:'+k, toLaneId = to.id+':lane:'+k
        set.laneConnectors.push({id:fromLaneId+'>'+toLaneId,fromLaneId,toLaneId,
          fromAnchor:from.anchors[k],toAnchor:to.anchors[k]})
        greenLanes.push(fromLaneId)
      }
      set.trafficLight ??= {id:'light'+n.id,nodeId:n.id,strategy:'FIXED',steps:[],
        currentStepIndex:0,timeInCurrentStep:0,sensors:[]}
      set.trafficLight.steps.push({id:greenLanes[0],greenLanes,minGreenTime:14,maxGreenTime:14,
        yellowTime:2,allRedTime:1,sensorBindings:[]})
    }
  }
  for (let y=1;y<=5;y++) corridor(Array.from({length:12},(_,x)=>node(x,y)))
  for (let x=1;x<=10;x++) corridor(Array.from({length:7},(_,y)=>node(x,y)))
  for (const n of nodes.values()) n.polygonVertices = recalculateBoundary(n.id,nodes,segments)
  return {
    topologyData:{version:1,nodes:[...nodes.values()],segments:[...segments.values()],
      lanes:[...segments.values()].flatMap(createLanesForSegment),halfEdges:[],laneArrows:[]},
    ruleData:{ruleSets:[...sets.values()],odConfig:{pairs,vehicleMix:{ratios:[{type:'CAR',ratio:1}]}}},
  }
}

const router = createRouter({history:createMemoryHistory(),routes:[
  {path:'/:projectId',component:Editor},{path:'/dashboard',component:{render:()=>null}},
]})
await router.push('/sample')
const pinia = createPinia()
const road = useRoadNetworkStore(pinia), rules = useTrafficRuleStore(pinia)
const sim = useSimulationStore(pinia), editor = useEditorStateStore(pinia), evaluation = useEvaluationStore(pinia)
const frames = [], ticks = [], upgrades = []
let renderer, scene, camera, brush, recording = false
sim.$onAction(({name,after})=>{
  if (name!=='tick' || !recording) return
  const start = performance.now()
  after(frame=>{
    if (recording && frame) ticks.push({time:frame.time,cars:frame.vehicleCount,ms:frame.computeMs,
      roundTripMs:performance.now()-start,steps:frame.steps,metrics:frame.laneMetrics.length,
      collecting:frame.collecting,completed:frame.completed,signals:frame.signals.length,
      samples:frame.flights.reduce((n,f)=>n+f.samples.length,0)})
  })
})
function surface(id) {
  return scene.children.find(m=>m.userData.segmentId===id && m.receiveShadow)
}
window.addEventListener('pointerdown',ev=>{ if (brush) brush.start = ev.timeStamp },true)
Scene.prototype.onAfterRender = function (webgl,world,view) {
  renderer = webgl
  scene = world
  camera = view
  if (brush?.start && road.getSegment(brush.id).profile.id===brush.profile && surface(brush.id)!==brush.old) {
    upgrades.push({id:brush.id,profile:brush.profile,ms:performance.now()-brush.start,
      reused:surface('1_1-2_1')===brush.remote})
    brush = null
  }
  if (recording) {
    const now = performance.now()
    let heat = 0, lines = 0, cars = 0
    for (const m of scene.children) {
      if (m.name==='heatmap') heat++
      if (m.name==='flightLines') lines = m.children.length
      if (m.userData.vehicleBody) cars += m.count
    }
    frames.push({now,time:sim.currentTime,cars,active:sim.vehicleCount,heat,lines,calls:webgl.info.render.calls})
  }
}
createApp(App).use(pinia).use(router).mount('#app')
window.q = {
  cityReady:()=>scene.getObjectByName('buildings')?.count>0,
  sample:grid(),sim,editor,frames,ticks,upgrades,
  save:()=>useProjectStore(pinia).saveProject(),
  open:()=>router.push('/sample'),
  async close() {
    await router.push('/dashboard')
    const memory = {...renderer.info.memory}
    renderer = scene = camera = undefined
    return memory
  },
  fit:()=>storeEventBus.emit('scene:fit-template',{}),
  ready:()=>!!renderer && road.segments.size===115 && [...road.segments.values()].every(s=>s.meshData),
  async start() {
    const input = rules.simulationInput(sim.odMatrix,sim.vehicleMix)
    sim.setTimeScale(8)
    await sim.start(input.topology,input.rules)
  },
  layers(on) {
    evaluation.setEvalMode(on?'VOLUME':'NONE')
    if (evaluation.flightLineVisible!==on) evaluation.toggleFlightLines()
  },
  record(on) { recording = on },
  info() {
    const gl = renderer.getContext()
    return {gpu:gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL),
      canvas:[gl.drawingBufferWidth,gl.drawingBufferHeight],dpr:devicePixelRatio,
      shared:crossOriginIsolated,signals:rules.trafficLights.size,pairs:sim.odMatrix.pairs.length,
      junctions:[...road.nodes.values()].filter(n=>n.connectedSegmentIds.length===4).length}
  },
  resources() {
    return {...renderer.info.memory,programs:renderer.info.programs.length,objects:scene.children.length,
      calls:renderer.info.render.calls,triangles:renderer.info.render.triangles,
      history:[...sim.flights.values()].reduce((n,t)=>n+t.history.length,0),
      lines:scene.getObjectByName('flightLines')?.children.length ?? 0,
      heat:scene.children.filter(m=>m.name==='heatmap').length}
  },
  // Compare incremental updates with a fresh render from the saved snapshot.
  snapshot() {
    const positions = mesh=>Array.from(mesh.geometry.getAttribute('position').array)
    const junctions = scene.children.filter(m=>m.userData.isIntersection)
    const arrows = scene.children.filter(m=>m.name.startsWith('arrow:'))
    if (junctions.length!==50 || arrows.length!==200 || rules.movements.allowed.size!==200)
      throw Error('missing intersection, arrow or connector')
    const lights = [...rules.trafficLights.values()].flatMap(l=>l.steps.flatMap(s=>s.greenLanes))
    if (lights.length!==200 || lights.some(id=>road.lanes.get(id)?.type!=='CAR'))
      throw Error('signal migration failed')
    return {
      roads:Object.fromEntries([...road.segments.keys()].map(id=>[id,positions(surface(id))])),
      intersections:Object.fromEntries(junctions.map(m=>[m.userData.nodeId,[positions(m),m.children.map(positions)]])),
      arrows:Object.fromEntries(arrows.map(m=>[m.name,positions(m)])),
      connectors:[...rules.laneConnectors.values()].map(c=>[c.fromLaneId,c.toLaneId]).sort(),
      signals:lights.sort(),
    }
  },
  pick(id,profile) {
    editor.setActiveTool('ROAD_UPGRADE')
    editor.setActiveProfile(profile)
    const [a,b] = road.getSegment(id).centerLine
    const p = new Vector3((a.x+b.x)/2,0,(a.y+b.y)/2).project(camera)
    const r = renderer.domElement.getBoundingClientRect()
    brush = {id,profile,old:surface(id),remote:surface('1_1-2_1')}
    return [r.x+r.width*(1+p.x)/2,r.y+r.height*(1-p.y)/2]
  }
}
