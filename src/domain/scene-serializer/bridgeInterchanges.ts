import type { CrossSectionProfile, Point2D, RoadNode, TopologyData } from '@/types/road-network'
import { laneAnchors, mainRoadProfile, rampProfile, sectionWidth } from '@/utils/roadProfiles'
import { buildLaneMovements } from '@/services/laneMovements'
import { defaultRestriction } from '@/services/laneRestrictions'
import type { TrafficRuleSetData } from '@/types/traffic-rule'
import { polylineLength } from '@/services/polylineGeometry'
import { recalculateBoundary } from '@/services/topologyHealingService'
import { readProjectData } from './project-file'
import type { SceneSerializer } from './scene-serializer'

export const bridgeAssets = [
  {id:'builtin:bayi',name:'南昌八一大桥立交',detail:'南引桥 · 四车道',roads:'阳明路 / 沿江大道'},
  {id:'builtin:century',name:'赣州新世纪大桥立交',detail:'新世纪立交 · 六车道',roads:'赣南高架 / 东江源高架'},
].map(a=>({...a,category:'BRIDGE_INTERCHANGE',thumbnail:''}))

type XY = [number,number]
const point = ([x,y]: XY)=>({x,y})
function curve(a:XY,b:XY,c:XY,d:XY):XY[] {
  return Array.from({length:32},(_,i)=>{
    const t=(i+1)/32, u=1-t
    const at=(k:number)=>a[k]*u**3+3*b[k]*u*u*t+3*c[k]*u*t*t+d[k]*t**3
    return [at(0),at(1)]
  })
}
function deck(count:4|6,name:string) {
  const p=mainRoadProfile(count)
  p.name=name
  p.id='bridge-'+count
  p.sidewalk={leftWidth:1,rightWidth:1,hasCurb:true}
  p.totalWidth=sectionWidth(p)
  return p
}

function networkBuilder() {
  const topology:TopologyData={version:1,nodes:[],segments:[],lanes:[],halfEdges:[],laneArrows:[]}
  function node(id:string,[x,y]:XY,elevation:number) {
    const n:RoadNode={id,position:{x,y},elevation,controlMode:'NONE',connectedSegmentIds:[],polygonVertices:[]}
    topology.nodes.push(n)
    return n
  }
  function road(id:string,a:RoadNode,b:RoadNode,via:XY[]=[],profile:CrossSectionProfile=rampProfile(1)) {
    const centerLine:Point2D[]=[a.position,...via.map(point),b.position]
    a.connectedSegmentIds.push(id)
    b.connectedSegmentIds.push(id)
    topology.segments.push({id,startNodeId:a.id,endNodeId:b.id,centerLine,profile:structuredClone(profile),
      length:polylineLength(centerLine),isCurved:via.length>0,
      elevation:{startZ:a.elevation,endZ:b.elevation,mode:a.elevation||b.elevation?'BRIDGE':'GROUND'}})
  }
  return {node,road,topology}
}

// 据新世纪立交导行图，图左为新世纪大桥，上为杨梅渡方向，下为沙石方向。
// 高程为相对值。半定向匝道的爬坡段、跨线段、下坡段分别可编辑。
function century() {
  const {node,road,topology}=networkBuilder()
  const east=deck(6,'赣南高架 · 新世纪大桥'), north=deck(6,'东江源高架')
  const arms=['west','north','east','south']
  function rotate([x,y]:XY,i:number):XY {
    switch (i%4) {
      case 1:return [-y,x]
      case 2:return [-x,-y]
      case 3:return [y,-x]
      default:return [x,y]
    }
  }
  const legs=arms.map((id,i)=>{
    const level=i%2?12:6
    const at=(d:number)=>rotate([-d,0],i)
    const end=node(id,at(626),level)
    const outer=node(id+'-right',at(550),level)
    const inner=node(id+'-fly',at(474),level)
    const loop=i===1 || i===2 ? node(id+'-loop',at(46),level) : null
    const axis=i%2?north:east
    road(id+'-entry',end,outer,[],axis)
    road(id+'-weave',outer,inner,[],axis)
    if (loop) road(id+'-inner',inner,loop,[],axis)
    return {outer,inner,loop,center:loop??inner}
  })
  road('gannan',legs[0].center,legs[2].center,[],east)
  road('dongjiangyuan',legs[1].center,legs[3].center,[],north)
  for (const [i,id] of arms.entries()) {
    const orient=(p:XY)=>rotate(p,i)
    const a:XY=[-514,17], b:XY=[-17,514]
    road(id+'-right-turn',legs[i].outer,legs[(i+3)%4].outer,
      [a,...curve(a,[-163,46],[-46,163],b)].map(orient))
    if (i===3) continue
    const z=i===1?24:18
    const p:XY=[-185,49], q:XY=[49,-185]
    const up=node(id+'-crest',orient(p),z)
    const down=node(id+'-descent',orient(q),z)
    const start:XY=[-438,17], end:XY=[17,-438]
    road(id+'-up',legs[i].inner,up,[start,...curve(start,[-344,17],[-273,49],p).slice(0,-1)].map(orient))
    road(id+'-over',up,down,curve(p,[-72,49],[49,-72],q).slice(0,-1).map(orient))
    road(id+'-down',down,legs[(i+1)%4].inner,curve(q,[49,-273],[17,-344],end).map(orient))
  }
  // 南来西行越过主线，在东北象限右旋 270° 后朝大桥汇入。
  const loop:XY[]=Array.from({length:81},(_,i)=>{
    const a=Math.PI*(1+1.5*i/80)
    return [98+81*Math.cos(a),-98+81*Math.sin(a)]
  })
  road('south-loop-west',legs[1].loop!,legs[2].loop!,loop)
  return topology
}

// 南引桥机动车层。阳明路上桥与沿江来车共用一对回旋匝道，斜向集散道在桥下沿江路上方。
function bayi() {
  const {node,road,topology}=networkBuilder()
  const bridge=deck(4,'八一大桥 · 阳明路')
  const bank=mainRoadProfile(4)
  const west=node('west',[-466,-231],7)
  const head=node('bridgehead',[-50,0],7)
  const eastFork=node('yangming-in',[147,0],7)
  const exit=node('yangming-out',[354,0],7)
  road('bayi',west,head,curve([-466,-231],[-236,-81],[-164,0],[-50,0]).slice(0,-1),bridge)
  road('yangming',head,eastFork,[],bridge)
  road('yangming-east',eastFork,exit,[],bridge)
  road('east-approach',exit,node('east',[495,0],0),[],bridge)
  const north=node('north',[-20,-260],0)
  const n=node('yanjiang-north',[-110,-80],0)
  const s=node('yanjiang-exit',[-333,366],0)
  const join=node('yanjiang-merge',[-375,450],0)
  road('river-north',north,n,[],bank)
  road('yanjiang',n,s,[],bank)
  road('river-merge',s,join,[],bank)
  road('river-south',join,node('south',[-412,524],0),[],bank)

  const merge=node('collector-in',[-73,144],7)
  const split=node('collector-out',[8,124],7)
  const bend=node('return-fork',[-192,208],7)
  const cross=node('river-crossing',[-318,282],7)
  road('bridge-south',head,merge,[[-18,13],...curve([-18,13],[44,45],[-37,83],[-73,144]).slice(0,-1)])
  road('collector',merge,bend)
  road('collector-south',bend,cross)
  road('river-down',cross,join,curve([-318,282],[-355,303],[-367,378],[-375,450]).slice(0,-1))
  road('river-up',s,split,[[-302,338],...curve([-302,338],[-248,261],[-71,175],[8,124]).slice(0,-1)])
  road('river-return',bend,n,[...curve([-192,208],[-236,209],[-185,122],[-160,65]),
    ...curve([-160,65],[-139,22],[-112,-21],[-110,-80]).slice(0,-1)])
  road('to-yangming',split,exit,[...curve([8,124],[91,105],[203,13],[317,13])])

  // 东侧两道平行回旋，上跨阳明路后分别接桥面和集散道。
  const outer=node('outer-top',[222,-75],14)
  const inner=node('inner-top',[207,-75],14)
  const outerSouth=node('outer-rise',[155,51],14)
  const innerSouth=node('inner-rise',[144,37],14)
  road('outer-ascent',split,outerSouth,curve([8,124],[53,84],[111,78],[155,51]).slice(0,-1))
  road('outer-over',outerSouth,outer,curve([155,51],[214,17],[242,-23],[222,-75]).slice(0,-1))
  road('to-bridge',outer,head,[...curve([222,-75],[202,-139],[111,-151],[61,-88]),
    ...curve([61,-88],[26,-38],[22,-13],[-15,-13])])
  road('from-yangming',eastFork,inner,[[111,-13],...curve([111,-13],[39,-70],[168,-170],[207,-75]).slice(0,-1)])
  road('inner-over',inner,innerSouth,curve([207,-75],[225,-32],[196,9],[144,37]).slice(0,-1))
  road('inner-descent',innerSouth,merge,curve([144,37],[62,79],[-16,127],[-73,144]).slice(0,-1))

  // 主桥两侧的非机动车引道单独成路，地面端与桥面端均不接入机动车匝道。
  const cycle:CrossSectionProfile={...rampProfile(1),id:'bayi-bike',name:'八一大桥 · 非机动车引道'}
  cycle.lanes[0].type='BIKE'
  const south=node('bike-west-out',[-474,-219],7)
  const lower=node('bike-down',[-98,8],7)
  road('bike-deck-out',south,lower,curve([-474,-219],[-254,-74],[-185,-8],[-98,8]).slice(0,-1),cycle)
  road('bike-south-loop',lower,node('bike-south',[-118,21],0),[
    ...curve([-98,8],[-42,18],[-32,81],[-82,74]),
    ...curve([-82,74],[-128,68],[-152,27],[-118,21]).slice(0,-1),
  ],cycle)
  const upper=node('bike-up',[-129,-34],7)
  road('bike-north-loop',node('bike-north',[-77,-45],0),upper,[
    ...curve([-77,-45],[-96,-86],[-59,-123],[-23,-82]),
    ...curve([-23,-82],[19,-44],[-37,-8],[-129,-34]).slice(0,-1),
  ],cycle)
  road('bike-deck-in',upper,node('bike-west-in',[-458,-243],7),
    curve([-129,-34],[-196,-53],[-264,-116],[-458,-243]).slice(0,-1),cycle)
  return topology
}

// 缩略图和可编辑样例使用同一批线位，按道路类型区分颜色。
export function bridgePreview(id:string) {
  const isBayi=id==='builtin:bayi'
  const {segments}=isBayi?bayi():century()
  return {box:isBayi?'-490 -290 1010 840':'-640 -640 1280 1280',
    lines:segments.map(s=>({id:s.id,main:s.profile.lanes.length>1,bike:s.profile.lanes[0].type==='BIKE',
      points:s.centerLine.map(p=>Math.round(p.x)+','+Math.round(p.y)).join(' ')}))}
}

export function createBridgeScene(id:string,serializer:SceneSerializer) {
  const isBayi=id==='builtin:bayi'
  const topologyData=isBayi?bayi():century()
  // 每个可达方向都给出示意流量，避免只在直行车道抽样，漏掉小流量匝道。
  const ends=['west','north','east','south']
  const pairs=ends.flatMap((fromNodeId,i)=>ends.flatMap((toNodeId,j)=>
    i===j || (isBayi && i===1 && j!==3) ? [] :
      [{fromNodeId,toNodeId,volumePerHour:Math.abs(i-j)===2?360:120}]))
  const odConfig={pairs,vehicleMix:{ratios:[{type:'CAR',ratio:1}]}}
  const {scene}=readProjectData({topologyData,ruleData:{ruleSets:[],odConfig}},serializer)
  const {nodes,segments}=scene.network
  for (const n of nodes.values()) n.polygonVertices=recalculateBoundary(n.id,nodes,segments)
  const sets=new Map<string,TrafficRuleSetData>()
  function rules(nodeId:string) {
    if (!sets.has(nodeId)) sets.set(nodeId,{nodeId,nodeControlMode:'NONE',crosswalkEnabled:false,trafficLight:null,
      laneArrows:[],laneRestrictions:[],turnRestrictions:[],laneConnectors:[]})
    return sets.get(nodeId)!
  }
  for (const lane of scene.network.lanes.values()) {
    const segment=segments.get(lane.segmentId)!
    const restriction=defaultRestriction(lane,segment.profile)
    restriction.speedLimit=lane.type==='BIKE'?20:segment.profile.lanes.length===1?40:60
    rules(segment.startNodeId).laneRestrictions.push({laneId:lane.id,restriction})
  }
  // 集散道的三处单向 Y 口无贯通主路，显式保存各进口与出口的对应关系。
  const {junctions}=buildLaneMovements(scene.network,new Map(),new Map())
  for (const id of ['collector-in','collector-out','return-fork']) {
    const j=junctions.get(id)
    if (!j) continue
    const laneConnectors=[...j.incoming.values()].flatMap(({lane:a})=>[...j.outgoing.values()].map(b=>({
      id:'link-'+a.id+'-'+b.id,fromLaneId:a.id,toLaneId:b.id,
      fromAnchor:laneAnchors(segments.get(a.segmentId)!)[a.index],
      toAnchor:laneAnchors(segments.get(b.segmentId)!)[b.index],
    })))
    rules(id).laneConnectors=laneConnectors
  }
  scene.ruleSets.push(...sets.values())
  return scene
}
