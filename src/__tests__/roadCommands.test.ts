import { createPinia, setActivePinia } from 'pinia'
import { HistoryStack } from '@/commands/HistoryStack'
import {
  BatchDeleteCommand,
  DeleteSegmentCommand,
  DrawRoadCommand,
  MoveNodeCommand,
  SetCrosswalkCommand,
  SetLaneArrowCommand,
  SetLaneConnectorCommand,
  SetLaneRestrictionCommand,
  SetNodeControlModeCommand,
  UpgradeSegmentCommand,
} from '@/commands/roadCommands'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import type {
  CrossSectionProfile,
  LaneArrow,
  LaneConfig,
  RoadNode,
  RoadSegment,
} from '@/types/road-network'
import type { Crosswalk, LaneConnector, LaneRestriction } from '@/types/traffic-rule'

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
  profile: CrossSectionProfile = makeProfile(2),
): RoadSegment {
  return {
    id,
    startNodeId,
    endNodeId,
    centerLine: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
    ],
    profile,
    elevation: { startZ: 0, endZ: 0, mode: 'GROUND' },
    isCurved: false,
    length: 100,
  }
}

function makeRestriction(laneId: string, speedLimit = 40): LaneRestriction {
  return {
    laneId,
    speedLimit,
    allowedVehicleTypes: ['CAR'],
    allowLeftChange: true,
    allowRightChange: true,
    markingType: 'SOLID_WHITE',
    isBusOnly: false,
  }
}

function makeArrow(laneId: string, nodeId: string): LaneArrow {
  return {
    laneId,
    nodeId,
    allowedDirections: ['STRAIGHT'],
    isManualOverride: true,
  }
}

function makeConnector(id: string, fromLaneId: string, toLaneId: string): LaneConnector {
  return {
    id,
    fromLaneId,
    toLaneId,
    fromAnchor: { x: 0, y: 0 },
    toAnchor: { x: 1, y: 1 },
  }
}

/** Seeds nodes n1/n2 plus segment s1 and returns the created stores. */
function seedNetwork(profile?: CrossSectionProfile) {
  const road = useRoadNetworkStore()
  const rules = useTrafficRuleStore()
  road.addNode(makeNode('n1', 0))
  road.addNode(makeNode('n2', 100))
  road.addSegment(makeSegment('s1', 'n1', 'n2', profile))
  return { road, rules }
}

describe('road commands', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  describe('DrawRoadCommand', () => {
    it('adds nodes, segment and lanes on execute and removes them on undo', () => {
      const road = useRoadNetworkStore()
      const startNode = makeNode('n1', 0)
      const endNode = makeNode('n2', 100)
      const command = new DrawRoadCommand(
        makeSegment('s1', 'n1', 'n2'),
        startNode,
        endNode,
        true,
        true,
      )

      command.execute()
      expect(road.nodes.size).toBe(2)
      expect(road.segments.size).toBe(1)
      expect(road.getLanesBySegment('s1')).toHaveLength(2)

      command.undo()
      expect(road.nodes.size).toBe(0)
      expect(road.segments.size).toBe(0)
      expect(road.lanes.size).toBe(0)
      expect(road.halfEdges.size).toBe(0)
    })
  })

  describe('DeleteSegmentCommand', () => {
    it('restores segment, lanes and lane rules on undo', () => {
      const { road, rules } = seedNetwork()
      rules.setLaneRestriction(makeRestriction('s1:lane:0', 50))

      const command = new DeleteSegmentCommand('s1')
      command.execute()

      expect(road.getSegment('s1')).toBeUndefined()
      expect(road.getLanesBySegment('s1')).toHaveLength(0)
      expect(road.getNode('n1')).toBeUndefined()
      expect(rules.laneRestrictions.has('s1:lane:0')).toBe(false)

      command.undo()

      expect(road.getSegment('s1')?.id).toBe('s1')
      expect(road.getLanesBySegment('s1')).toHaveLength(2)
      expect(road.getNode('n1')?.connectedSegmentIds).toEqual(['s1'])
      expect(rules.laneRestrictions.get('s1:lane:0')?.speedLimit).toBe(50)
    })
  })

  describe('UpgradeSegmentCommand', () => {
    it('applies the new profile and restores the old lanes on undo', () => {
      const { road } = seedNetwork()

      const command = new UpgradeSegmentCommand('s1', makeProfile(3))
      command.execute()

      expect(road.getSegment('s1')?.profile.id).toBe('test-3lane')
      expect(road.getLanesBySegment('s1')).toHaveLength(3)

      command.undo()

      expect(road.getSegment('s1')?.profile.id).toBe('test-2lane')
      expect(road.getLanesBySegment('s1')).toHaveLength(2)
    })

    it('blocks the upgrade when removed lanes still carry rules', async () => {
      const { road, rules } = seedNetwork()
      rules.setLaneRestriction(makeRestriction('s1:lane:1'))

      const stack = new HistoryStack()
      const sessionId = stack.startSession()
      const command = new UpgradeSegmentCommand('s1', makeProfile(1))

      await expect(stack.execute(command, sessionId)).rejects.toThrow('断面降级被阻止')
      expect(command.conflictMessage).toContain('断面降级被阻止')
      expect(stack.canUndo()).toBe(false)
      expect(road.getSegment('s1')?.profile.id).toBe('test-2lane')
      expect(road.getLanesBySegment('s1')).toHaveLength(2)
      expect(rules.laneRestrictions.has('s1:lane:1')).toBe(true)
    })
  })

  describe('MoveNodeCommand', () => {
    it('moves the node and restores the previous position', () => {
      const { road } = seedNetwork()
      const from = { x: 0, y: 0, z: 0 }
      const to = { x: 25, y: -10, z: 2 }
      const command = new MoveNodeCommand('n1', from, to)

      command.execute()
      expect(road.getNode('n1')?.position).toMatchObject({ x: 25, y: -10 })

      command.undo()
      expect(road.getNode('n1')?.position).toMatchObject({ x: 0, y: 0 })
    })
  })

  describe('BatchDeleteCommand', () => {
    it('deletes every segment and restores all of them on undo', () => {
      const road = useRoadNetworkStore()
      road.addNode(makeNode('n1', 0))
      road.addNode(makeNode('n2', 100))
      road.addNode(makeNode('n3', 200))
      road.addSegment(makeSegment('s1', 'n1', 'n2'))
      road.addSegment(makeSegment('s2', 'n2', 'n3'))

      const command = new BatchDeleteCommand(['s1', 's2'])
      command.execute()

      expect(road.segments.size).toBe(0)
      expect(road.getNode('n2')).toBeUndefined()

      command.undo()

      expect(road.segments.size).toBe(2)
      expect(road.getLanesBySegment('s1')).toHaveLength(2)
      expect(road.getLanesBySegment('s2')).toHaveLength(2)
      expect(road.getNode('n2')?.connectedSegmentIds).toEqual(['s1', 's2'])
    })
  })

  describe('SetLaneRestrictionCommand', () => {
    it('removes a newly created restriction on undo', () => {
      const { rules } = seedNetwork()
      const command = new SetLaneRestrictionCommand(makeRestriction('s1:lane:0'))

      command.execute()
      expect(rules.laneRestrictions.get('s1:lane:0')?.speedLimit).toBe(40)

      command.undo()
      expect(rules.laneRestrictions.has('s1:lane:0')).toBe(false)
    })

    it('restores the previous restriction when overwritten', () => {
      const { rules } = seedNetwork()
      rules.setLaneRestriction(makeRestriction('s1:lane:0', 30))

      const command = new SetLaneRestrictionCommand(makeRestriction('s1:lane:0', 60))
      command.execute()
      expect(rules.laneRestrictions.get('s1:lane:0')?.speedLimit).toBe(60)

      command.undo()
      expect(rules.laneRestrictions.get('s1:lane:0')?.speedLimit).toBe(30)
    })
  })

  describe('SetLaneArrowCommand', () => {
    it('adds the arrow and removes it on undo', () => {
      const { road } = seedNetwork()
      const command = new SetLaneArrowCommand(makeArrow('s1:lane:0', 'n2'))

      command.execute()
      expect(road.laneArrows.has('n2:s1:lane:0')).toBe(true)

      command.undo()
      expect(road.laneArrows.has('n2:s1:lane:0')).toBe(false)
    })
  })

  describe('SetLaneConnectorCommand', () => {
    it('adds the connector and removes it on undo', () => {
      const { rules } = seedNetwork()
      const command = new SetLaneConnectorCommand(makeConnector('c1', 'a:lane:0', 'b:lane:0'))

      command.execute()
      expect(rules.laneConnectors.size).toBe(1)

      command.undo()
      expect(rules.laneConnectors.size).toBe(0)
    })

    it('does not duplicate a connector with the same lane pair', () => {
      const { rules } = seedNetwork()
      rules.addLaneConnector(makeConnector('c1', 'a:lane:0', 'b:lane:0'))

      const command = new SetLaneConnectorCommand(makeConnector('c2', 'a:lane:0', 'b:lane:0'))
      command.execute()
      expect(rules.laneConnectors.size).toBe(1)
      expect(rules.laneConnectors.get('c1')).toBeDefined()
      expect(rules.laneConnectors.has('c2')).toBe(false)

      command.undo()
      expect(rules.laneConnectors.size).toBe(1)
      expect(rules.laneConnectors.get('c1')).toBeDefined()
    })
  })

  describe('SetCrosswalkCommand', () => {
    function makeCrosswalk(isActive: boolean): Crosswalk {
      return { id: 'cw-n2-NORTH', nodeId: 'n2', position: 'NORTH', isActive }
    }

    it('adds an active crosswalk and removes it on undo', () => {
      const { rules } = seedNetwork()
      const command = new SetCrosswalkCommand(makeCrosswalk(true))

      command.execute()
      expect(rules.crosswalks.has('cw-n2-NORTH')).toBe(true)

      command.undo()
      expect(rules.crosswalks.has('cw-n2-NORTH')).toBe(false)
    })

    it('removes a deactivated crosswalk and restores it on undo', () => {
      const { rules } = seedNetwork()
      rules.addCrosswalk(makeCrosswalk(true))

      const command = new SetCrosswalkCommand(makeCrosswalk(false))
      command.execute()
      expect(rules.crosswalks.has('cw-n2-NORTH')).toBe(false)

      command.undo()
      expect(rules.crosswalks.get('cw-n2-NORTH')?.isActive).toBe(true)
    })
  })

  describe('SetNodeControlModeCommand', () => {
    it('creates a default traffic light and removes it on undo', () => {
      const { road, rules } = seedNetwork()
      const command = new SetNodeControlModeCommand('n2', 'TRAFFIC_LIGHT')

      command.execute()
      expect(road.getNode('n2')?.controlMode).toBe('TRAFFIC_LIGHT')
      expect(rules.trafficLights.size).toBe(1)
      expect(rules.selectedLightId).toMatch(/^light:n2:/)

      command.undo()
      expect(road.getNode('n2')?.controlMode).toBe('NONE')
      expect(rules.trafficLights.size).toBe(0)
      expect(rules.selectedLightId).toBeNull()
    })

    it('removes the existing traffic light when switching back and restores it on undo', () => {
      const { road, rules } = seedNetwork()
      const create = new SetNodeControlModeCommand('n2', 'TRAFFIC_LIGHT')
      create.execute()
      const lightId = rules.selectedLightId
      expect(lightId).not.toBeNull()

      const clear = new SetNodeControlModeCommand('n2', 'NONE')
      clear.execute()
      expect(road.getNode('n2')?.controlMode).toBe('NONE')
      expect(rules.trafficLights.size).toBe(0)

      clear.undo()
      expect(road.getNode('n2')?.controlMode).toBe('TRAFFIC_LIGHT')
      expect(rules.trafficLights.size).toBe(1)
      expect(rules.trafficLights.has(lightId as string)).toBe(true)
    })
  })

  describe('HistoryStack integration', () => {
    it('supports undo and redo of a drawn segment', async () => {
      const road = useRoadNetworkStore()
      const stack = new HistoryStack()
      const sessionId = stack.startSession()
      const command = new DrawRoadCommand(
        makeSegment('s1', 'n1', 'n2'),
        makeNode('n1', 0),
        makeNode('n2', 100),
        true,
        true,
      )

      await stack.execute(command, sessionId)
      expect(road.segments.size).toBe(1)

      await stack.undo(sessionId)
      expect(road.segments.size).toBe(0)

      await stack.redo(sessionId)
      expect(road.segments.size).toBe(1)
      expect(road.getLanesBySegment('s1')).toHaveLength(2)
    })
  })
})
