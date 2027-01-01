import type { CrossSectionProfile, TurnDirection } from '@/types/road-network'

// 旧工程只存了进口 ID。按当时的进口编号恢复分道，避免套用后来调整的模板。
function legacyApproach(id:string) {
  const match = /^approach-(\d+)-(\d+)-(start|end)$/.exec(id)
  if (!match) return
  const count = Number(match[1]), out = Number(match[2])
  if (!['2-1','3-2','4-2','4-3','5-3','6-3'].includes(count+'-'+out)) return
  const turns:TurnDirection[][] = Array.from({length:count},(_,i) =>
    i < (count >= 5 ? 2 : 1) ? ['LEFT'] :
    i < count-1 ? ['STRAIGHT'] :
    (count===4 && out===2) || count===6 ? ['RIGHT'] : ['STRAIGHT','RIGHT'])
  return {atStart:match[3]==='start',turns}
}

// 仅在读取旧断面时补缺，不改写输入，也不回查可能已变更的系统目录。
export function readSection(profile:CrossSectionProfile): CrossSectionProfile {
  const p={...profile}
  if (p.ramp===undefined && (p.id==='ramp-1lane' || p.id==='ramp-2lane')) p.ramp=true
  if (p.furniture===undefined && /^viaduct-deck-(2|4|6)$/.test(p.id)) p.furniture='VIADUCT'
  if (p.approach===undefined) {
    const plan=legacyApproach(p.id)
    if (plan) p.approach=plan
  }
  if (p.junctionGuides===undefined && !p.approach && p.id==='viaduct-approach' &&
      p.lanes?.length===8 && p.lanes.every((lane,i)=>lane.direction===(i<3?'FORWARD':'BACKWARD'))) {
    p.junctionGuides={atStart:true,dividers:[0,2]}
  }
  return p
}
