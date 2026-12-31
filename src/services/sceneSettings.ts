import type { RoadSegment } from '@/types/road-network'

type Pair = [number,number]
export type RiverSections = [number,number,number][]
export interface River {
  name: string
  origin: Pair
  axis: Pair
  previewRange: Pair
  sections: RiverSections
}
export interface SceneSettings {
  framing?: {phi:number; padding:number}
  river?: River
}
export interface CatalogSettings extends Omit<SceneSettings,'river'> {
  river?: Omit<River,'sections'> & {sections:'SYSTEM_CONFIG' | RiverSections}
}

// 目录引用只在实例化时展开。已加载工程及历史不再跟随下一次目录更新。
let systemSections: RiverSections
export function installRiverSections(rows:RiverSections) {
  // 旧库自定义岸线仍按原目录规则读取。着色器的容量限制只在解析河道时检查。
  if (!orderedSections(rows)) throw new Error('系统河道预设无效，请检查数据库升级')
  systemSections = structuredClone(rows)
}

const coordinate = (n:number)=>Number.isFinite(n) && Math.abs(n)<=100000
const pair = (p:Pair)=>Array.isArray(p) && p.length===2 && p.every(coordinate)
export const MAX_RIVER_SECTIONS = 64
function orderedSections(rows:RiverSections | 'SYSTEM_CONFIG'): rows is RiverSections {
  return Array.isArray(rows) && rows.length>=2 &&
    rows.every((row,i)=>Array.isArray(row) && row.length===3 && row.every(Number.isFinite) &&
      row[1]<row[2] && (!i || row[0]>rows[i-1][0]))
}

function validSections(rows:RiverSections | 'SYSTEM_CONFIG') {
  return orderedSections(rows) && rows.length<=MAX_RIVER_SECTIONS &&
    rows.every((row,i)=>row.every(coordinate) && (!i || row[0]-rows[i-1][0]>=.01))
}

export function checkSceneSettings(settings:CatalogSettings): asserts settings is SceneSettings {
  if (!settings || typeof settings!=='object' || Array.isArray(settings)) throw new Error('场景配置无效')
  const {framing,river} = settings
  if (framing!==undefined && (!Number.isFinite(framing?.phi) || framing.phi<=0 || framing.phi>=Math.PI/2 ||
    !Number.isFinite(framing.padding) || framing.padding<1 || framing.padding>4)) throw new Error('场景取景参数无效')
  if (river!==undefined && (typeof river?.name!=='string' || !river.name.trim() || river.name.length>64 ||
    !pair(river.origin) || !pair(river.axis) || Math.hypot(...river.axis)<1e-6 ||
    !pair(river.previewRange) || river.previewRange[0]>=river.previewRange[1] ||
    !validSections(river.sections))) throw new Error('场景河道参数无效')
}

// 仅用于 U77-C 前未记录参考系的目录和工程。旧工程同时核对端点，避免同名手绘路段误触发。
function legacyBridge(water:boolean): CatalogSettings {
  const framing = {phi:.38,padding:1.12}
  return water ? {framing,river:{name:'赣江',origin:[-120,-60],axis:[-1,2],
    previewRange:[-800,1200],sections:'SYSTEM_CONFIG'}} : {framing}
}

function resolveSettings(settings:CatalogSettings) {
  const result = structuredClone(settings)
  if (result?.river?.sections==='SYSTEM_CONFIG') result.river.sections = structuredClone(systemSections)
  checkSceneSettings(result)
  return result
}

export function catalogSettings(asset:{key:string; river?:boolean; sceneSettings?:CatalogSettings}):SceneSettings {
  if (asset.sceneSettings!==undefined) return resolveSettings(asset.sceneSettings)
  if (asset.river===true || asset.key==='builtin:century' || asset.key==='builtin:bayi')
    return resolveSettings(legacyBridge(asset.river===true))
  return {}
}

export function readSceneSettings(settings:SceneSettings|undefined, roads:ReadonlyMap<string,RoadSegment>):SceneSettings {
  if (settings!==undefined) {
    checkSceneSettings(settings)
    return structuredClone(settings)
  }
  const bridge = roads.get('bayi')
  const bank = roads.get('yanjiang')
  const deck = roads.get('gannan')
  if ((bridge?.profile.id==='bridge-4' && bridge.startNodeId==='west' && bridge.endNodeId==='bridgehead') ||
      (bank?.profile.id==='bayi-bank' && bank.startNodeId==='yanjiang-north' && bank.endNodeId==='north-exit')) {
    return resolveSettings(legacyBridge(true))
  }
  if (deck?.startNodeId==='west-fly' && deck.endNodeId==='east-loop') return resolveSettings(legacyBridge(false))
  return {}
}
