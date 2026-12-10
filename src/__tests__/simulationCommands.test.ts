import { createPinia, setActivePinia } from 'pinia'
import { HistoryStack } from '@/commands/HistoryStack'
import {
  AddODPairCommand,
  RemoveODPairCommand,
  SetIDMParamsCommand,
  SetMOBILParamsCommand,
  SetVehicleMixCommand,
  UpdateODPairCommand,
} from '@/commands/simulationCommands'
import { useSimulationStore } from '@/stores/simulationStore'
import { DEFAULT_IDM, DEFAULT_MOBIL, DEFAULT_VEHICLE_MIX } from '@/types/simulation'

describe('simulation commands', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  describe('OD pair commands', () => {
    it('adds a blank OD pair and removes it on undo', () => {
      const sim = useSimulationStore()
      const command = new AddODPairCommand()

      command.execute()
      expect(sim.odMatrix.pairs).toHaveLength(1)
      expect(sim.odMatrix.pairs[0]).toEqual({ fromNodeId: '', toNodeId: '', volumePerHour: 360 })

      command.undo()
      expect(sim.odMatrix.pairs).toHaveLength(0)
    })

    it('removes an OD pair by index and restores the full list on undo', () => {
      const sim = useSimulationStore()
      sim.setODMatrix({
        pairs: [
          { fromNodeId: 'n1', toNodeId: 'n2', volumePerHour: 100 },
          { fromNodeId: 'n1', toNodeId: 'n3', volumePerHour: 200 },
        ],
      })

      const command = new RemoveODPairCommand(0)
      command.execute()
      expect(sim.odMatrix.pairs).toHaveLength(1)
      expect(sim.odMatrix.pairs[0].toNodeId).toBe('n3')

      command.undo()
      expect(sim.odMatrix.pairs).toHaveLength(2)
      expect(sim.odMatrix.pairs[0].toNodeId).toBe('n2')
    })

    it('updates an OD pair field and restores the previous value on undo', () => {
      const sim = useSimulationStore()
      sim.setODMatrix({ pairs: [{ fromNodeId: 'n1', toNodeId: 'n2', volumePerHour: 100 }] })

      const command = new UpdateODPairCommand(0, { volumePerHour: 900 })
      command.execute()
      expect(sim.odMatrix.pairs[0].volumePerHour).toBe(900)

      command.undo()
      expect(sim.odMatrix.pairs[0].volumePerHour).toBe(100)
    })
  })

  describe('parameter commands', () => {
    it('applies IDM parameters and restores them on undo', () => {
      const sim = useSimulationStore()
      const command = new SetIDMParamsCommand({ desiredSpeed: 20, minGap: 4 })

      command.execute()
      expect(sim.idmParams.desiredSpeed).toBe(20)
      expect(sim.idmParams.minGap).toBe(4)
      expect(sim.idmParams.delta).toBe(DEFAULT_IDM.delta)

      command.undo()
      expect(sim.idmParams).toEqual(DEFAULT_IDM)
    })

    it('applies MOBIL parameters and restores them on undo', () => {
      const sim = useSimulationStore()
      const command = new SetMOBILParamsCommand({ threshold: 0.5 })

      command.execute()
      expect(sim.mobilParams.threshold).toBe(0.5)

      command.undo()
      expect(sim.mobilParams).toEqual(DEFAULT_MOBIL)
    })

    it('applies a vehicle mix and restores it on undo', () => {
      const sim = useSimulationStore()
      const nextMix = {
        ratios: DEFAULT_VEHICLE_MIX.ratios.map((entry) =>
          entry.type === 'CAR' ? { ...entry, ratio: 0.5 } : { ...entry },
        ),
      }

      const command = new SetVehicleMixCommand(nextMix)
      command.execute()
      expect(sim.vehicleMix.ratios.find((entry) => entry.type === 'CAR')?.ratio).toBe(0.5)

      command.undo()
      expect(sim.vehicleMix.ratios.find((entry) => entry.type === 'CAR')?.ratio).toBe(0.82)
      expect(sim.vehicleMix).toEqual(DEFAULT_VEHICLE_MIX)
    })
  })

  describe('HistoryStack integration', () => {
    it('undoes and redoes an OD pair addition', async () => {
      const sim = useSimulationStore()
      const stack = new HistoryStack()
      const sessionId = stack.startSession()

      await stack.execute(new AddODPairCommand(), sessionId)
      expect(sim.odMatrix.pairs).toHaveLength(1)

      await stack.undo(sessionId)
      expect(sim.odMatrix.pairs).toHaveLength(0)

      await stack.redo(sessionId)
      expect(sim.odMatrix.pairs).toHaveLength(1)
    })
  })
})
