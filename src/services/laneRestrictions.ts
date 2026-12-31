import { simulationDefaults } from '@/types/simulation'
import type { Lane, CrossSectionProfile } from '@/types/road-network'
import type { VehicleType } from '@/types/simulation'
import type { LaneMarkingType, LaneRestriction } from '@/types/traffic-rule'
import { laneLayout } from '@/utils/roadProfiles'

export const vehicleLabels: Record<VehicleType, string> = {
  CAR: '小客车', BUS: '公交', TRUCK: '货车', BIKE: '自行车', TRAM: '有轨电车',
}
export const vehicleTypes = Object.keys(vehicleLabels) as VehicleType[]

export function markingRule(markingType: LaneMarkingType) {
  const allowed = !markingType.includes('SOLID')
  return { markingType, allowLeftChange: allowed, allowRightChange: allowed }
}

export function vehicleRule(allowedVehicleTypes: string[]) {
  return { allowedVehicleTypes, isBusOnly: allowedVehicleTypes.length === 1 && allowedVehicleTypes[0] === 'BUS' }
}

/** 和断面标线共用车道索引递增一侧的边界。无手动规则时由当前断面推导，不写入工程。 */
export function defaultRestriction(lane: Lane, profile: CrossSectionProfile, speedLimit = simulationDefaults().speedLimit): LaneRestriction {
  const next = profile.lanes[lane.index + 1]
  const marking = !next ? 'SOLID_WHITE'
    : laneLayout(profile).medianIndex === lane.index + 1 ? 'SOLID_YELLOW'
    : lane.direction === next.direction ? 'DASHED_WHITE' : 'DOUBLE_SOLID_YELLOW'
  return {
    laneId: lane.id, speedLimit,
    ...vehicleRule(lane.type === 'CAR' ? [...vehicleTypes] : [lane.type]),
    ...markingRule(marking),
  }
}
