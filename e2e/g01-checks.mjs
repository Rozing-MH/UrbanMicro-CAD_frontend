// Follow directed lanes using node IDs only. Omitting the ramp must isolate the two levels.
export function reachable({segments, lanes}, from, to, omitId) {
  const visited = new Set([from])
  for (const id of visited) {
    for (const lane of lanes) {
      if (lane.segmentId === omitId) continue
      const s = segments.find(s => s.id === lane.segmentId)
      const forward = lane.direction === 'FORWARD'
      if (id === (forward ? s.startNodeId : s.endNodeId)) visited.add(forward ? s.endNodeId : s.startNodeId)
    }
  }
  return visited.has(to)
}

export async function bridge10(key) {
  await key('F2')
  for (let i = 0; i < 5; i++) await key('PageUp')
  for (let i = 0; i < 5; i++) await key('Shift+PageUp')
}
