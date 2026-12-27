import type { TrafficLightController } from '@/types/traffic-rule'
import { VEHICLE_SPECS, type SignalFrame, type SimVehicle } from '@/types/simulation'
import type { DirectedLane } from './simulationRoutes'
import { allowsMovement } from './signalPlan'

const EPS = 1e-9
export function lineDistance(lane: DirectedLane, car: SimVehicle) {
  return (1-car.progress)*lane.length-lane.stopOffset
}

/** 每个控制器一只仿真时钟。只在相位边界读取车辆，暂停和重放不依赖墙上时间。 */
export class SignalClock {
  private index = 0
  private phase: SignalFrame['phase'] = 'GREEN'
  private elapsed = 0
  private greenDuration = 0
  private yellowPass = new Map<string,string>()
  private actuated: boolean

  constructor(private controller: TrafficLightController) {
    this.actuated = ['ACTUATED','SENSOR_ACTUATED'].includes(controller.strategy)
    this.reset()
  }

  private get step() { return this.controller.steps[this.index] }

  private beginGreen() {
    this.phase = 'GREEN'
    const {minGreenTime,maxGreenTime} = this.step
    this.greenDuration = this.actuated ? minGreenTime : (minGreenTime+maxGreenTime)/2
    this.yellowPass.clear()
  }

  reset() {
    const {steps,currentStepIndex} = this.controller
    this.index = steps[currentStepIndex] ? currentStepIndex : 0
    this.elapsed = 0
    if (this.step) this.beginGreen()
    else this.phase = 'ALL_RED'
  }

  snapshot(): SignalFrame {
    return {nodeId:this.controller.nodeId,stepIndex:this.index,phase:this.phase,
      elapsed:this.elapsed,greenDuration:this.greenDuration}
  }

  private permitted(lane: DirectedLane, car: SimVehicle) {
    const next = car.plannedRoute[car.currentRouteIndex+1]?.laneId
    return this.step.greenLanes.includes(lane.physicalId) &&
      allowsMovement(this.step, !!next && !!lane.leftExits?.has(next))
  }

  mustStop(lane: DirectedLane, car: SimVehicle) {
    if (lineDistance(lane,car)<-EPS) return false // 已过线车辆继续清空路口
    if (this.phase==='GREEN') return !this.permitted(lane,car)
    return this.phase!=='YELLOW' || this.yellowPass.get(car.id)!==lane.id
  }

  remaining() {
    if (!this.step) return Infinity
    const duration = this.phase==='GREEN' ? this.greenDuration :
      this.phase==='YELLOW' ? this.step.yellowTime : this.step.allRedTime
    return duration-this.elapsed
  }

  advance(dt: number, cars: Map<string,SimVehicle>, lanes: Map<string,DirectedLane>, deceleration: number) {
    this.elapsed += dt
    if (this.remaining()>EPS) return
    if (this.phase==='GREEN') {
      const step = this.step
      let extension = 0
      for (const car of cars.values()) {
        for (const id of [car.currentLaneId,car.targetLaneId]) {
          if (!id) continue
          const lane = lanes.get(id)!
          if (lane.endNodeId!==this.controller.nodeId) continue
          const gap = lineDistance(lane,car)
          if (gap < -EPS) continue
          const permitted = this.permitted(lane,car)
          if (step.movement && step.movement !== 'ALL' && !permitted) continue
          if (this.actuated && this.greenDuration<step.maxGreenTime) {
            for (const binding of step.sensorBindings ?? []) {
              const sensor = this.controller.sensors?.find(s=>s.id===binding.sensorId)
              if (sensor?.laneId===lane.physicalId && gap<=sensor.detectionZoneLength+EPS) {
                extension = Math.max(extension,binding.extensionSeconds)
              }
            }
          }
          // 只给刚结束绿灯且无法舒适停车的本车道车辆一次性黄灯通行权。
          const b = Math.min(deceleration,VEHICLE_SPECS[car.type].comfortableDeceleration)
          if (id===car.currentLaneId && permitted &&
              gap<car.currentSpeed**2/(2*b)) this.yellowPass.set(car.id,id)
        }
      }
      if (extension>EPS) {
        this.greenDuration = Math.min(step.maxGreenTime,this.greenDuration+extension)
        this.yellowPass.clear()
        return
      }
      this.phase = 'YELLOW'
    } else if (this.phase==='YELLOW' && this.step.allRedTime>0) {
      this.phase = 'ALL_RED'
    } else {
      this.index = (this.index+1)%this.controller.steps.length
      this.beginGreen()
    }
    this.elapsed = 0
  }
}
