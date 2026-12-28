import type { CrossSectionProfile, Point2D, RoadNode, TopologyData } from '@/types/road-network'
import type { TrafficRuleSetData } from '@/types/traffic-rule'
import { polylineLength } from '@/services/polylineGeometry'
import { mainRoadProfile, rampProfile, sectionWidth, type MainLaneCount } from '@/utils/roadProfiles'

export const viaductAsset = {
  id:'builtin:viaduct', name:'中式高架', category:'VIADUCT', thumbnail:'',
}

/** 桥上快速路跨过桥下信控十字。两侧各设一上一下，主辅路只通过匝道互通。 */
export function viaductData(count: MainLaneCount) {
  const topologyData: TopologyData = {version:1,nodes:[],segments:[],lanes:[],halfEdges:[],laneArrows:[]}
  const ruleSets: TrafficRuleSetData[] = []
  function node(id: string,x: number,y: number,elevation=0,controlMode: RoadNode['controlMode']='NONE') {
    const n: RoadNode = {id,position:{x,y},elevation,controlMode,connectedSegmentIds:[],polygonVertices:[]}
    topologyData.nodes.push(n)
    if (controlMode!=='NONE') ruleSets.push({
      nodeId:id,nodeControlMode:controlMode,crosswalkEnabled:false,
      laneConnectors:[],laneArrows:[],laneRestrictions:[],turnRestrictions:[],
      trafficLight:controlMode==='TRAFFIC_LIGHT' ? {
        id:'light-'+id,nodeId:id,strategy:'FIXED',sensors:[],currentStepIndex:0,timeInCurrentStep:0,
        steps:[{id:'initial',greenLanes:[],minGreenTime:15,maxGreenTime:15,yellowTime:3,allRedTime:1,sensorBindings:[]}],
      } : null,
    })
    return n
  }
  function road(id: string,a: RoadNode,b: RoadNode,profile: CrossSectionProfile,via: Point2D[] = []) {
    const centerLine = [a.position,...via,b.position]
    a.connectedSegmentIds.push(id)
    b.connectedSegmentIds.push(id)
    topologyData.segments.push({
      id,startNodeId:a.id,endNodeId:b.id,profile:structuredClone(profile),centerLine,
      isCurved:via.length>0,length:polylineLength(centerLine),
      elevation:{startZ:a.elevation,endZ:b.elevation,mode:a.elevation || b.elevation ? 'BRIDGE' : 'GROUND'},
    })
  }
  const deck = mainRoadProfile(count)
  deck.id = 'viaduct-deck-'+count
  deck.name = '高架主线 · 双向'+count+'车道'
  const service = mainRoadProfile(6)
  service.id = 'viaduct-service'
  service.name = '桥下辅路 · 双向六车道'
  service.median = {type:'GRASS',width:12}
  service.totalWidth = sectionWidth(service)
  // 两段都从十字口向外绘制，BACKWARD 是进口。分隔带偏移 3.5 m 后桥墩仍位于绿化带内。
  const approach = structuredClone(service)
  approach.id = 'viaduct-approach'
  approach.name = '桥下路口 · 五进三出'
  for (const id of ['l7','l8']) approach.lanes.push({...service.lanes[5],id})
  approach.totalWidth = sectionWidth(approach)
  const cross = node('n1',0,0,0,'TRAFFIC_LIGHT')
  road('cross_n',cross,node('n_ext_n',0,-180),mainRoadProfile(4))
  road('cross_s',cross,node('n_ext_s',0,180),mainRoadProfile(4))
  const west = node('deck_w',-415,0,8,'YIELD')
  const east = node('deck_e',415,0,8,'YIELD')
  road('viaduct',west,east,deck)
  for (const side of [-1,1]) {
    const end = side<0?'w':'e'
    const high = side<0?west:east
    const low = node('service_'+end,side*188,0,0,'YIELD')
    const change = node('widen_'+end,side*112,0,0,'YIELD')
    road('high_'+end,high,node('high_end_'+end,side*545,0,8),deck)
    road('low_'+end,low,node('low_end_'+end,side*505,0),service)
    road('service_'+end,change,low,service)
    road('under_'+end,cross,change,approach)
    for (const flank of [-1,1]) {
      const ramp = rampProfile(1)
      // 按高架至地面的顺序采样。正 Y 向下，右侧车道沿行车方向分合流。
      const down = flank===-side
      ramp.lanes[0].direction = down?'FORWARD':'BACKWARD'
      const offset = (p: CrossSectionProfile) => flank*((p.totalWidth+ramp.totalWidth)/2+.8)
      const start = offset(deck), finish = offset(service)
      const at = (x: number,y: number) => ({x:side*x,y})
      // 两端保留平行切口。匝道在高位先向外展开，再沿辅路外缘降至地面。
      const curve = Array.from({length:31},(_,i)=>{
        const t = (i+1)/32
        return at(385-52*t,start+(finish-start)*t*t*(3-2*t))
      })
      road('ramp_'+end+(down?'_down':'_up'),high,low,ramp,[
        at(389,start),at(387,start),at(385,start),...curve,at(333,finish),
        at(218,finish),at(216,finish),at(214,finish),
      ])
    }
  }
  return {topologyData,ruleData:{ruleSets}}
}
