import { VEHICLE_SPECS, type IDMParams, type MOBILParams, type RouteWaypoint, type SimVehicle, type VehicleType } from '@/types/simulation'
import type { buildRoutes, DirectedLane } from './simulationRoutes'

type Routes = ReturnType<typeof buildRoutes>
type Leader = { gap: number; speed: number }

const CHANGE_SECONDS = 2
const MAX_LENGTH = Math.max(...Object.values(VEHICLE_SPECS).map(v => v.length))
const TURN_BONUS = 1 // m/s²，只有恢复计划出口时才加，不能绕过安全条件

function lowerBound(list: SimVehicle[], progress: number) {
  let lo = 0, hi = list.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (list[mid].progress < progress) lo = mid + 1
    else hi = mid
  }
  return lo
}

function dynamics(type: VehicleType, p: IDMParams) {
  const spec = VEHICLE_SPECS[type]
  return {
    a: Math.min(spec.acceleration, p.maxAcceleration),
    b: Math.min(spec.comfortableDeceleration, p.comfortableDeceleration),
  }
}

export function idm(speed: number, limit: number, type: VehicleType, p: IDMParams, leader?: Leader) {
  const {a,b} = dynamics(type,p)
  let interaction = 0
  if (leader) {
    const closing = speed * (speed - leader.speed) / (2 * Math.sqrt(a*b))
    const desired = p.minGap + Math.max(0, speed * p.safeTimeHeadway + closing)
    interaction = (desired / Math.max(0.1, leader.gap)) ** 2
  }
  return a * (1 - (speed / limit) ** p.delta - interaction)
}

// 所有车辆从同一帧读取速度和位置。决策只追加占道，所有纵向结果算完后才替换车辆。
export class TrafficStep {
  private occupancy = new Map<string, SimVehicle[]>()
  private incoming = new Map<string, { car: SimVehicle; distance: number }>()

  constructor(
    private routes: Routes,
    private params: IDMParams,
    private mobil: MOBILParams,
    private mustStop: (lane: DirectedLane, car: SimVehicle) => boolean,
    vehicles: Iterable<SimVehicle>,
  ) {
    for (const car of vehicles) this.add(car)
  }

  limit(id: string, type: VehicleType) {
    const speed = this.routes.restrictions.get(id)?.speedLimit
    return Math.min(this.params.desiredSpeed, VEHICLE_SPECS[type].maxSpeed / 3.6,
      speed && speed > 0 ? speed / 3.6 : Infinity)
  }

  private lane(id: string) {
    return this.routes.lanes.get(id)!
  }

  private next(car: SimVehicle) {
    return car.plannedRoute[car.currentRouteIndex + 1]?.laneId
  }

  private validExit(car: SimVehicle, lane: DirectedLane) {
    const next = this.next(car)
    return !next || (lane.exits.has(next) && this.routes.allows(next,car.type))
  }

  private reserve(id: string, car: SimVehicle) {
    let list = this.occupancy.get(id)
    if (!list) this.occupancy.set(id, list = [])
    list.splice(lowerBound(list,car.progress),0,car)
  }

  private approach(car: SimVehicle) {
    const next = this.next(car)
    const lane = this.lane(car.currentLaneId)
    if (!next || !this.validExit(car,lane) || this.mustStop(lane,car)) return
    const distance = (1-car.progress) * lane.length
    const first = this.incoming.get(next)
    if (!first || distance < first.distance) this.incoming.set(next,{car,distance})
  }

  add(car: SimVehicle) {
    this.reserve(car.currentLaneId,car)
    if (car.targetLaneId) this.reserve(car.targetLaneId,car)
    this.approach(car)
  }

  entranceClear(id: string, type: VehicleType, path?: RouteWaypoint[]) {
    let distance = 0
    for (const step of path ?? [{laneId:id}]) {
      const first = this.occupancy.get(step.laneId)?.[0]
      const length = this.lane(step.laneId).length
      if (first) {
        if (distance + first.progress*length < VEHICLE_SPECS[first.type].length + this.params.minGap) return false
        break
      }
      distance += length
      if (distance >= MAX_LENGTH + this.params.minGap) break
    }
    // 中途发车的车尾也不能覆盖即将驶入的上游车辆。
    const approach = this.incoming.get(id)
    return !approach || approach.distance >= VEHICLE_SPECS[type].length + this.params.minGap
  }

  private leader(car: SimVehicle, lane: DirectedLane): Leader | undefined {
    const list = this.occupancy.get(lane.id) ?? []
    const index = lowerBound(list,car.progress)
    const ahead = list[index] === car ? list[index+1] : list[index]
    if (ahead) return {
      gap: (ahead.progress-car.progress)*lane.length - VEHICLE_SPECS[ahead.type].length,
      speed: ahead.currentSpeed,
    }
    let distance = (1-car.progress)*lane.length
    const stop = {gap:distance-.5, speed:0}
    if (!this.validExit(car,lane)) return stop
    const red = this.mustStop(lane,car)
    // 短段可能比一辆车还短。沿已选路线继续查找，不能把空的下一段当成自由流。
    for (let i=car.currentRouteIndex+1; i<car.plannedRoute.length; i++) {
      const id = car.plannedRoute[i].laneId
      const length = this.lane(id).length
      const first = this.occupancy.get(id)?.[0]
      if (first) {
        const gap = distance + first.progress*length - VEHICLE_SPECS[first.type].length
        return red && stop.gap <= gap ? stop : {gap, speed:first.currentSpeed}
      }
      distance += length
    }
    return red ? stop : undefined
  }

  private acceleration(car: SimVehicle, lane: DirectedLane, leader?: Leader) {
    return idm(car.currentSpeed,this.limit(lane.id,car.type),car.type,this.params,leader)
  }

  private selectTarget(car: SimVehicle, lane: DirectedLane, missed: boolean) {
    if (!lane.leftLaneId && !lane.rightLaneId) return null
    // 过渡期间不能跨越停止线，也不从路段入口把车尾直接伸入上游。
    if (car.progress * lane.length < VEHICLE_SPECS[car.type].length + this.params.minGap ||
        (1-car.progress)*lane.length <= (CHANGE_SECONDS + .1) * this.limit(lane.id,car.type)) return null
    const {bSafe,politenessFactor,threshold} = this.mobil
    const current = this.acceleration(car,lane,this.leader(car,lane))
    let best = threshold
    let target: string | null = null
    for (const id of [lane.leftLaneId,lane.rightLaneId]) {
      if (!id || !this.routes.allows(id,car.type)) continue
      const other = this.lane(id)
      if (!this.validExit(car,other)) continue
      const ahead = this.leader(car,other)
      if (ahead && ahead.gap < this.params.minGap) continue
      const after = this.acceleration(car,other,ahead)
      if (after < -bSafe) continue
      const list = this.occupancy.get(id) ?? []
      const follower = list[lowerBound(list,car.progress)-1]
      let cost = 0
      if (follower) {
        const gap = (car.progress-follower.progress)*lane.length - VEHICLE_SPECS[car.type].length
        if (gap < this.params.minGap) continue
        const braking = this.acceleration(follower,other,{gap,speed:car.currentSpeed})
        if (braking < -bSafe) continue
        cost = this.acceleration(follower,other,this.leader(follower,other)) - braking
      }
      const gain = after - current - politenessFactor*cost + (missed ? TURN_BONUS : 0)
      if (gain > best) {
        best = gain
        target = id
      }
    }
    return target
  }

  prepare(car: SimVehicle) {
    if (car.targetLaneId) return
    const lane = this.lane(car.currentLaneId)
    const missed = !this.validExit(car,lane)
    const id = this.selectTarget(car,lane,missed)
    if (id) {
      car.targetLaneId = id
      car.laneChangeState = id === lane.leftLaneId ? 'CHANGING_LEFT' : 'CHANGING_RIGHT'
      this.reserve(id,car)
    } else if (missed) {
      // 只从实际车道沿合法出口重算至原终点。无路时由虚拟停车线约束，不能报到达。
      const end = this.lane(car.plannedRoute[car.plannedRoute.length-1].laneId).endNodeId
      const detour = this.routes.fromLane(lane.id,end,car.type)
      if (detour) {
        car.plannedRoute = detour
        car.currentRouteIndex = 0
        this.approach(car)
      }
    }
  }

  move(car: SimVehicle, dt: number, guidance: () => number | null): SimVehicle | null {
    const lane = this.lane(car.currentLaneId)
    const target = car.targetLaneId && this.lane(car.targetLaneId)
    const {b} = dynamics(car.type,this.params)
    let limit = this.limit(lane.id,car.type)
    let acc = Infinity, room = Infinity
    for (const occupied of target ? [lane,target] : [lane]) {
      const ahead = this.leader(car,occupied)
      limit = Math.min(limit,this.limit(occupied.id,car.type))
      acc = Math.min(acc,this.acceleration(car,occupied,ahead))
      if (ahead) room = Math.min(room,Math.max(0,ahead.gap-this.params.minGap))
    }
    const remaining = (1-car.progress)*lane.length
    const next = this.next(car)
    if (next && this.validExit(car,lane)) {
      // 提前为较低的下段限速制动。多个进口争用同一出口时只让最近的车先进入。
      limit = Math.min(limit,Math.sqrt(this.limit(next,car.type)**2 + 2*b*remaining))
      const first = this.incoming.get(next)
      if (first && first.car !== car && first.car.currentLaneId !== lane.id) {
        room = Math.min(room,Math.max(0,remaining-this.params.minGap-.5))
      }
    }
    let speed = Math.max(0,Math.min(limit,car.currentSpeed + Math.max(-2*b,acc)*dt))
    let distance = (car.currentSpeed + speed)*dt/2
    // 急停时即使舒适制动不足，也不能穿过前车上一帧的车尾。
    if (distance > room) {
      distance = room
      speed = 0
    }
    const moved = {...car, currentSpeed:speed, progress:car.progress+distance/lane.length,
      totalDistanceTraveled:car.totalDistanceTraveled+distance}
    if (distance >= remaining) {
      if (!next) return null
      if (!this.validExit(car,lane) || target) return {...car,currentSpeed:0}
      moved.currentRouteIndex++
      moved.currentLaneId = next
      moved.currentSpeed = Math.min(speed,this.limit(next,car.type))
      moved.progress = Math.min((distance-remaining)/this.lane(next).length,1-1e-9)
      moved.lateralOffset = 0
    } else if (target) {
      const t = moved.laneChangeProgress = Math.min(1,car.laneChangeProgress+dt/CHANGE_SECONDS)
      const sign = car.laneChangeState === 'CHANGING_LEFT' ? -1 : 1
      moved.lateralOffset = sign*(lane.width+target.width)/2 * t*t*(3-2*t)
      if (t >= 1) {
        moved.currentLaneId = target.id
        moved.targetLaneId = null
        moved.laneChangeState = 'NONE'
        moved.laneChangeProgress = moved.lateralOffset = 0
      }
    } else {
      const correction = guidance()
      const max = lane.width*.8
      moved.lateralOffset = correction == null ? car.lateralOffset*(1-dt*2)
        : Math.max(-max,Math.min(max,car.lateralOffset + correction*dt))
    }
    return moved
  }
}
