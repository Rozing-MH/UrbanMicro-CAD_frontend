import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import { HistoryStack } from '@/commands/HistoryStack'
import { installRoadEditing, readRoadEditing, roadEditing } from '@/services/roadEditing'
import { straightJunctionPreview } from '@/services/topologyHealingService'
import { planInsertNode } from '@/commands/roadDrawTopology'
import { DeleteSegmentCommand, DrawRoadCommand, SetLaneRestrictionCommand, UpdateSegmentCommand } from '@/commands/roadCommands'
import { buildQuadraticCenterLine, approximateCurveLength } from '@/adapters/BezierJsAdapter'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import type { LaneRestriction } from '@/types/traffic-rule'
import type { SegmentSplitPlacement } from '@/commands/roadCommands'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import type {
  CrossSectionProfile,
  LaneConfig,
  Point2D,
  RoadNode,
  RoadSegment,
} from '@/types/road-network'

// 画路拓扑集成测试：交点愈合、T 型连接、中途节点打断、撤销/重做回滚

function makeProfile(laneCount: number): CrossSectionProfile {
  const lanes: LaneConfig[] = Array.from({ length: laneCount }, (_, index): LaneConfig => ({
    id: `l${index}`,
    width: 3.5,
    type: 'CAR',
    direction: index === 0 ? 'FORWARD' : 'BACKWARD',
  }))
  return {
    id: `test-${laneCount}lane`,
    name: `Test ${laneCount}-lane road`,
    lanes,
    median: { width: 0, type: 'NONE' },
    sidewalk: { leftWidth: 1.5, rightWidth: 1.5, hasCurb: true },
    totalWidth: laneCount * 3.5 + 3,
  }
}

function makeNode(id: string, x: number, y = 0): RoadNode {
  return {
    id,
    position: { x, y },
    elevation: 0,
    controlMode: 'NONE',
    connectedSegmentIds: [],
    polygonVertices: [],
  }
}

function makeSegment(
  id: string,
  startNodeId: string,
  endNodeId: string,
  centerLine: Point2D[],
  profile: CrossSectionProfile = makeProfile(2),
): RoadSegment {
  return {
    id,
    startNodeId,
    endNodeId,
    centerLine,
    profile,
    elevation: { startZ: 0, endZ: 0, mode: 'GROUND' },
    isCurved: centerLine.length > 2,
    length: 0,
  }
}

/** 既有东西向路段：n1(0,0) → n2(100,0)，两车道 */
function seedHostRoad() {
  const road = useRoadNetworkStore()
  road.addNode(makeNode('n1', 0, 0))
  road.addNode(makeNode('n2', 100, 0))
  road.addSegment(makeSegment('s1', 'n1', 'n2', [{ x: 0, y: 0 }, { x: 100, y: 0 }]))
  return road
}

function connectedCount(nodeId: string): number {
  const node = useRoadNetworkStore().getNode(nodeId)
  return node?.connectedSegmentIds.length ?? 0
}

beforeEach(() => {
  setActivePinia(createPinia())
})

function limit(laneId: string, speedLimit = 30): LaneRestriction {
  return { laneId, speedLimit, allowedVehicleTypes: ['CAR'], allowLeftChange: false,
    allowRightChange: true, markingType: 'SOLID_WHITE', isBusOnly: false }
}

function crossCommand(height = 0) {
  const a = { ...makeNode('ds', 50, -50), elevation: height }
  const b = { ...makeNode('de', 50, 50), elevation: height }
  const segment = makeSegment('d1', a.id, b.id, [a.position, b.position])
  if (height) segment.elevation = { startZ: height, endZ: height, mode: 'BRIDGE' }
  return new DrawRoadCommand(segment, a, b, true, true)
}

describe('split road regressions', () => {
  it('D114 自定义打断间距、坡度和路臂上限在预览及命令生效，旧路口换段不增加路臂', () => {
    const original = roadEditing
    const road = seedHostRoad()
    const a = makeNode('a',50,-50), b = makeNode('b',50,50)
    const path = makeSegment('p',a.id,b.id,[a.position,b.position])
    try {
      installRoadEditing(readRoadEditing({...original,minSegmentLength:12,maxJunctionArms:3}))
      expect(straightJunctionPreview(path,road).warning).toMatch(/3 条/)
      expect(()=>crossCommand().execute()).toThrow(/3 条/)
      expect(()=>planInsertNode(road,'s1',{x:11,y:0},'x',()=> 'unused')).toThrow(/12m/)
      expect(road.segments.size).toBe(1)
      installRoadEditing(original)
      crossCommand().execute()
      const host = [...road.segments.values()].find(s=>s.startNodeId==='n1')!
      let id=0
      installRoadEditing(readRoadEditing({...original,maxJunctionArms:3,slopeLimits:{...original.slopeLimits,GROUND:2}}))
      expect(planInsertNode(road,host.id,{x:20,y:0},'x',()=> 'child'+id++).network.segments.size).toBe(5)
      const start = makeNode('s',200), end = {...makeNode('e',300),elevation:3}
      const steep = makeSegment('steep',start.id,end.id,[start.position,end.position])
      steep.elevation.endZ=3
      expect(()=>new DrawRoadCommand(steep,start,end,true,true).execute()).toThrow(/坡度超限/)
      expect(road.segments.size).toBe(4)
    } finally {
      installRoadEditing(original)
    }
  })
  it('U29 clips a stroke to each child road and replays the original range', () => {
    const road = useRoadNetworkStore()
    const rules = useTrafficRuleStore()
    const a = makeNode('n1',0), b = makeNode('n2',100)
    road.addNode(a)
    road.addNode(b)
    road.addSegment(makeSegment('s1',a.id,b.id,[a.position,b.position],makeProfile(3)))
    rules.setLaneRestriction({...limit('s1:lane:1'),markingType:'DASHED_WHITE',
      markingRanges:[{start:.25,end:.625,type:'SOLID_WHITE'},{start:.75,end:1,type:'NONE'}]})
    const before = rules.serialize()
    const cmd = crossCommand()
    cmd.execute()
    const ranges = (id:string) => {
      const s = [...road.segments.values()].find(s=>s.startNodeId===id || s.endNodeId===id)!
      return rules.laneRestrictions.get(s.id+':lane:1')!.markingRanges
    }
    expect(ranges('n1')).toEqual([{start:.5,end:1,type:'SOLID_WHITE'}])
    expect(ranges('n2')).toEqual([{start:0,end:.25,type:'SOLID_WHITE'},{start:.5,end:1,type:'NONE'}])
    const after = rules.serialize()
    cmd.undo()
    expect(rules.serialize()).toEqual(before)
    cmd.execute()
    expect(rules.serialize()).toEqual(after)
  })
  it.each([
    [makeNode('a', 4, -40), makeNode('b', 4, 40), /5m/],
    [makeNode('a', 50, -4), makeNode('b', 50, 40), /5m/],
    [makeNode('a', 10, 20), makeNode('b', 14, 20), /5m/],
    [makeNode('a', 30), makeNode('b', 110), /重叠/],
  ] as const)('R01/R02 rejects short or overlapping pieces atomically #%#', async (a, b, reason) => {
    const road = seedHostRoad()
    const before = road.serialize()
    const stack = new HistoryStack()
    const seg = makeSegment('draw', a.id, b.id, [a.position, b.position])
    const cmd = new DrawRoadCommand(seg, a, b, true, true)
    await expect(stack.execute(cmd, stack.startSession())).rejects.toThrow(reason)
    expect(road.serialize()).toEqual(before)
    expect(stack.canUndo()).toBe(false)
  })

  it('R02 allows an exact 5m extension and preserves a free endpoint near the host', () => {
    const road = seedHostRoad()
    const a = road.getNode('n2')!
    const b = makeNode('b', 105)
    new DrawRoadCommand(makeSegment('ext', a.id, b.id, [a.position, b.position]), a, b, false, true).execute()
    const c = makeNode('c', 50, 50)
    const d = makeNode('d', 50, 1)
    new DrawRoadCommand(makeSegment('near', c.id, d.id, [c.position, d.position]), c, d, true, true).execute()
    expect(road.getSegment('near')?.centerLine.at(-1)).toEqual({ x: 50, y: 1 })
    expect(road.getSegment('s1')?.endNodeId).toBe('n2')
    expect(road.segments.size).toBe(3)
    expect(road.nodes.size).toBe(5)
  })

  it('F02 carries longitudinal and junction rules to the correct children and back', () => {
    const road = seedHostRoad()
    const rules = useTrafficRuleStore()
    road.addNode(makeNode('n3', 160))
    road.addSegment(makeSegment('s2', 'n2', 'n3', [{ x: 100, y: 0 }, { x: 160, y: 0 }]))
    const laneId = 's1:lane:0'
    rules.setLaneRestriction(limit(laneId))
    road.setLaneArrow({ laneId, nodeId: 'n2', allowedDirections: ['STRAIGHT'], isManualOverride: true })
    rules.addLaneConnector({ id: 'lc', fromLaneId: laneId, toLaneId: 's2:lane:0',
      fromAnchor: { x: 99, y: 0 }, toAnchor: { x: 101, y: 0 } })
    rules.addTurnRestriction({ nodeId: 'n2', fromSegmentId: 's1', toSegmentId: 's2', restriction: 'NO_LEFT' })
    rules.addTrafficLight({ id: 'tl', nodeId: 'n2', strategy: 'FIXED', currentStepIndex: 0, timeInCurrentStep: 0,
      sensors: [{ id: 'det', laneId, detectionZoneLength: 5 }],
      steps: [{ id: 'phase', greenLanes: [laneId], minGreenTime: 10, maxGreenTime: 20,
        yellowTime: 2, allRedTime: 1, sensorBindings: [] }] })
    const before = rules.serialize()
    const command = crossCommand()
    command.execute()
    const children = [...road.segments.values()].filter(s => s.startNodeId === 'n1' || s.endNodeId === 'n2')
    const ids = children.map(s => s.id + ':lane:0')
    const incoming = children.find(s => s.endNodeId === 'n2')!
    const last = incoming.id + ':lane:0'
    expect([...rules.laneRestrictions.values()]).toEqual(ids.map(id => limit(id)))
    expect(rules.serialize().ruleSets.flatMap(x => x.laneRestrictions)).toHaveLength(2)
    expect([...road.laneArrows.values()].map(a => a.laneId)).toEqual([last])
    expect(rules.laneConnectors.get('lc')?.fromLaneId).toBe(last)
    expect(rules.serialize().ruleSets.find(s => s.nodeId === 'n2')?.laneConnectors[0]?.id).toBe('lc')
    expect([...rules.turnRestrictions.values()][0].fromSegmentId).toBe(incoming.id)
    expect(rules.trafficLights.get('tl')?.steps[0].greenLanes).toEqual([last])
    expect(rules.trafficLights.get('tl')?.sensors[0].laneId).toBe(last)
    const after = rules.serialize()
    command.undo()
    expect(rules.serialize()).toEqual(before)
    command.execute()
    expect(rules.serialize()).toEqual(after)
    const restored = JSON.parse(JSON.stringify(after))
    rules.clear()
    rules.restoreRules(restored.ruleSets)
    expect(rules.serialize()).toEqual(after)
  })

  it('rejects a connector with no common endpoint before writing any changes', async () => {
    const road = seedHostRoad()
    const rules = useTrafficRuleStore()
    rules.addLaneConnector({ id: 'bad', fromLaneId: 's1:lane:0', toLaneId: 'missing',
      fromAnchor: { x: 0, y: 0 }, toAnchor: { x: 5, y: 5 } })
    const stack = new HistoryStack()
    const before = road.serialize()
    await expect(stack.execute(crossCommand(), stack.startSession())).rejects.toThrow(/连接器/)
    expect(stack.canUndo()).toBe(false)
    expect(road.serialize()).toEqual(before)
    expect(rules.laneConnectors.get('bad')?.fromLaneId).toBe('s1:lane:0')
  })

  it('F03 replays 50 operations including a targeted deletion and rules by original ID', async () => {
    const road = seedHostRoad()
    const rules = useTrafficRuleStore()
    const stack = new HistoryStack()
    const session = stack.startSession()
    const sorted = <T extends { id: string }>(items: T[]) =>
      items.sort((a, b) => a.id.localeCompare(b.id))
    const state = () => {
      const { nodes, segments, lanes, halfEdges, laneArrows } = road.serialize()
      return JSON.parse(JSON.stringify({
        nodes: sorted(nodes), segments: sorted(segments), lanes: sorted(lanes),
        edges: sorted(halfEdges), laneArrows, rules: rules.serialize(),
      }))
    }
    const history = [state()]
    await stack.execute(crossCommand(), session)
    history.push(state())
    const target = [...road.segments.values()].find(s => s.endNodeId === 'de')!
    await stack.execute(new DeleteSegmentCommand(target.id), session)
    expect(road.segments.size).toBe(3)
    history.push(state())
    const lane = [...road.lanes.keys()][0]
    for (let i = 0; i < 48; i++) {
      await stack.execute(new SetLaneRestrictionCommand(limit(lane, 30 + i)), session)
      history.push(state())
    }
    for (let i = 49; i >= 0; i--) {
      await stack.undo(session)
      expect(state()).toEqual(history[i])
    }
    for (const expected of history.slice(1)) {
      await stack.redo(session)
      expect(state()).toEqual(expected)
    }
  })

  it('F04 / D03 bridge crossing should stay disconnected (G01)', () => {
    const road = seedHostRoad()
    const ground = road.getSegment('s1')
    const rules = useTrafficRuleStore()
    rules.setLaneRestriction(limit('s1:lane:0'))
    crossCommand(10).execute()
    expect(road.segments.size).toBe(2)
    expect(road.nodes.size).toBe(4)
    expect(road.getSegment('s1')).toEqual(ground)
    expect(road.getSegment('d1')?.elevation).toEqual({ startZ: 10, endZ: 10, mode: 'BRIDGE' })
    expect([...road.nodes.values()].map(n => n.elevation)).toEqual([0, 0, 10, 10])
    expect([...road.nodes.values()].every(n => n.connectedSegmentIds.length === 1)).toBe(true)
    expect([...rules.laneRestrictions.values()]).toEqual([limit('s1:lane:0')])
  })

  it.each([0, 50])('G01 keeps coincident endpoints and mid-road contacts separate at x=%i', x => {
    const road = seedHostRoad()
    const a = { ...makeNode('a', x), elevation: -5 }
    const b = { ...makeNode('b', x, 40), elevation: -5 }
    const tunnel = makeSegment('t', 'a', 'b', [a.position, b.position])
    tunnel.elevation = { startZ: -5, endZ: -5, mode: 'TUNNEL' }
    new DrawRoadCommand(tunnel, a, b, true, true).execute()
    expect(road.nodes.size).toBe(4)
    expect(road.segments.size).toBe(2)
    expect(road.getNode('a')?.connectedSegmentIds).toEqual(['t'])
  })

  it('G01 rejects stale cross-level placements and node references atomically', () => {
    const road = seedHostRoad()
    const before = road.serialize()
    const a = { ...makeNode('a', 50), elevation: 10 }
    const b = { ...makeNode('b', 50, 40), elevation: 10 }
    const seg = makeSegment('b1', 'a', 'b', [a.position, b.position])
    seg.elevation = { startZ: 10, endZ: 10, mode: 'BRIDGE' }
    const placement = { hostSegmentId: 's1', point: a.position, nodeId: a.id, elevation: 10 }
    expect(() => new DrawRoadCommand(seg, a, b, true, true, placement).execute()).toThrow(/高程/)
    const node = road.getNode('n1')!
    const bad = { ...seg, startNodeId: node.id, centerLine: [node.position, b.position] }
    expect(() => new DrawRoadCommand(bad, node, b, false, true).execute()).toThrow(/高程/)
    expect(road.serialize()).toEqual(before)
  })

  it('G01 refuses to extend a stale node whose existing arm lies on another level', () => {
    const road = seedHostRoad()
    road.updateNode('n1', { elevation: 10 })
    const before = road.serialize()
    const a = road.getNode('n1')!
    const b = { ...makeNode('b', -50), elevation: 10 }
    const seg = makeSegment('extension', a.id, b.id, [a.position, b.position])
    seg.elevation = { startZ: 10, endZ: 10, mode: 'BRIDGE' }
    expect(() => new DrawRoadCommand(seg, a, b, false, true).execute()).toThrow(/高程/)
    expect(road.serialize()).toEqual(before)
  })
})

describe('R03 planar junctions', () => {
  function draw(a: RoadNode, b: RoadNode, via: Point2D[] = []) {
    const road = useRoadNetworkStore()
    const seg = makeSegment('draw-' + a.id + '-' + b.id, a.id, b.id, [a.position, ...via, b.position])
    return new DrawRoadCommand(seg, a, b, !road.nodes.has(a.id), !road.nodes.has(b.id))
  }

  function checkGraph(nodeCount: number, segmentCount: number) {
    const road = useRoadNetworkStore()
    expect(road.nodes.size).toBe(nodeCount)
    expect(road.segments.size).toBe(segmentCount)
    expect(road.lanes.size).toBe(segmentCount * 2)
    expect(road.halfEdges.size).toBe(segmentCount * 2)
    for (const seg of road.segments.values()) {
      expect(seg.centerLine[0]).toEqual(road.getNode(seg.startNodeId)?.position)
      expect(seg.centerLine.at(-1)).toEqual(road.getNode(seg.endNodeId)?.position)
    }
    for (const node of road.nodes.values()) {
      const ids = [...road.segments.values()].filter(s => s.startNodeId === node.id || s.endNodeId === node.id)
        .map(s => s.id)
      expect(ids.length).toBeGreaterThan(0)
      expect([...node.connectedSegmentIds].sort()).toEqual(ids.sort())
      if (ids.length >= 3) expect(node.polygonVertices.length).toBeGreaterThanOrEqual(3)
    }
    for (const edge of road.halfEdges.values()) {
      expect(road.halfEdges.get(edge.twinId)?.twinId).toBe(edge.id)
      expect(road.getNode(edge.originNodeId)?.connectedSegmentIds).toContain(edge.segmentId)
    }
    for (const lane of road.lanes.values()) expect(road.segments.has(lane.segmentId)).toBe(true)
  }

  it.each([5, 12, 995])('keeps a valid intersection at %sm along a 1000m road', x => {
    draw(makeNode('a', 0), makeNode('b', 1000)).execute()
    draw(makeNode('c', x, -50), makeNode('d', x, 50)).execute()
    checkGraph(5, 4)
  })

  it.each([0.2, 0.5, 1.9, 4.9])('rejects a crossing %sm from the end without leaving a detached arm', async x => {
    const road = seedHostRoad()
    const stack = new HistoryStack()
    const before = road.serialize()
    await expect(stack.execute(draw(makeNode('c', x, -50), makeNode('d', x, 50)), stack.startSession()))
      .rejects.toThrow(/5m/)
    expect(road.serialize()).toEqual(before)
    expect(stack.canUndo()).toBe(false)
  })

  it('reuses the dead end for a reverse T, including a sampled vertex on the new road', () => {
    seedHostRoad()
    draw(makeNode('c', 100, -50), makeNode('d', 100, 50), [{ x: 100, y: 0 }]).execute()
    expect(connectedCount('n2')).toBe(3)
    checkGraph(4, 3)
  })

  it('uses a single shared node at an oblique crossing on a sampled host vertex', () => {
    draw(makeNode('a', 0), makeNode('b', 100), [{ x: 50, y: 0 }]).execute()
    draw(makeNode('c', 20, -50), makeNode('d', 80, 50)).execute()
    checkGraph(5, 4)
  })

  it('joins three concurrent centerlines even when two hosts are not yet split', () => {
    const road = seedHostRoad()
    const a = makeNode('a', 50, -50), b = makeNode('b', 50, 50)
    road.addNode(a)
    road.addNode(b)
    road.addSegment(makeSegment('ns', a.id, b.id, [a.position, b.position]))
    draw(makeNode('c', 0, -50), makeNode('d', 100, 50)).execute()
    checkGraph(7, 6)
    expect([...road.nodes.values()].filter(n => n.connectedSegmentIds.length === 6)).toHaveLength(1)
  })

  it('rejects two distinct crossings only 5cm apart without dropping one split', () => {
    const road = seedHostRoad()
    draw(makeNode('a', 0, 0.05), makeNode('b', 100, 0.05)).execute()
    const before = road.serialize()
    expect(() => crossCommand().execute()).toThrow(/5m/)
    expect(road.serialize()).toEqual(before)
  })

  it('splits three hosts in path order, migrates limits and replays the entire gesture', async () => {
    const road = useRoadNetworkStore()
    const rules = useTrafficRuleStore()
    for (const x of [75, 25, 50]) {
      draw(makeNode('a'+x, x, -30), makeNode('b'+x, x, 30)).execute()
      rules.setLaneRestriction(limit('draw-a'+x+'-b'+x+':lane:0', x))
    }
    const stack = new HistoryStack()
    const session = stack.startSession()
    const before = road.serialize()
    await stack.execute(draw(makeNode('w', 0), makeNode('e', 100)), session)
    checkGraph(11, 10)
    const horizontal = [...road.segments.values()].filter(s => s.centerLine[0].y === 0 && s.centerLine.at(-1)?.y === 0)
    expect(horizontal.map(s => s.centerLine[0].x)).toEqual([0, 25, 50, 75])
    const after = road.serialize()
    const afterRules = rules.serialize()
    expect(rules.laneRestrictions.size).toBe(6)
    for (const rule of rules.laneRestrictions.values()) {
      const seg = road.getSegment(road.lanes.get(rule.laneId)!.segmentId)!
      expect(seg.centerLine[0].x).toBe(rule.speedLimit)
    }
    await stack.undo(session)
    // restoreNetwork 在每次恢复时递增拓扑版本，路网本身必须完全一致。
    expect(road.serialize()).toEqual({ ...before, version: before.version + 2 })
    expect(rules.laneRestrictions.size).toBe(3)
    await stack.redo(session)
    expect(road.serialize()).toEqual({ ...after, version: after.version + 2 })
    expect(rules.serialize()).toEqual(afterRules)
    road.deserialize(JSON.parse(JSON.stringify(after)))
    checkGraph(11, 10)
  })

  it('rolls back a seventh arm even when the endpoint is merged after another crossing', async () => {
    const road = seedHostRoad()
    const rules = useTrafficRuleStore()
    crossCommand().execute()
    draw(makeNode('a', 0, -50), makeNode('b', 100, 50)).execute()
    draw(makeNode('l', 10, 60), makeNode('r', 90, 60)).execute()
    rules.setLaneRestriction(limit('draw-l-r:lane:0'))
    const before = road.serialize()
    const beforeRules = rules.serialize()
    const stack = new HistoryStack()
    const command = draw(makeNode('outside', 20, 90), makeNode('same-point', 50, 0))
    await expect(stack.execute(command, stack.startSession())).rejects.toThrow(/路口过于复杂/)
    expect(road.serialize()).toEqual(before)
    expect(rules.serialize()).toEqual(beforeRules)
    expect(stack.canUndo()).toBe(false)
  })

  it('counts both arms of a through road and rejects the seventh arm without losing redo', async () => {
    const road = seedHostRoad()
    crossCommand().execute()
    const hub = [...road.nodes.values()].find(n => n.connectedSegmentIds.length === 4)!
    const stack = new HistoryStack()
    const session = stack.startSession()
    const diagonal = draw(makeNode('a', 0, -50), makeNode('b', 100, 50))
    await stack.execute(diagonal, session)
    expect(connectedCount(hub.id)).toBe(6)
    checkGraph(7, 6)
    const six = road.serialize()
    await expect(stack.execute(draw(hub, makeNode('c', 80, 60)), session)).rejects.toThrow(/路口过于复杂/)
    expect(road.serialize()).toEqual(six)
    await stack.undo(session)
    checkGraph(5, 4)
    await stack.execute(draw(hub, makeNode('c', 80, 60)), session)
    await stack.execute(draw(hub, makeNode('d', 90, -10)), session)
    await stack.undo(session)
    const five = road.serialize()
    await expect(stack.execute(draw(makeNode('e', 0, 50), makeNode('f', 100, -50)), session))
      .rejects.toThrow(/路口过于复杂/)
    expect(road.serialize()).toEqual(five)
    await stack.redo(session)
    checkGraph(7, 6)
  })
})

describe('R04 curve geometry and history', () => {
  const controlPoint = { x: 50, y: 60 }
  function curvePatch(point: Point2D) {
    const centerLine = buildQuadraticCenterLine({ x: 0, y: 0 }, point, { x: 100, y: 0 })
    return { centerLine, length: approximateCurveLength(centerLine), isCurved: true, controlPoint: point }
  }

  it('keeps the sampled curve and both directional limits when split between samples', async () => {
    const road = seedHostRoad()
    const rules = useTrafficRuleStore()
    rules.setLaneRestriction(limit('s1:lane:0', 30))
    rules.setLaneRestriction(limit('s1:lane:1', 45))
    const stack = new HistoryStack()
    const session = stack.startSession()
    const patch = curvePatch(controlPoint)
    await stack.execute(new UpdateSegmentCommand('s1', patch), session)
    const a = makeNode('a', 37, -50), b = makeNode('b', 37, 50)
    const line = makeSegment('cross', a.id, b.id, [a.position, b.position])
    await stack.execute(new DrawRoadCommand(line, a, b, true, true), session)
    const pieces = [...road.segments.values()].filter(s => s.startNodeId === 'n1' || s.endNodeId === 'n2')
    expect(pieces).toHaveLength(2)
    expect(pieces[0].centerLine.at(-1)).toEqual(pieces[1].centerLine[0])
    expect([...pieces[0].centerLine.slice(0, -1), ...pieces[1].centerLine.slice(1)]).toEqual(patch.centerLine)
    expect(pieces[0].length + pieces[1].length).toBeCloseTo(patch.length, 8)
    for (const s of pieces) {
      expect(s.controlPoint).toBeUndefined()
      expect(rules.laneRestrictions.get(s.id + ':lane:0')?.speedLimit).toBe(30)
      expect(rules.laneRestrictions.get(s.id + ':lane:1')?.speedLimit).toBe(45)
    }
    await stack.undo(session)
    expect(road.getSegment('s1')).toMatchObject(patch)
    await stack.undo(session)
    expect(road.getSegment('s1')?.controlPoint).toBeUndefined()
    await stack.redo(session)
    await stack.redo(session)
    expect(road.segments.size).toBe(4)
    expect(rules.laneRestrictions.size).toBe(4)
  })

  it('rejects an edit creating a disconnected crossing without changing the graph', async () => {
    const road = seedHostRoad()
    const a = makeNode('a', 50, 15), b = makeNode('b', 50, 45)
    road.addNode(a)
    road.addNode(b)
    road.addSegment(makeSegment('other', a.id, b.id, [a.position, b.position]))
    const stack = new HistoryStack()
    const before = road.serialize()
    await expect(stack.execute(new UpdateSegmentCommand('s1', curvePatch(controlPoint)), stack.startSession()))
      .rejects.toThrow(/新增交叉/)
    expect(road.serialize()).toEqual(before)
    expect(stack.canUndo()).toBe(false)
  })

  it('rebuilds a connected junction and restores its exact previous boundary on undo', () => {
    const road = seedHostRoad()
    const start = road.getNode('n1')!, end = makeNode('c', -50, 20)
    new DrawRoadCommand(makeSegment('arm', start.id, end.id, [start.position, end.position]), start, end, false, true).execute()
    const before = road.getNode('n1')!.polygonVertices
    const cmd = new UpdateSegmentCommand('s1', curvePatch(controlPoint))
    cmd.execute()
    expect(road.getNode('n1')!.polygonVertices).not.toEqual(before)
    cmd.undo()
    expect(road.getNode('n1')!.polygonVertices).toEqual(before)
  })
})

describe('DrawRoadCommand junction healing', () => {
  it('creates a cross junction that replaces the host segment', () => {
    const road = seedHostRoad()
    const startNode = makeNode('ds', 50, -50)
    const endNode = makeNode('de', 50, 50)
    const drawn = makeSegment('d1', 'ds', 'de', [{ x: 50, y: -50 }, { x: 50, y: 50 }])

    new DrawRoadCommand(drawn, startNode, endNode, true, true).execute()

    // 2 端点 + 2 绘制端点 + 1 交点
    expect(road.nodes.size).toBe(5)
    // 宿主路段被切成 2 段，绘制段被切成 2 段
    expect(road.segments.size).toBe(4)
    expect(road.lanes.size).toBe(8)
    expect(road.segments.has('s1')).toBe(false)

    const junction = Array.from(road.nodes.values()).filter(
      (node) => node.connectedSegmentIds.length === 4,
    )
    expect(junction).toHaveLength(1)
    expect(road.segments.has('d1')).toBe(false)
  })

  it('restores the whole network with a single undo and reproduces it on redo', async () => {
    const road = seedHostRoad()
    const startNode = makeNode('ds', 50, -50)
    const endNode = makeNode('de', 50, 50)
    const drawn = makeSegment('d1', 'ds', 'de', [{ x: 50, y: -50 }, { x: 50, y: 50 }])
    const command = new DrawRoadCommand(drawn, startNode, endNode, true, true)

    const stack = new HistoryStack()
    const sessionId = stack.startSession()
    await stack.execute(command, sessionId)
    expect(road.segments.size).toBe(4)

    // 一次撤销同时恢复被打断的宿主路段与消失的绘制段
    await stack.undo(sessionId)
    expect(road.nodes.size).toBe(2)
    expect(road.segments.size).toBe(1)
    expect(road.lanes.size).toBe(2)
    const host = road.getSegment('s1')
    expect(host?.centerLine).toEqual([{ x: 0, y: 0 }, { x: 100, y: 0 }])
    expect(road.getNode('n1')?.connectedSegmentIds).toEqual(['s1'])

    await stack.redo(sessionId)
    expect(road.nodes.size).toBe(5)
    expect(road.segments.size).toBe(4)
    expect(road.lanes.size).toBe(8)
    expect(connectedCount('n1')).toBe(1)
  })

  it('splits the host into a T junction when the drawn road ends on it', () => {
    const road = seedHostRoad()
    const startNode = makeNode('ts', 50, 0)
    const endNode = makeNode('te', 50, 40)
    const drawn = makeSegment('d1', 'ts', 'te', [{ x: 50, y: 0 }, { x: 50, y: 40 }])

    const command = new DrawRoadCommand(drawn, startNode, endNode, true, true)
    command.execute()

    // 宿主切 2 段 + 绘制段 1 段
    expect(road.segments.size).toBe(3)
    expect(road.nodes.size).toBe(4)
    expect(road.lanes.size).toBe(6)
    // T 型节点由绘制端点复用，连接宿主两半 + 绘制段
    expect(connectedCount('ts')).toBe(3)
    expect(command.getResolvedEndpointNodeIds().start).toBe('ts')
  })
})

describe('DrawRoadCommand mid-segment splits', () => {
  it('splits the same host at two placements and keeps both nodes usable', () => {
    const road = seedHostRoad()
    const rules = useTrafficRuleStore()
    rules.setLaneRestriction(limit('s1:lane:1'))
    const startNode = makeNode('v1', 30, 0)
    const endNode = makeNode('v2', 70, 0)
    const drawn = makeSegment('d1', 'v1', 'v2', [
      { x: 30, y: 0 },
      { x: 50, y: 25 },
      { x: 70, y: 0 },
    ])
    const startSplit: SegmentSplitPlacement = {
      hostSegmentId: 's1',
      point: { x: 30, y: 0 },
      nodeId: 'v1',
    }
    const endSplit: SegmentSplitPlacement = {
      hostSegmentId: 's1',
      point: { x: 70, y: 0 },
      nodeId: 'v2',
    }

    new DrawRoadCommand(drawn, startNode, endNode, true, true, startSplit, endSplit).execute()

    // 宿主切成 3 段 + 绘制段
    expect(road.segments.size).toBe(4)
    expect(road.nodes.size).toBe(4)
    expect(road.lanes.size).toBe(8)

    expect(rules.laneRestrictions.size).toBe(3)
    for (const laneId of rules.laneRestrictions.keys()) {
      expect(road.lanes.get(laneId)?.direction).toBe('BACKWARD')
      expect(road.lanes.get(laneId)?.segmentId).not.toBe('d1')
    }
    const leftPiece = Array.from(road.segments.values()).find((seg) => seg.startNodeId === 'n1')
    expect(leftPiece?.centerLine).toEqual([{ x: 0, y: 0 }, { x: 30, y: 0 }])
    const rightPiece = Array.from(road.segments.values()).find((seg) => seg.endNodeId === 'n2')
    expect(rightPiece?.centerLine).toEqual([{ x: 70, y: 0 }, { x: 100, y: 0 }])
    // 打断节点同时被宿主的相邻段与绘制段引用
    expect(connectedCount('v1')).toBe(3)
    expect(connectedCount('v2')).toBe(3)
  })

  it('rejects a placement too close to the host endpoint without touching the store', () => {
    const road = seedHostRoad()
    const startNode = makeNode('v1', 0.2, 0)
    const endNode = makeNode('de', 50, 50)
    const drawn = makeSegment('d1', 'v1', 'de', [{ x: 0.2, y: 0 }, { x: 50, y: 50 }])
    const startSplit: SegmentSplitPlacement = {
      hostSegmentId: 's1',
      point: { x: 0.2, y: 0 },
      nodeId: 'v1',
    }

    const command = new DrawRoadCommand(drawn, startNode, endNode, true, true, startSplit)
    expect(() => command.execute()).toThrow(/距路口过近/)
    expect(road.nodes.size).toBe(2)
    expect(road.segments.size).toBe(1)
    expect(road.segments.has('s1')).toBe(true)
  })

  it('rejects a stale host segment reference', () => {
    const road = seedHostRoad()
    const startNode = makeNode('v1', 30, 0)
    const endNode = makeNode('de', 50, 50)
    const drawn = makeSegment('d1', 'v1', 'de', [{ x: 30, y: 0 }, { x: 50, y: 50 }])
    const startSplit: SegmentSplitPlacement = {
      hostSegmentId: 'missing-segment',
      point: { x: 30, y: 0 },
      nodeId: 'v1',
    }

    const command = new DrawRoadCommand(drawn, startNode, endNode, true, true, startSplit)
    expect(() => command.execute()).toThrow(/该路段已变化/)
    expect(road.segments.size).toBe(1)
  })
})
