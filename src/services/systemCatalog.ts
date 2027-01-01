import { installRoadEditing, readRoadEditing, type RoadEditing } from './roadEditing'
import { checkOptions, checkRuntime, installSimulationDefaults, type SimulationDefaults } from '@/types/simulation'
import { LEGACY_DEFAULT_ID, installSystemProfiles } from '@/utils/roadProfiles'
import type { CrossSectionProfile } from '@/types/road-network'
import { installRiverSections } from './sceneSettings'

export interface SystemSettings {
  roadEditing?: RoadEditing
  defaultProfileId?:string
  simulation:SimulationDefaults
  riverSections:[number,number,number][]
}

export function installSystemCatalog(profiles:CrossSectionProfile[], settings:SystemSettings) {
  const sim = settings?.simulation
  if (!sim?.mix?.ratios?.length || !sim.idm || !sim.mobil ||
    ![sim.flow,sim.duration,...Object.values(sim.idm),...Object.values(sim.mobil)].every(Number.isFinite) ||
    !['CAR','BUS','TRUCK','BIKE','TRAM'].every(key=>Object.hasOwn(sim.specs,key))) {
    throw new Error('系统预设不完整，请检查数据库升级')
  }
  // 仅缺字段的旧预设沿用原协议。显式错误不能静默换成另一条断面。
  const defaultId = settings.defaultProfileId === undefined ? LEGACY_DEFAULT_ID : settings.defaultProfileId
  if (typeof defaultId!=='string' || !defaultId.trim()) throw new Error('系统默认横断面标识无效')
  const base = profiles.find(p=>p.id===defaultId)
  if (!base) throw new Error('系统库缺少默认横断面：'+defaultId+'，请检查数据库升级')
  // 刷新时先检查全部输入，失败保留正在使用的目录。
  const editing = readRoadEditing(settings.roadEditing)
  checkOptions(sim)
  checkRuntime(sim)
  installRiverSections(settings.riverSections)
  installSimulationDefaults(sim)
  installSystemProfiles(profiles,base)
  installRoadEditing(editing)
}
