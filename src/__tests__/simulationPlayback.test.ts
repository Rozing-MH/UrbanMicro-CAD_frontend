import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useSimulationStore } from '@/stores/simulationStore'
import { DEFAULT_VEHICLE_MIX, type SimulationFrame } from '@/types/simulation'

const worker = vi.hoisted(() => ({
  init: vi.fn(async () => {}),
  start: vi.fn(async () => {}),
  pause: vi.fn(async () => {}),
  tick: vi.fn<(dt: number, steps: number) => Promise<SimulationFrame>>(),
}))
vi.mock('@/workers', () => ({ getSimulationWorker: () => worker }))

const topology = { version: 1, nodes: [], segments: [], lanes: [], laneArrows: [], halfEdges: [] }
const rules = { ruleSets: [], odConfig: { pairs: [], vehicleMix: DEFAULT_VEHICLE_MIX } }

beforeEach(() => {
  vi.clearAllMocks()
  setActivePinia(createPinia())
  vi.spyOn(performance, 'now').mockReturnValue(0)
  let ticks = 0
  worker.tick.mockImplementation(async (dt, steps) => {
    ticks += steps
    return { time: ticks * dt, vehicleCount: 0, stats: useSimulationStore().stats, laneMetrics: [], signals: [], flights: [] }
  })
})
afterEach(() => vi.restoreAllMocks())

it.each([.5, 1, 2, 4, 8])('uses whole 100 ms steps at 60 Hz and %s×', async speed => {
  const sim = useSimulationStore()
  sim.setTimeScale(speed)
  await sim.start(topology, rules)
  for (let i = 1; i <= 120; i++) {
    await sim.tick(i * 1000 / 60)
    expect(sim.currentTime).toBeCloseTo(Math.floor(i * speed / 6) / 10, 9)
  }
  expect(worker.tick.mock.calls.every(([dt, steps]) => dt === .1 && Number.isInteger(steps) && steps > 0)).toBe(true)
})

it('ignores invalid clock samples and does not start overlapping batches', async () => {
  const sim = useSimulationStore()
  await sim.start(topology, rules)
  sim.setTimeScale(NaN)
  const first = sim.tick(100)
  const second = sim.tick(200)
  await first
  expect(await second).toBeNull()
  expect((await sim.tick(200))?.time).toBe(.2)
  for (const now of [100, NaN, Infinity, 299]) expect(await sim.tick(now)).toBeNull()
  expect(worker.tick).toHaveBeenCalledTimes(2)
})

it('resumes identical input but discards fractional time when demand changes', async () => {
  const sim = useSimulationStore()
  await sim.start(topology, rules)
  await sim.tick(90)
  await sim.pause()
  await sim.start(topology, rules)
  expect((await sim.tick(10))?.time).toBe(.1)
  expect(worker.init).toHaveBeenCalledTimes(1)
  await sim.tick(100)
  await sim.pause()
  sim.setODMatrix({ pairs: [{ fromNodeId: 'a', toNodeId: 'b', volumePerHour: 200 }] })
  await sim.start(topology, rules)
  expect(worker.init).toHaveBeenCalledTimes(2)
  expect(await sim.tick(10)).toBeNull()
  expect(sim.currentTime).toBe(0)
})
