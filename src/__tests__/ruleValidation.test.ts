import { describe, it, expect } from 'vitest'
import { validateRules } from '@/services/ruleValidation'
import { buildLaneMovements } from '@/services/laneMovements'
import { signalApproaches } from '@/services/signalMap'
import type { ValidationContext } from '@/services/ruleValidation'
import type { RoadNode, RoadSegment, Lane, LaneArrow } from '@/types/road-network'
import type {
  TrafficLightController,
  LaneRestriction,
  LaneConnector,
  TurnRestriction,
  Crosswalk,
} from '@/types/traffic-rule'

// ============================================================
// Test Data Helpers
// ============================================================

function makeNode(id: string, controlMode: RoadNode['controlMode'] = 'NONE', connectedSegmentIds: string[] = []): RoadNode {
  return {
    id, position: { x: 0, y: 0 }, elevation: 0,
    controlMode, connectedSegmentIds, polygonVertices: [],
  }
}

function makeSegment(id: string, startNodeId: string, endNodeId: string): RoadSegment {
  return {
    id, startNodeId, endNodeId, length: 100,
    centerLine: [{ x: 0, y: 0 }, { x: 100, y: 0 }],
    profile: { id: 'default', name: 'Default', lanes: [], totalWidth: 7, median: { type: 'NONE', width: 0 }, sidewalk: { leftWidth: 0, rightWidth: 0, hasCurb: true } },
    elevation: { startZ: 0, endZ: 0, mode: 'GROUND' },
    isCurved: false,
  } as RoadSegment
}

function makeLane(id: string, segmentId: string, direction: Lane['direction'] = 'FORWARD'): Lane {
  return { id, segmentId, index: 0, direction, type: 'CAR', width: 3.5 }
}

function makeTrafficLight(id: string, nodeId: string, steps: TrafficLightController['steps'] = []): TrafficLightController {
  return { id, nodeId, strategy: 'FIXED', steps, sensors: [], currentStepIndex: 0, timeInCurrentStep: 0 }
}

function makeLaneConnector(id: string, fromLaneId: string, toLaneId: string): LaneConnector {
  return { id, fromLaneId, toLaneId } as LaneConnector
}

function makeLaneRestriction(laneId: string): LaneRestriction {
  return { laneId, speedLimit: 60, allowedVehicleTypes: ['CAR'], markingType: 'SOLID_WHITE', isBusOnly: false, allowLeftChange: true, allowRightChange: true } as LaneRestriction
}

function makeTurnRestriction(nodeId: string, fromSegId: string, toSegId: string, restriction: TurnRestriction['restriction'] = 'NO_LEFT'): TurnRestriction {
  return { nodeId, fromSegmentId: fromSegId, toSegmentId: toSegId, restriction } as TurnRestriction
}

function makeCrosswalk(id: string, nodeId: string): Crosswalk {
  return { id, nodeId, position: 'NORTH' as const, isActive: true } as Crosswalk
}

function makeContext(overrides: Partial<ValidationContext> = {}): ValidationContext {
  return {
    nodes: new Map(),
    segments: new Map(),
    lanes: new Map(),
    laneArrows: new Map(),
    laneConnectors: new Map(),
    laneRestrictions: new Map(),
    turnRestrictions: new Map(),
    trafficLights: new Map(),
    crosswalks: new Map(),
    ...overrides,
  }
}

// ============================================================
// Dangling References
// ============================================================

describe('checkDanglingReferences', () => {
  it('detects dangling lane reference in connector', () => {
    const ctx = makeContext({
      laneConnectors: new Map([['c1', makeLaneConnector('c1', 'missing-lane-1', 'missing-lane-2')]]),
    })
    const result = validateRules(ctx)
    expect(result.issues.length).toBeGreaterThanOrEqual(2)
    expect(result.issues.some(i => i.checkId === 'DANGLING_LANE_REF')).toBe(true)
  })

  it('detects dangling lane reference in restriction', () => {
    const ctx = makeContext({
      laneRestrictions: new Map([['r1', makeLaneRestriction('missing-lane')]]),
    })
    const result = validateRules(ctx)
    expect(result.issues.some(i => i.checkId === 'DANGLING_LANE_REF' && i.ruleType === 'LANE_RESTRICTION')).toBe(true)
  })

  it('detects dangling node reference in traffic light', () => {
    const ctx = makeContext({
      trafficLights: new Map([['tl1', makeTrafficLight('tl1', 'missing-node')]]),
    })
    const result = validateRules(ctx)
    expect(result.issues.some(i => i.checkId === 'DANGLING_NODE_REF' && i.ruleType === 'TRAFFIC_LIGHT')).toBe(true)
  })

  it('detects dangling node reference in turn restriction', () => {
    const ctx = makeContext({
      turnRestrictions: new Map([['tr1', makeTurnRestriction('missing-node', 's1', 's2')]]),
    })
    const result = validateRules(ctx)
    expect(result.issues.some(i => i.checkId === 'DANGLING_NODE_REF' && i.ruleType === 'TURN_RESTRICTION')).toBe(true)
  })

  it('detects dangling node reference in crosswalk', () => {
    const ctx = makeContext({
      crosswalks: new Map([['cw1', makeCrosswalk('cw1', 'missing-node')]]),
    })
    const result = validateRules(ctx)
    expect(result.issues.some(i => i.checkId === 'DANGLING_NODE_REF' && i.ruleType === 'CROSSWALK')).toBe(true)
  })

  it('passes with all valid references', () => {
    const node = makeNode('n1', 'TRAFFIC_LIGHT', ['s1'])
    const seg = makeSegment('s1', 'n1', 'n2')
    const lane = makeLane('s1:lane:0', 's1')

    const ctx = makeContext({
      nodes: new Map([[node.id, node]]),
      segments: new Map([[seg.id, seg]]),
      lanes: new Map([[lane.id, lane]]),
      laneConnectors: new Map([['c1', makeLaneConnector('c1', 's1:lane:0', 's1:lane:0')]]),
    })
    const result = validateRules(ctx)
    expect(result.issues.some(i => i.checkId === 'DANGLING_LANE_REF')).toBe(false)
  })
})

// ============================================================
// Cross-Node Connectors
// ============================================================

describe('checkCrossNodeConnectors', () => {
  it('detects connector spanning non-adjacent segments', () => {
    // seg1: n1→n2, seg2: n3→n4 (no shared node)
    const seg1 = makeSegment('s1', 'n1', 'n2')
    const seg2 = makeSegment('s2', 'n3', 'n4')
    const lane1 = makeLane('s1:lane:0', 's1')
    const lane2 = makeLane('s2:lane:0', 's2')

    const ctx = makeContext({
      segments: new Map([[seg1.id, seg1], [seg2.id, seg2]]),
      lanes: new Map([[lane1.id, lane1], [lane2.id, lane2]]),
      laneConnectors: new Map([['c1', makeLaneConnector('c1', 's1:lane:0', 's2:lane:0')]]),
    })
    const result = validateRules(ctx)
    expect(result.issues.some(i => i.checkId === 'CROSS_NODE_CONNECTOR')).toBe(true)
  })

  it('allows connector between adjacent segments', () => {
    // seg1: n1→n2, seg2: n2→n3 (shared node n2)
    const seg1 = makeSegment('s1', 'n1', 'n2')
    const seg2 = makeSegment('s2', 'n2', 'n3')
    const lane1 = makeLane('s1:lane:0', 's1')
    const lane2 = makeLane('s2:lane:0', 's2')

    const ctx = makeContext({
      segments: new Map([[seg1.id, seg1], [seg2.id, seg2]]),
      lanes: new Map([[lane1.id, lane1], [lane2.id, lane2]]),
      laneConnectors: new Map([['c1', makeLaneConnector('c1', 's1:lane:0', 's2:lane:0')]]),
    })
    const result = validateRules(ctx)
    expect(result.issues.some(i => i.checkId === 'CROSS_NODE_CONNECTOR')).toBe(false)
  })

  it('allows connector within same segment', () => {
    const seg = makeSegment('s1', 'n1', 'n2')
    const lane1 = makeLane('s1:lane:0', 's1')
    const lane2 = makeLane('s1:lane:1', 's1')

    const ctx = makeContext({
      segments: new Map([[seg.id, seg]]),
      lanes: new Map([[lane1.id, lane1], [lane2.id, lane2]]),
      laneConnectors: new Map([['c1', makeLaneConnector('c1', 's1:lane:0', 's1:lane:1')]]),
    })
    const result = validateRules(ctx)
    expect(result.issues.some(i => i.checkId === 'CROSS_NODE_CONNECTOR')).toBe(false)
  })
})

// ============================================================
// Dead-End Lanes
// ============================================================

describe('checkDeadEndLanes', () => {
  it('T01 locates a dead end at an uncontrolled junction', () => {
    const hub = makeNode('hub', 'NONE', ['in', 'out'])
    const lane = makeLane('custom', 'in')
    const result = validateRules(makeContext({
      nodes: new Map([[hub.id, hub]]),
      segments: new Map([['in', makeSegment('in', 'a', 'hub')], ['out', makeSegment('out', 'hub', 'b')]]),
      lanes: new Map([[lane.id, lane]]),
    }))
    expect(result.issues).toContainEqual(expect.objectContaining({
      checkId: 'DEAD_END_INCOMING', entityId: 'custom', nodeId: 'hub',
    }))
  })

  it('detects incoming lane with no outgoing connector', () => {
    const node = makeNode('n1', 'TRAFFIC_LIGHT', ['s1', 's2'])
    const seg1 = makeSegment('s1', 'n1', 'n2') // lane0 is outgoing from n1
    const seg2 = makeSegment('s2', 'n3', 'n1') // lane1 is incoming to n1 (FORWARD from n3→n1)
    // Actually: FORWARD lane on s2 goes n3→n1, so at n1 it's incoming
    const lane1 = makeLane('s2:lane:0', 's2', 'FORWARD') // incoming at n1
    const lane2 = makeLane('s1:lane:0', 's1', 'FORWARD') // outgoing at n1

    // No connectors from lane1 to lane2 → lane1 is dead-end incoming
    const ctx = makeContext({
      nodes: new Map([[node.id, node]]),
      segments: new Map([[seg1.id, seg1], [seg2.id, seg2]]),
      lanes: new Map([[lane1.id, lane1], [lane2.id, lane2]]),
      laneConnectors: new Map(),
    })
    const result = validateRules(ctx)
    expect(result.issues.some(i => i.checkId === 'DEAD_END_INCOMING')).toBe(true)
  })

  it('no warning when all incoming lanes have outgoing connectors', () => {
    const node = makeNode('n1', 'TRAFFIC_LIGHT', ['s1', 's2'])
    const seg1 = makeSegment('s1', 'n1', 'n2')
    const seg2 = makeSegment('s2', 'n3', 'n1')
    const lane1 = makeLane('s2:lane:0', 's2', 'FORWARD') // incoming at n1
    const lane2 = makeLane('s1:lane:0', 's1', 'FORWARD') // outgoing at n1

    const ctx = makeContext({
      nodes: new Map([[node.id, node]]),
      segments: new Map([[seg1.id, seg1], [seg2.id, seg2]]),
      lanes: new Map([[lane1.id, lane1], [lane2.id, lane2]]),
      laneConnectors: new Map([['c1', makeLaneConnector('c1', 's2:lane:0', 's1:lane:0')]]),
    })
    const result = validateRules(ctx)
    expect(result.issues.some(i => i.checkId === 'DEAD_END_INCOMING')).toBe(false)
  })
})

// ============================================================
// Signal Phase Conflicts
// ============================================================

describe('checkSignalPhaseConflicts', () => {
  function cross() {
    const arms = ['w','e','n','s']
    const node = makeNode('hub', 'TRAFFIC_LIGHT', arms)
    const step = { id:'phase', greenLanes:['w-in','n-in'], minGreenTime:5, maxGreenTime:180,
      yellowTime:2.5, allRedTime:0, sensorBindings:[] }
    const light = makeTrafficLight('signal',node.id,[step])
    const ctx = makeContext({ nodes:new Map([[node.id,node]]), trafficLights:new Map([[light.id,light]]) })
    for (const [i,arm] of arms.entries()) {
      const segment = makeSegment(arm, node.id, arm)
      const [x,y] = [[-50,0],[50,0],[0,-50],[0,50]][i]
      segment.centerLine[1] = {x,y}
      ctx.segments.set(arm,segment)
      ctx.lanes.set(arm+'-out', makeLane(arm+'-out',arm))
      ctx.lanes.set(arm+'-in', {...makeLane(arm+'-in',arm,'BACKWARD'), index:1})
    }
    ctx.laneConnectors.set('we',makeLaneConnector('we','w-in','e-out'))
    ctx.laneConnectors.set('ns',makeLaneConnector('ns','n-in','s-out'))
    const conflicts = () => validateRules(ctx).issues.filter(i => i.checkId === 'SIGNAL_MOVEMENT_CONFLICT')
    return { ctx, light, conflicts }
  }

  it('U75 maps the actual exits, turn bans and steps of a shared approach',()=>{
    const {ctx,light} = cross()
    const step = light.steps[0]
    ctx.laneConnectors.set('wn',makeLaneConnector('wn','w-in','n-out'))
    const map = ()=>signalApproaches(ctx.nodes.get('hub')!,ctx.segments,
      id=>[...ctx.lanes.values()].filter(l=>l.segmentId===id),
      buildLaneMovements(ctx,ctx.laneConnectors,ctx.turnRestrictions).junctions.get('hub'),step)
    expect(map().warning).toContain('冲突')
    const west = ()=>map().arms.find(a=>a.side==='西侧')!.lanes[0]
    expect(west().exits.map(e=>e.label)).toEqual(['直行至东侧 1 道','左转至北侧 1 道'])
    step.movement='LEFT'
    expect(west().exits.map(e=>e.matches)).toEqual([false,true])
    expect(map().warning).toBe('')
    ctx.turnRestrictions.set('ban',makeTurnRestriction('hub','w','n'))
    expect(west().enabled).toBe(false)
    expect(west().exits).toHaveLength(1)
    ctx.laneArrows.set('hub:w-in',{laneId:'w-in',nodeId:'hub',allowedDirections:['RIGHT'],isManualOverride:true})
    expect(west().exits).toHaveLength(0)
  })

  it('U75 uses curved approach tangents and omits exit-only arms from the controls',()=>{
    const {ctx,light} = cross()
    ctx.segments.get('n')!.centerLine.splice(1,0,{x:20,y:-2})
    ctx.lanes.delete('s-in')
    const plan = signalApproaches(ctx.nodes.get('hub')!,ctx.segments,
      id=>[...ctx.lanes.values()].filter(l=>l.segmentId===id),
      buildLaneMovements(ctx,ctx.laneConnectors,ctx.turnRestrictions).junctions.get('hub'),light.steps[0])
    expect(plan.arms.map(a=>a.side)).toEqual(['西侧','东侧1','东侧2'])
    expect(plan.arms[2].lanes[0].exits[0].label).toContain('南侧')
  })

  it('T03 locates crossing greens and excludes banned or manually disabled exits', () => {
    const { ctx, conflicts } = cross()
    expect(conflicts()).toMatchObject([{ nodeId:'hub', entityId:'phase', message:expect.stringContaining('交叉放行') }])
    ctx.turnRestrictions.set('ban',makeTurnRestriction('hub','n','s','NO_STRAIGHT'))
    expect(conflicts()).toEqual([])
    ctx.turnRestrictions.clear()
    ctx.laneArrows.set('hub:w-in',{nodeId:'hub',laneId:'w-in',allowedDirections:['RIGHT'],isManualOverride:true})
    expect(conflicts()).toEqual([])
  })

  it('T03 distinguishes opposing straight movements, separate phases and a shared exit', () => {
    const { ctx, light, conflicts } = cross()
    light.steps[0].greenLanes = ['w-in','e-in']
    ctx.laneConnectors.set('ew',makeLaneConnector('ew','e-in','w-out'))
    expect(conflicts()).toEqual([])
    light.steps.push({...light.steps[0],id:'other',greenLanes:['n-in']})
    expect(conflicts()).toEqual([])
    ctx.laneConnectors.set('ee',makeLaneConnector('ee','e-in','e-out'))
    expect(conflicts()[0].message).toContain('汇入同一出口')
  })

  it('U06 filters crossing movements and permits disjoint steps on one lane', () => {
    const {ctx,light,conflicts} = cross()
    const through = light.steps[0]
    through.movement = 'THROUGH'
    expect(conflicts()).toHaveLength(1)
    through.greenLanes = ['w-in']
    ctx.laneConnectors.set('wn',makeLaneConnector('wn','w-in','n-out'))
    light.steps.push({...through,id:'left',movement:'LEFT',greenLanes:['w-in','n-in']})
    const duplicates = () => validateRules(ctx).issues.filter(i=>i.checkId==='SIGNAL_DUPLICATE_GREEN_LANE')
    expect(conflicts()).toEqual([])
    expect(duplicates()).toEqual([])
    through.movement = 'ALL'
    expect(duplicates()).toHaveLength(1)
  })

  it('T03 checks inbound sensors, timing, missing or duplicate bindings and empty steps', () => {
    const { ctx, light } = cross()
    light.strategy = 'ACTUATED'
    light.sensors = [{id:'det',laneId:'e-out',detectionZoneLength:10}]
    light.steps[0].maxGreenTime = 4
    light.steps[0].greenLanes = []
    light.steps[0].sensorBindings = ['det','det','lost'].map(sensorId=>({sensorId,extensionSeconds:5}))
    const issues = validateRules(ctx).issues.filter(i=>i.checkId.startsWith('SIGNAL_'))
    expect(issues.map(i=>i.checkId)).toEqual(['SIGNAL_SENSOR','SIGNAL_TIMING','SIGNAL_EMPTY_GREEN',
      'SIGNAL_BINDING','SIGNAL_BINDING'])
    expect(issues[0].entityId).toBe('det')
    expect(issues.slice(1).every(i=>i.entityId==='phase' && i.nodeId==='hub')).toBe(true)
  })

  it('detects duplicate green lane in different steps', () => {
    const node = makeNode('n1', 'TRAFFIC_LIGHT', ['s1'])
    const seg = makeSegment('s1', 'n1', 'n2')
    const lane = makeLane('s1:lane:0', 's1')

    const light = makeTrafficLight('tl1', 'n1', [
      { id: 'step1', greenLanes: ['s1:lane:0'], minGreenTime: 30, maxGreenTime: 60, yellowTime: 3, allRedTime: 1, sensorBindings: [] },
      { id: 'step2', greenLanes: ['s1:lane:0'], minGreenTime: 30, maxGreenTime: 60, yellowTime: 3, allRedTime: 1, sensorBindings: [] },
    ])

    const ctx = makeContext({
      nodes: new Map([[node.id, node]]),
      segments: new Map([[seg.id, seg]]),
      lanes: new Map([[lane.id, lane]]),
      trafficLights: new Map([[light.id, light]]),
    })
    const result = validateRules(ctx)
    expect(result.issues.some(i => i.checkId === 'SIGNAL_DUPLICATE_GREEN_LANE')).toBe(true)
  })

  it('warns when traffic light has no steps', () => {
    const node = makeNode('n1', 'TRAFFIC_LIGHT', ['s1'])
    const light = makeTrafficLight('tl1', 'n1', [])

    const ctx = makeContext({
      nodes: new Map([[node.id, node]]),
      trafficLights: new Map([[light.id, light]]),
    })
    const result = validateRules(ctx)
    expect(result.issues.some(i => i.checkId === 'SIGNAL_NO_STEPS')).toBe(true)
  })

  it('detects green lane not at the node', () => {
    const node = makeNode('n1', 'TRAFFIC_LIGHT', ['s1'])
    const seg = makeSegment('s1', 'n1', 'n2')
    const lane = makeLane('s1:lane:0', 's1')

    // Reference a lane from a different segment not connected to n1
    const light = makeTrafficLight('tl1', 'n1', [
      { id: 'step1', greenLanes: ['s2:lane:0'], minGreenTime: 30, maxGreenTime: 60, yellowTime: 3, allRedTime: 1, sensorBindings: [] },
    ])

    const ctx = makeContext({
      nodes: new Map([[node.id, node]]),
      segments: new Map([[seg.id, seg]]),
      lanes: new Map([[lane.id, lane]]),
      trafficLights: new Map([[light.id, light]]),
    })
    const result = validateRules(ctx)
    expect(result.issues.some(i => i.checkId === 'SIGNAL_GREEN_LANE_NOT_AT_NODE')).toBe(true)
  })
})

// ============================================================
// Turn Restriction vs Connector Conflicts
// ============================================================

describe('checkTurnVsConnectorConflicts', () => {
  it('detects conflict between turn restriction and connector', () => {
    const node = makeNode('n1', 'TRAFFIC_LIGHT', ['s1', 's2'])
    const seg1b = makeSegment('s1', 'n1', 'n2')
    const seg2b = makeSegment('s2', 'n1', 'n3')
    seg2b.centerLine = [{ x: 0, y: 0 }, { x: 0, y: 100 }]
    const lane1 = makeLane('s1:lane:0', 's1', 'BACKWARD')
    const lane2 = makeLane('s2:lane:0', 's2')

    const tr = makeTurnRestriction('n1', 's1', 's2', 'NO_LEFT')
    const conn = makeLaneConnector('c1', 's1:lane:0', 's2:lane:0')

    const ctx = makeContext({
      nodes: new Map([[node.id, node]]),
      segments: new Map([[seg1b.id, seg1b], [seg2b.id, seg2b]]),
      lanes: new Map([[lane1.id, lane1], [lane2.id, lane2]]),
      laneConnectors: new Map([[conn.id, conn]]),
      turnRestrictions: new Map([['tr1', tr]]),
    })
    const result = validateRules(ctx)
    expect(result.issues.some(i => i.checkId === 'TURN_VS_CONNECTOR_CONFLICT')).toBe(true)
  })

  it('ignores NONE restriction type', () => {
    const node = makeNode('n1', 'TRAFFIC_LIGHT', ['s1', 's2'])
    const seg1 = makeSegment('s1', 'n1', 'n2')
    const seg2 = makeSegment('s2', 'n1', 'n3')
    const lane1 = makeLane('s1:lane:0', 's1')
    const lane2 = makeLane('s2:lane:0', 's2')

    const tr = makeTurnRestriction('n1', 's1', 's2', 'NONE')
    const conn = makeLaneConnector('c1', 's1:lane:0', 's2:lane:0')

    const ctx = makeContext({
      nodes: new Map([[node.id, node]]),
      segments: new Map([[seg1.id, seg1], [seg2.id, seg2]]),
      lanes: new Map([[lane1.id, lane1], [lane2.id, lane2]]),
      laneConnectors: new Map([[conn.id, conn]]),
      turnRestrictions: new Map([['tr1', tr]]),
    })
    const result = validateRules(ctx)
    expect(result.issues.some(i => i.checkId === 'TURN_VS_CONNECTOR_CONFLICT')).toBe(false)
  })
})

// ============================================================
// Empty context
// ============================================================

describe('validateRules with empty context', () => {
  it('returns no issues for empty validation context', () => {
    const ctx = makeContext()
    const result = validateRules(ctx)
    expect(result.issues).toEqual([])
    expect(result.timestamp).toBeGreaterThan(0)
  })
})
