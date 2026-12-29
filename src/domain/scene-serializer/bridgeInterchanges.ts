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
  {id:'builtin:bayi',name:'南昌八一大桥立交',detail:'南引桥 · 四车道及骑行道',roads:'阳明路 / 沿江大道'},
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

  // 从沿江侧向东北按里程切分同一幅双向桥。正向去阳明路或上桥，反向下桥回沿江路。
  const shared=mainRoadProfile(2)
  shared.id='bayi-collector'
  shared.name='八一桥集散道 · 双向共板'
  shared.median={type:'BARRIER',width:.55}
  shared.sidewalk={leftWidth:.5,rightWidth:.5,hasCurb:true}
  shared.totalWidth=sectionWidth(shared)
  const station=(id:string,x:number,z=7)=>node(id,[x,123-.55*x],z)
  const cross=station('river-crossing',-264)
  const bend=station('return-fork',-190)
  const merge=station('collector-in',-60)
  const split=station('collector-out',18)
  const rise=station('loop-rise',146,14)
  const crown=node('loop-fork',[161,-116],14)
  road('collector-south',cross,bend,[],shared)
  road('collector',bend,merge,[],shared)
  road('collector-east',merge,split,[],shared)
  road('collector-rise',split,rise,[],shared)
  road('collector-over',rise,crown,[
    ...curve([146,42.7],[207,9],[231,-38],[212,-78]),
    ...curve([212,-78],[202,-99],[184,-113],[161,-116]).slice(0,-1),
  ],shared)

  road('bridge-south',head,merge,[[-18,13],...curve([-18,13],[46,49],[-2,109],[-60,156]).slice(0,-1)])
  road('river-down',cross,join,curve([-264,268.2],[-362,289],[-376,371],[-375,450]).slice(0,-1))
  road('river-up',s,cross,curve([-333,366],[-285,332],[-294,305],[-264,268.2]).slice(0,-1))
  // 回头弯与北向汇入分别接顺各自的导流鼻，保留中间的回转曲线。
  const turn=node('river-turn',[-160,65],3.5)
  road('river-return',bend,turn,curve([-190,227.5],[-250,241],[-185,122],[-160,65]).slice(0,-1))
  road('river-northbound',turn,n,curve([-160,65],[-139,22],[-112,-21],[-110,-80]).slice(0,-1))
  road('to-yangming',split,exit,curve([18,113.1],[104,89],[203,13],[317,13]))
  road('to-bridge',crown,head,[...curve([161,-116],[116,-128],[92,-127],[61,-88]),
    ...curve([61,-88],[26,-38],[22,-13],[-15,-13])])
  road('from-yangming',eastFork,crown,[[111,-13],...curve([111,-13],[51,-65],[115,-91],[161,-116]).slice(0,-1)])

  // 主桥两侧的非机动车引道单独成路，地面端与桥面端均不接入机动车匝道。
  const cycle:CrossSectionProfile={...rampProfile(1),id:'bayi-bike',name:'八一大桥 · 非机动车引道'}
  cycle.lanes[0].type='BIKE'
  const south=node('bike-west-out',[-474,-219],7)
  const lower=node('bike-down',[-98,8],7)
  road('bike-deck-out',south,lower,curve([-474,-219],[-254,-74],[-185,-8],[-98,8]).slice(0,-1),cycle)
  const landing=node('bike-landing',[-118,21],0)
  road('bike-south-loop',lower,landing,[
    ...curve([-98,8],[-42,18],[-32,81],[-82,74]),
    ...curve([-82,74],[-128,68],[-152,27],[-118,21]).slice(0,-1),
  ],cycle)
  // 南侧下桥后穿过高架下方接阳明路地面辅路，北侧从下正街方向绕入上桥引道。
  const service={...cycle,name:'阳明路地面辅路 · 自行车道',id:'bayi-bike-service'}
  road('bike-yangming',landing,node('bike-south',[-235,278],0),[
    ...curve([-118,21],[-70,13],[6,36],[12,82]),
    ...curve([12,82],[20,146],[-146,218],[-235,278]).slice(0,-1),
  ],service)
  const foot=node('bike-foot',[-77,-45],0)
  road('bike-xiazheng',node('bike-north',[265,-38],0),foot,[
    ...curve([265,-38],[156,-136],[99,-70],[35,-31]),
    ...curve([35,-31],[-2,-9],[-52,-20],[-77,-45]).slice(0,-1),
  ],{...cycle,name:'下正街 · 自行车道',id:'bayi-bike-street'})
  const upper=node('bike-up',[-129,-34],7)
  const arc=node('bike-north-arc',[-23,-82],4.6)
  road('bike-north-climb',foot,arc,curve([-77,-45],[-96,-86],[-59,-123],[-23,-82]).slice(0,-1),cycle)
  road('bike-north-loop',arc,upper,curve([-23,-82],[19,-44],[-37,-8],[-129,-34]).slice(0,-1),cycle)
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
  if (isBayi) pairs.push(
    {fromNodeId:'bike-west-out',toNodeId:'bike-south',volumePerHour:240},
    {fromNodeId:'bike-north',toNodeId:'bike-west-in',volumePerHour:240},
  )
  const vehicleMix={ratios:isBayi?[{type:'CAR',ratio:.8},{type:'BIKE',ratio:.2}]:[{type:'CAR',ratio:1}]}
  const odConfig={pairs,vehicleMix}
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
    if (isBayi && lane.type==='CAR') restriction.allowedVehicleTypes=['CAR','BUS','TRUCK']
    restriction.speedLimit=lane.type==='BIKE'?20:segment.profile.lanes.length===1 || segment.profile.id==='bayi-collector'?40:60
    rules(segment.startNodeId).laneRestrictions.push({laneId:lane.id,restriction})
  }
  // 共板两端仅允许同向汇入和分出，禁止从一侧匝道直接掉头至另一侧。
  const {junctions}=buildLaneMovements(scene.network,new Map(),new Map())
  for (const id of ['river-crossing','loop-fork']) {
    const j=junctions.get(id)
    if (!j) continue
    const shared=(id:string)=>segments.get(id)!.profile.id==='bayi-collector'
    const laneConnectors=[...j.incoming.values()].flatMap(({lane:a})=>[...j.outgoing.values()]
      .filter(b=>shared(a.segmentId)!==shared(b.segmentId)).map(b=>({
      id:'link-'+a.id+'-'+b.id,fromLaneId:a.id,toLaneId:b.id,
      fromAnchor:laneAnchors(segments.get(a.segmentId)!)[a.index],
      toAnchor:laneAnchors(segments.get(b.segmentId)!)[b.index],
    })))
    rules(id).laneConnectors=laneConnectors
  }
  scene.ruleSets.push(...sets.values())
  return scene
}
