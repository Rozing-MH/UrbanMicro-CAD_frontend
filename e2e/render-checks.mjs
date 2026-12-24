import assert from 'node:assert/strict'

export async function checkRenderedPaths(page, strictJunctions = false) {
  const issues = await page.evaluate(strict => {
    const failures = []
    const hubMesh = id => world.children.find(o => o.userData.nodeId === id && o.userData.isIntersection)
    // Separating axis test on actual triangles. Sharing a vertex or edge is allowed.
    const triangles = []
    function overlaps(a,b) {
      for (const triangle of [a,b]) {
        for (let i=0;i<3;i++) {
          const [x,y] = triangle[i], [u,v] = triangle[(i+1)%3]
          const project = ([px,py]) => (px-x)*(v-y) - (py-y)*(u-x)
          const l = a.map(project), r = b.map(project)
          if (Math.min(Math.max(...l),Math.max(...r)) - Math.max(Math.min(...l),Math.min(...r)) <= 1e-8) return false
        }
      }
      return true
    }
    function verifyFaces(mesh, id) {
      const {attributes, index} = mesh.geometry
      const p = attributes.position, n = attributes.normal
      for (let i = 0; i < index.count; i += 3) {
        const [a,b,c] = index.array.slice(i,i+3)
        const up = (p.getZ(b)-p.getZ(a))*(p.getX(c)-p.getX(a)) - (p.getX(b)-p.getX(a))*(p.getZ(c)-p.getZ(a))
        const triangle = [a,b,c].map(j => [p.getX(j),p.getZ(j)])
        if (triangles.some(other => overlaps(triangle,other))) failures.push([id,'overlapping pavement',i])
        triangles.push(triangle)
        if (!(up > 0 && n.getY(a) > 0 && n.getY(b) > 0 && n.getY(c) > 0)) failures.push([id,'inverted face',i])
      }
    }
    for (const s of road.segments.values()) {
      const surface = world.children.find(o => o.userData.segmentId === s.id && !o.userData.isRoadMarking)
      const pos = surface?.geometry.getAttribute('position')
      if (!pos || pos.count < 4 || pos.count%2) {
        failures.push([s.id, 'missing surface or vertex pairs'])
        continue
      }
      if (strict) verifyFaces(surface,s.id)
      const start = road.getNode(s.startNodeId).elevation
      const end = road.getNode(s.endNodeId).elevation
      const marking = world.children.find(o => o.userData.segmentId === s.id && o.userData.isRoadMarking)
      const line = marking?.geometry.getAttribute('position')
      const arcs = [0]
      for (let i = 1; i < s.centerLine.length; i++) {
        const a = s.centerLine[i-1], b = s.centerLine[i]
        arcs.push(arcs[i-1] + Math.hypot(a.x-b.x, a.y-b.y))
      }
      // Project both cut sections onto the original, untrimmed path. Interior samples must all remain.
      const samples = []
      for (let j = 0; j < pos.count; j += 2) {
        const x = (pos.getX(j) + pos.getX(j+1)) / 2, y = (pos.getZ(j) + pos.getZ(j+1)) / 2
        let miss = Infinity, arc
        for (let i = 1; i < arcs.length; i++) {
          const a = s.centerLine[i-1], b = s.centerLine[i]
          const dx = b.x-a.x, dy = b.y-a.y
          const t = Math.min(1, Math.max(0, ((x-a.x)*dx+(y-a.y)*dy)/(dx*dx+dy*dy)))
          const d = Math.hypot(a.x+t*dx-x, a.y+t*dy-y)
          if (d < miss) { miss = d; arc = arcs[i-1] + t*(arcs[i]-arcs[i-1]) }
        }
        if (!(miss < .0001)) failures.push([s.id, j, x, y])
        samples.push(arc)
        const z = start + (end-start) * arc/arcs.at(-1)
        for (const k of [j,j+1]) {
          if (!(Math.abs(pos.getY(k)-z) < 1e-5 && Math.abs(line?.getY(k)-z-.03) < 1e-5)) {
            failures.push([s.id, k, 'elevation', z, pos.getY(k), line?.getY(k)])
          }
        }
      }
      for (const arc of arcs) {
        if (arc > samples[0] && arc < samples.at(-1) && !samples.some(a => Math.abs(a-arc)<.0001)) failures.push([s.id,'missing sample',arc])
      }
      for (const [id,j,trim] of [[s.startNodeId,0,samples[0]],[s.endNodeId,pos.count-2,arcs.at(-1)-samples.at(-1)]]) {
        const n = road.getNode(id)
        if (trim < .0001) {
          if (strict && n.connectedSegmentIds.length >= 2) failures.push([id,'road overlaps junction'])
          continue
        }
        const p = hubMesh(id)?.geometry.attributes.position
        // The road and junction must share an entire edge, including both heights.
        const equal = (i,k) => pos.getX(i)===p.getX(k) && pos.getY(i)===p.getY(k) && pos.getZ(i)===p.getZ(k)
        let shared = false
        for (let k = 1; k < p?.count-1; k++) {
          if ((equal(j,k) && equal(j+1,k+1)) || (equal(j,k+1) && equal(j+1,k))) shared = true
        }
        if (!shared) failures.push([id, 'unmatched seam', s.id])
      }
    }
    for (const n of road.nodes.values()) {
      if (n.connectedSegmentIds.length < (strict ? 2 : 3)) continue
      const hub = hubMesh(n.id)
      if (!hub?.geometry.getAttribute('position')?.count) failures.push([n.id, 'missing junction'])
      else if (strict) verifyFaces(hub,n.id)
    }
    return failures
  }, strictJunctions)
  assert.deepEqual(issues, [])
}
