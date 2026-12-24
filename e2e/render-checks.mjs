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
      s.centerLine.forEach((p,i) => {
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
