import assert from 'node:assert/strict'

export async function checkRenderedPaths(page) {
  const issues = await page.evaluate(() => {
    const failures = []
    for (const s of road.segments.values()) {
      const surface = world.children.find(o => o.userData.segmentId === s.id && !o.userData.isRoadMarking)
      const pos = surface?.geometry.getAttribute('position')
      if (pos?.count !== s.centerLine.length * 2) {
        failures.push([s.id, 'missing surface or vertex pairs'])
        continue
      }
      const start = road.getNode(s.startNodeId).elevation
      const end = road.getNode(s.endNodeId).elevation
      const marking = world.children.find(o => o.userData.segmentId === s.id && o.userData.isRoadMarking)
      const line = marking?.geometry.getAttribute('position')
      const arcs = [0]
      for (let i = 1; i < s.centerLine.length; i++) {
        const a = s.centerLine[i-1], b = s.centerLine[i]
        arcs.push(arcs[i-1] + Math.hypot(a.x-b.x, a.y-b.y))
      }
      s.centerLine.forEach((p,i) => {
        const z = start + (end-start) * arcs[i] / arcs.at(-1)
        for (const j of [2*i, 2*i+1]) {
          if (!(Math.abs(pos.getY(j)-z) < 1e-5 && Math.abs(line?.getY(j)-z-.03) < 1e-5)) {
            failures.push([s.id, i, 'elevation', z, pos.getY(j), line?.getY(j)])
          }
        }
        const x = (pos.getX(i*2) + pos.getX(i*2+1)) / 2
        const y = (pos.getZ(i*2) + pos.getZ(i*2+1)) / 2
        if (!(Math.hypot(p.x-x, p.y-y) < 0.0001)) failures.push([s.id, i, x, y])
      })
    }
    for (const n of road.nodes.values()) {
      if (n.connectedSegmentIds.length < 3) continue
      const hub = world.children.find(o => o.userData.nodeId === n.id && o.userData.isIntersection)
      if (!hub?.geometry.getAttribute('position')?.count) failures.push([n.id, 'missing junction'])
    }
    return failures
  })
  assert.deepEqual(issues, [])
}
