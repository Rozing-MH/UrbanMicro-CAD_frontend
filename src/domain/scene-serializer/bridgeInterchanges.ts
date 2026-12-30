import type { CrossSectionProfile, Point2D, RoadNode, TopologyData } from '@/types/road-network'
import { isRampProfile, laneAnchors, mainRoadProfile, rampProfile, sectionWidth } from '@/utils/roadProfiles'
import { buildLaneMovements } from '@/services/laneMovements'
import { defaultRestriction, markingRule } from '@/services/laneRestrictions'
import type { TrafficRuleSetData } from '@/types/traffic-rule'
import { polylineLength } from '@/services/polylineGeometry'
import { circleArc } from '@/services/roadConnections'
import { riverOutline } from '@/services/bayiRiver'
import { recalculateBoundary } from '@/services/topologyHealingService'
import { readProjectData } from './project-file'
import type { SceneSerializer } from './scene-serializer'

export const bridgeAssets = [
  {id:'builtin:bayi',name:'南昌八一大桥立交',detail:'赣江南引桥 · 街巷及骑行道',roads:'阳明路 / 沿江大道'},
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
  const builder=networkBuilder()
  const {node,road,topology}=builder
  const bridge=deck(4,'八一大桥 · 阳明路')
  const bank=mainRoadProfile(4)
  bank.name='沿江大道 · 桥下段'
  bank.id='bayi-bank'
  const west=node('west',[-466,-231],7)
  const head=node('bridgehead',[-50,0],7)
  const eastFork=node('yangming-in',[207,0],7)
  const exit=node('yangming-out',[354,0],7)
  road('bayi',west,head,curve([-466,-231],[-236,-81],[-164,0],[-50,0]).slice(0,-1),bridge)
  road('yangming',head,eastFork,[],bridge)
  road('yangming-east',eastFork,exit,[],bridge)
  const footEast=node('east-foot',[495,0],0)
  road('east-approach',exit,footEast,[],bridge)
  road('east-street',footEast,node('east',[608,0],0),[],bridge)
  // 沿江大道与集散道在不同高程相交。以交叉投影为原点，u 向阳明路，v 向桥面右侧。
  // 沿江轴线 y = -2x - 300，集散道轴线 y = 123 - 0.55x。
  const norm=Math.hypot(1,.55)
  const x0=-(300+123)/(2-.55),y0=123-.55*x0
  const local=(u:number,v:number):XY=>[x0+(u+.55*v)/norm,y0+(v-.55*u)/norm]
  const bankAt=(s:number,d=0):XY=>[x0-(s+2*d)/Math.sqrt(5),y0+(2*s-d)/Math.sqrt(5)]
  const arcPoints=(p:XY,r:number,start:number,sweep:number):XY[]=>
    circleArc(point(p),r,start,sweep,.025).map(({x,y})=>[x,y])
  const north=node('north',[-20,-260],0)
  const narrow=node('quay-taper',[-49,-202],0)
  const n=node('yanjiang-north',[-110,-80],0)
  const off=node('north-exit',bankAt(-140),0)
  const s=node('yanjiang-exit',bankAt(126),0)
  const join=node('yanjiang-merge',bankAt(310),0)
  const quay=node('quay',[-81,-138],0)
  const avenue=mainRoadProfile(6)
  avenue.name='沿江北大道 · 北段'
  avenue.id='bayi-north'
  road('river-avenue',north,narrow,[],avenue)
  road('river-north',narrow,quay,[],bank)
  road('river-quay',quay,n,[],bank)
  road('yanjiang',n,off,[],bank)
  road('river-center',off,s,[],bank)
  road('river-merge',s,join,[],bank)
  road('river-south',join,node('south',bankAt(390),0),[],bank)

  const shared=mainRoadProfile(4)
  shared.id='bayi-collector'
  shared.name='八一桥集散道 · 双向四车道'
  shared.median={type:'BARRIER',width:.55}
  shared.sidewalk={leftWidth:.5,rightWidth:.5,hasCurb:true}
  shared.totalWidth=sectionWidth(shared)
  const loopDeck=mainRoadProfile(2)
  loopDeck.id='bayi-collector-loop'
  loopDeck.name='八一桥集散道 · 双向两车道'
  loopDeck.median=shared.median
  loopDeck.sidewalk=shared.sidewalk
  loopDeck.totalWidth=sectionWidth(loopDeck)
  const station=(id:string,x:number,z=7)=>node(id,[x,123-.55*x],z)
  const cross=node('river-crossing',local(60,0),7)
  const bend=station('return-fork',-153)
  const weave=station('collector-weave',-105)
  const fork=station('collector-fork',-60)
  const foot=station('collector-foot',18)
  // 外环从斜桥切线进入圆弧，在北端水平切出。内环从阳明路向西入弯，绕半圆接回共板。
  const radius=84, cx=168, cy=123-.55*cx-radius*norm
  const angle=Math.atan2(1,.55)
  const outer=arcPoints([cx,cy],radius,angle,-angle-Math.PI/2)
  const rise=node('loop-rise',outer[0],14)
  const crown=node('loop-fork',[cx-18,cy-radius],14)
  road('collector-south',cross,bend,[],shared)
  road('collector-west',bend,weave,[],shared)
  road('collector',weave,fork,[],shared)
  // 两支单道在同一断面进出，内侧两道沿斜桥继续往返回环。
  road('collector-east',fork,foot,[],loopDeck)
  road('collector-rise',foot,rise,[],loopDeck)
  road('collector-over',rise,crown,outer.slice(1),loopDeck)

  // 沿江北来先从集散桥下穿过，在西侧回转爬升，回到桥上再与南来匝道并排。
  const branchOffset=rampProfile(1).totalWidth/2+.3
  const shoulder=bank.totalWidth/2+branchOffset
  const heading=Math.atan2(2-.55,-1-2*.55)
  const r=26, u=-(shoulder+r*(1-Math.cos(heading)))/Math.sin(heading)
  const loop=arcPoints([u,r],r,heading-Math.PI/2,2*Math.PI-heading).map(([x,y])=>local(x,y))
  const low=node('north-under',bankAt(52,shoulder),0)
  const entry=node('north-turn',loop[0],2.5)
  const high=node('north-crest',loop.at(-1)!,7)
  road('north-off',off,low,[bankAt(-102,shoulder),bankAt(20,shoulder)])
  road('north-rise',low,entry)
  road('north-loop',entry,high,loop.slice(1,-1))
  road('north-up',high,cross)
  // 西侧外弯绕过回转道后落回沿江大道，东侧上桥道从另一侧汇入。
  const down=node('river-descent',local(-64,-10),7)
  const footDown=node('river-foot',bankAt(243,shoulder),0)
  const shoulderTurn=node('river-west',local(-159,37),3.5)
  road('river-down',cross,down,[local(18,-6),local(-36,-10)])
  road('river-outer',down,shoulderTurn,arcPoints([-112,37],47,-Math.PI/2,-Math.PI/2)
    .slice(0,-1).map(([x,y])=>local(x,y)))
  road('river-bank',shoulderTurn,footDown,curve(local(-159,37),local(-159,80),bankAt(195,shoulder),bankAt(243,shoulder)).slice(0,-1))
  road('river-join',footDown,join,[bankAt(270,shoulder)])
  const up=node('river-rise',bankAt(68,-15),3)
  road('river-exit',s,up,[bankAt(94,-shoulder)])
  road('river-up',up,cross,curve(bankAt(68,-15),bankAt(35,-17),local(8,7),local(30,5)))

  // 集散道返回沿江北行。两条路的外缘平行线相交，按回转半径退到切点。
  const side=shared.totalWidth/2+branchOffset, turnRadius=22
  const tangent=(shoulder-side*Math.cos(heading))/Math.sin(heading)+turnRadius*Math.tan(heading/2)
  const back=arcPoints([tangent,-side-turnRadius],turnRadius,Math.PI/2,heading).map(([x,y])=>local(x,y))
  const returnStart=node('river-turn',back[0],6)
  const returnEnd=node('river-tangent',back.at(-1)!,4.5)
  road('river-return',bend,returnStart,[local(tangent+20,-side)])
  road('river-arc',returnStart,returnEnd,back.slice(1,-1))
  road('river-northbound',returnEnd,n,[bankAt(-200,-shoulder),bankAt(-364,-shoulder)])
  // 下桥匝道的圆心同时距主桥分口、斜桥汇入线一个半径。切点之后留直线渐收间距。
  const startX=head.position.x+bridge.totalWidth*.4
  const startY=head.position.y+bridge.totalWidth/2+branchOffset
  const rampOffset=loopDeck.totalWidth/2+branchOffset
  const exitLine=fork.position.y+.55*fork.position.x-(rampOffset+.5)*norm
  const southR=(exitLine-startY-.55*startX)/(1+norm)
  const southArc=arcPoints([startX,startY+southR],southR,-Math.PI/2,Math.PI-Math.atan(.55))
  const elbow=node('bridge-bend',southArc.at(-1)!,7)
  // 节点内从主路中心起笔，切口外保留圆弧。出口前两处采样共同固定切向。
  const first=southArc.findIndex(([x])=>x>=startX+bridge.totalWidth*.4)
  road('bridge-south',head,elbow,southArc.slice(first,-1))
  road('bridge-merge',elbow,fork,[16,32].map(d=>[elbow.position.x-d,elbow.position.y+.55*d]))
  const approach=node('yangming-bend',[181,43],7)
  // 出口先与两道段平行，沿斜桥切线离开导流鼻，再转向阳明路。
  const depart:XY=[fork.position.x+25,fork.position.y-.55*25+rampOffset*norm]
  road('to-yangming',fork,approach,[depart,
    ...curve(depart,[depart[0]+70,depart[1]-.55*70],[116,64],[181,43]).slice(0,-1)])
  road('yangming-merge',approach,exit,curve([181,43],[243,23],[276,12],[320,12]))
  const top=cy-radius
  // 环顶双向两道分到两支单行匝道。外支回主桥，内支从阳明路接入。
  const single=rampProfile(1)
  const westBend=node('bridge-return',[16,-85],11.5)
  const upperY=top+(single.totalWidth+.3)/2
  const lowerY=-(bridge.totalWidth+single.totalWidth)/2-.3
  road('to-bridge',crown,westBend,curve([cx-18,top],[86,top-11],[44,-152],[16,-85]).slice(0,-1),single)
  road('bridge-entry',westBend,head,curve([16,-85],[-4,-40],[-8,lowerY],[-32,lowerY]),single)
  const innerR=(lowerY-upperY)/2
  const inner=arcPoints([cx-53,lowerY-innerR],innerR,Math.PI/2,Math.PI)
  const start=node('yangming-turn',inner[0],7)
  const end=node('yangming-crest',inner.at(-1)!,14)
  road('from-yangming',eastFork,start,[[165,lowerY],[137,lowerY]],single)
  road('yangming-loop',start,end,inner.slice(1,-1),single)
  road('loop-entry',end,crown,[[135,upperY]],single)

  bayiStreets(builder,quay,footEast)
  return topology
}

function bayiStreets({node,road}:ReturnType<typeof networkBuilder>,quay:RoadNode,footEast:RoadNode) {
  // 两处坡脚经真实车道连接器接进辅路。仅骑行途经的一侧增设自行车道。
  function street(id:string,name:string,single=false,bike=false) {
    const profile=mainRoadProfile(2)
    profile.id='street-'+id
    profile.name=name
    profile.median={type:'NONE',width:0}
    profile.sidewalk={leftWidth:1,rightWidth:1,hasCurb:true}
    if (single) profile.lanes.pop()
    // 混合断面按从左到右排列，两侧骑行道分别靠各自行进方向的右侧路缘。
    if (bike) {
      if (single) profile.lanes.push({id:'cycle',type:'BIKE',direction:'FORWARD',width:2.5})
      else {
        profile.lanes.reverse()
        profile.lanes.unshift({id:'cycle',type:'BIKE',direction:'BACKWARD',width:2.5})
      }
    }
    profile.totalWidth=sectionWidth(profile)
    return profile
  }
  const xia=street('xiazheng','下正街')
  const westbound=street('west','阳明路辅路 · 西行',true)
  const eastbound=street('east','阳明路辅路 · 东行',true)
  const xw=node('xia-west',[44,-100],0)
  const xe=node('xia-east',[135,-72],0)
  const xn=node('xia-north',[280,-34],0)
  const xs=node('service-east',[280,38],0)
  road('xiazheng-bank',quay,xw,curve([-81,-138],[-44,-119],[0,-113],[44,-100]).slice(0,-1),xia)
  road('xiazheng',xw,xe,[],street('xia-bike','下正街 · 含自行车道',false,true))
  road('xiazheng-east',xe,xn,curve([135,-72],[202,-52],[228,-34],[280,-34]).slice(0,-1),xia)
  road('xiazheng-north',node('xia-north-end',[327,-205],0),xn,[[308,-133]],xia)
  road('xiazheng-under',xn,xs,[],xia)
  road('service-north',footEast,xn,[[456,-23],...curve([456,-23],[434,-36],[414,-34],[280,-34]).slice(0,-1)],westbound)
  road('service-south',xs,footEast,curve([280,38],[414,38],[434,39],[456,25]),eastbound)

  // 斜桥两侧分向辅路在桥下折返，南侧街巷经两处路口接入辅路。
  const access=node('service-cycle',[-20,113],0)
  const turn=node('service-turn',[-132,174.6],0)
  const cross=node('service-west',[-111,208.05],0)
  const junction=node('service-lane',[183,46.35],0)
  road('service-down',xs,access,curve([280,38],[160,0],[112,40.4],[-20,113]).slice(0,-1),westbound)
  road('service-westbound',access,turn,[],street('west-bike','阳明路辅路 · 西行含自行车道',true,true))
  road('service-under',turn,cross,[],westbound)
  road('service-up',cross,junction,[],eastbound)
  road('service-entry',junction,xs,curve([183,46.35],[222,25],[244,60],[280,38]).slice(0,-1),eastbound)
  const alley=street('wanyi','西万宜巷')
  const sw=node('wanyi-west-junction',[-83,260],0)
  const se=node('wanyi-east-junction',[209,108],0)
  road('wanyi-access',cross,sw,[],alley)
  road('wanyi-west',node('wanyi-end',[-155,327],0),sw,[[-121,287]],alley)
  road('wanyi',sw,se,curve([-83,260],[35,170],[142,108],[209,108]).slice(0,-1),alley)
  road('wanyi-east',se,node('wanyi-out',[380,103],0),[],street('east-wanyi','东万宜巷'))
  road('wanyi-link',se,junction,[],alley)
  const southEast=node('jiqingli-junction',[229,213],0)
  road('jiqingli',sw,southEast,curve([-83,260],[45,266],[133,218],[229,213]).slice(0,-1),street('jiqingli','吉庆里路'))
  road('jiqingli-east',southEast,node('jiqingli-end',[395,205],0),[],street('jiqingli','吉庆里路'))
  road('jiqingli-link',southEast,se,[],street('jiqingli-link','吉庆里路 · 连接段'))

  // 回旋引道跟随桥墩、停车场和牡丹亭地块边界，直边与不等半径的圆角相接。
  const cycle:CrossSectionProfile={...rampProfile(1),id:'bayi-bike',name:'八一大桥 · 非机动车引道'}
  cycle.lanes[0].type='BIKE'
  const south=node('bike-west-out',[-474,-219],7)
  const lower=node('bike-down',[-98,8],7)
  road('bike-deck-out',south,lower,curve([-474,-219],[-254,-74],[-185,-8],[-98,8]).slice(0,-1),cycle)
  const landing=node('bike-landing',[-118,18],0)
  road('bike-south-loop',lower,landing,[
    ...curve([-98,8],[-65,14],[-38,24],[-51,54]),
    ...curve([-51,54],[-62,79],[-74,89],[-96,75]),
    [-128,53],
    ...curve([-128,53],[-150,38],[-142,15],[-118,18]).slice(0,-1),
  ],cycle)
  road('bike-yangming',landing,access,curve([-118,18],[-40,28],[10,74],[-20,113]).slice(0,-1),cycle)
  road('bike-service',turn,node('bike-south',[-206,206],0),[[-171,193]],cycle)
  road('bike-xiazheng',node('bike-north',[200,-215],0),xe,[[161,-134]],cycle)
  const foot=node('bike-foot',[-76,-43],0)
  road('bike-park',xw,foot,curve([44,-100],[13,-36],[12,-11],[-76,-43]).slice(0,-1),cycle)
  const upper=node('bike-up',[-129,-34],7)
  const arc=node('bike-north-arc',[-28,-84],4.3)
  road('bike-north-climb',foot,arc,curve([-76,-43],[-103,-53],[-90,-99],[-64,-92]),cycle)
  road('bike-north-loop',arc,upper,[
    ...curve([-28,-84],[4,-77],[-4,-25],[-33,-22]),
    ...curve([-33,-22],[-64,-19],[-95,-25],[-129,-34]).slice(0,-1),
  ],cycle)
  road('bike-deck-in',upper,node('bike-west-in',[-458,-243],7),
    curve([-129,-34],[-196,-53],[-264,-116],[-458,-243]).slice(0,-1),cycle)
}

// 缩略图和可编辑样例使用同一批线位，按道路类型区分颜色。
export function bridgePreview(id:string) {
  const isBayi=id==='builtin:bayi'
  const {segments}=isBayi?bayi():century()
  return {box:isBayi?'-500 -290 1130 950':'-640 -640 1280 1280',
    river:isBayi?riverOutline():undefined,
    lines:segments.map(s=>({id:s.id,main:s.profile.lanes.length>1,bike:s.profile.lanes.every(l=>l.type==='BIKE'),
      points:s.centerLine.map(p=>Math.round(p.x)+','+Math.round(p.y)).join(' ')}))}
}

export function createBridgeScene(id:string,serializer:SceneSerializer) {
  const isBayi=id==='builtin:bayi'
  const topologyData=isBayi?bayi():century()
  // 四个主方向逐对发车，八一立交另配地面街巷和两条过桥骑行路线。
  const ends=['west','north','east','south']
  const pairs=ends.flatMap((fromNodeId,i)=>ends.flatMap((toNodeId,j)=>
    i===j ? [] :
      [{fromNodeId,toNodeId,volumePerHour:Math.abs(i-j)===2?360:120}]))
  if (isBayi) pairs.push(
    {fromNodeId:'bike-west-out',toNodeId:'bike-south',volumePerHour:240},
    {fromNodeId:'bike-north',toNodeId:'bike-west-in',volumePerHour:240},
    {fromNodeId:'south',toNodeId:'xia-north-end',volumePerHour:120},
    {fromNodeId:'xia-north-end',toNodeId:'east',volumePerHour:120},
    {fromNodeId:'east',toNodeId:'wanyi-end',volumePerHour:120},
    {fromNodeId:'wanyi-end',toNodeId:'east',volumePerHour:120},
    {fromNodeId:'wanyi-out',toNodeId:'xia-north-end',volumePerHour:120},
    {fromNodeId:'wanyi-end',toNodeId:'wanyi-out',volumePerHour:120},
    {fromNodeId:'jiqingli-end',toNodeId:'wanyi-end',volumePerHour:90},
    {fromNodeId:'wanyi-out',toNodeId:'jiqingli-end',volumePerHour:90},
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
    const ramp=isRampProfile(segment.profile) || segment.profile.id.startsWith('bayi-collector')
    const street=segment.profile.id.startsWith('street-')
    const next=segment.profile.lanes[lane.index+1]
    if (street && next && lane.type!==next.type) Object.assign(restriction,markingRule('SOLID_WHITE'))
    restriction.speedLimit=lane.type==='BIKE'?20:street?30:ramp?40:60
    rules(segment.startNodeId).laneRestrictions.push({laneId:lane.id,restriction})
  }
  // 南北两个入口均能选上桥道或阳明路出口。斜桥分口和环顶按物理顺序自动衔接。
  if (isBayi) {
    const {junctions}=buildLaneMovements(scene.network,new Map(),new Map())
    const shared=(id:string)=>segments.get(id)!.profile.id==='bayi-collector'
    for (const [id,j] of junctions) {
      const arms=nodes.get(id)!.connectedSegmentIds
      const river=id==='river-crossing'
      const weave=id==='collector-weave'
      if (!river && !weave && !arms.some(key=>segments.get(key)!.profile.id.startsWith('street-'))) continue
      // 地面交叉口按车型接续。沿江及阳明路直行保持原车道，辅路从外侧进出。
      for (const {lane:a} of j.incoming.values()) for (const b of j.outgoing.values()) {
        if (a.segmentId===b.segmentId || a.type!==b.type) continue
        if (river && shared(a.segmentId)===shared(b.segmentId)) continue
        const x=segments.get(a.segmentId)!,y=segments.get(b.segmentId)!
        // 从回环回来的内道车辆可在四道段换到外道，再分往沿江北行。
        if (weave && !(a.segmentId==='collector' && a.index===2 && b.segmentId==='collector-west')) continue
        if (!river && !weave) {
          // 沿江中央分隔带连续，下正街仅接北行侧。辅路在引桥落地处接阳明路东段。
          if (id==='quay' && ((x.id==='river-north' && y.id==='xiazheng-bank') ||
            (x.id==='xiazheng-bank' && y.id==='river-quay'))) continue
          if (id==='east-foot' && ![x.id,y.id].includes('east-street')) continue
          const wideX=x.profile.lanes.length===4, wideY=y.profile.lanes.length===4
          if (wideX && wideY && a.index!==b.index) continue
          if (wideX!==wideY && ![0,3].includes(wideX?a.index:b.index)) continue
        }
        rules(id).laneConnectors.push({
          id:'link-'+a.id+'-'+b.id,fromLaneId:a.id,toLaneId:b.id,
          fromAnchor:laneAnchors(x)[a.index],toAnchor:laneAnchors(y)[b.index],
        })
      }
    }
  }
  scene.ruleSets.push(...sets.values())
  return scene
}
