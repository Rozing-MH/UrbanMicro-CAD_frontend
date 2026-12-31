import { installSimulationDefaults, type SimulationDefaults } from '@/types/simulation'
import { installSystemProfiles } from '@/utils/roadProfiles'
import type { CrossSectionProfile } from '@/types/road-network'
import { riverSections } from './bayiRiver'

export interface SystemSettings {
  simulation:SimulationDefaults
  riverSections:[number,number,number][]
}

export function installSystemCatalog(profiles:CrossSectionProfile[], settings:SystemSettings) {
  const sim = settings?.simulation
  if (!sim?.mix?.ratios?.length || !sim.idm || !sim.mobil ||
    ![sim.flow,sim.duration,...Object.values(sim.idm),...Object.values(sim.mobil)].every(Number.isFinite) ||
    !['CAR','BUS','TRUCK','BIKE','TRAM'].every(key=>Object.hasOwn(sim.specs,key)) ||
    !Array.isArray(settings.riverSections) || settings.riverSections.length<2 ||
    !settings.riverSections.every((row,i)=>row.length===3 && row.every(Number.isFinite) &&
      row[1]<row[2] && (!i || row[0]>settings.riverSections[i-1][0]))) {
    throw new Error('系统预设不完整，请检查数据库升级')
  }
  installSystemProfiles(profiles)
  installSimulationDefaults(sim)
  riverSections.splice(0,riverSections.length,...settings.riverSections)
}

export let skippedSystemSections: string[] = []

export async function loadSystemCatalog() {
  let skipped: string[] = []
  const { templateApi } = await import('@/api/templateApi')
  const [profiles, settings] = await Promise.all([templateApi.listSystemSections(names => { skipped = names }),templateApi.settings()])
  installSystemCatalog(profiles,settings)
  skippedSystemSections = skipped
}
