import * as THREE from 'three'
import { shallowRef } from 'vue'
import { triangulateRibbon } from '@/adapters/DelaunayTriangulator'
import { useVehicleRenderer } from '@/composables/useVehicleRenderer'
import { CAR_PAINTS, carPaintIndex } from '@/utils/carPaint'
import { roadSections } from '@/services/roadElevation'
import { VEHICLE_BUFFER_OFFSETS, VEHICLE_BUFFER_STRIDE, VEHICLE_SPECS } from '@/types/simulation'

it('U65 keeps paint when an earlier car leaves and only changes painted panels',()=>{
  const scene=new THREE.Scene()
  const renderer=useVehicleRenderer(shallowRef(scene))
  renderer.init()
  try {
    const sections=roadSections([{x:0,y:0},{x:100,y:0}],{startZ:0,endZ:0})
    const paths=new Map([['lane',{sections,offset:0,reverse:false}]])
    const buffer=new Float32Array(VEHICLE_BUFFER_STRIDE*2)
    const mesh=scene.getObjectByName('body-CAR') as THREE.InstancedMesh
    const tint=new THREE.Color()
    const paint=(i:number)=>{
      mesh.getColorAt(i,tint)
      return tint.getHex()
    }
    buffer[VEHICLE_BUFFER_OFFSETS.paintIndex]=carPaintIndex('v_1')
    buffer[VEHICLE_BUFFER_STRIDE+VEHICLE_BUFFER_OFFSETS.paintIndex]=carPaintIndex('v_2')
    renderer.updateFromBuffer(buffer,2,paths,['lane'])
    const second=paint(1)
    expect(second).toBe(CAR_PAINTS[carPaintIndex('v_2')])
    expect(second).not.toBe(paint(0))
    buffer.copyWithin(0,VEHICLE_BUFFER_STRIDE)
    renderer.updateFromBuffer(buffer,1,paths,['lane'])
    expect(paint(0)).toBe(second)
    const {bodyPaint,color}=mesh.geometry.attributes
    const fixed=new Set<number>()
    for(let i=0;i<color.count;i++) {
      if(!bodyPaint.getX(i)) fixed.add(tint.fromBufferAttribute(color,i).getHex())
    }
    for (const rgb of [0x203a51,0xfff6cf,0xf12e29,0xb6c4ce]) expect(fixed.has(rgb)).toBe(true)
  } finally {
    renderer.dispose()
  }
})

describe('G02 horizontal stationing', () => {
  const sections = roadSections([{x:0,y:0},{x:10,y:0},{x:100,y:0}], {startZ:0,endZ:4})

  it.each([false,true])('S02 keeps lateral metres relative to the travel direction, reverse=%s', reverse => {
    const scene = new THREE.Scene()
    const renderer = useVehicleRenderer(shallowRef(scene))
    renderer.init()
    try {
      const paths = new Map([['lane',{sections, offset:1, reverse}]])
      const buffer = new Float32Array(VEHICLE_BUFFER_STRIDE)
      buffer[VEHICLE_BUFFER_OFFSETS.progress] = .5
      buffer[VEHICLE_BUFFER_OFFSETS.lateralOffset] = 1.625
      renderer.updateFromBuffer(buffer,1,paths,['lane'])
      const mesh = scene.getObjectByName('wheels-CAR') as THREE.InstancedMesh
      expect(mesh.instanceMatrix.array[14]).toBeCloseTo(1+(reverse ? -1 : 1)*1.625)
    } finally {
      renderer.dispose()
    }
  })

  it('uses horizontal distance for the road profile, texture and surface normals', () => {
    const mesh = triangulateRibbon(sections, 5)
    for (const index of [2,3]) {
      expect(mesh.positions[index*3+1]).toBeCloseTo(.4)
      expect(mesh.uvs[index*2+1]).toBeCloseTo(.1)
      expect(mesh.normals[index*3] / mesh.normals[index*3+1]).toBeCloseTo(-.04)
    }
    expect(Array.from(triangulateRibbon([], 5).positions)).toEqual([])
  })

  it.each(['FORWARD','BACKWARD','BOTH'])('keeps both axles on the grade at 0%, 50% and 100% progress, lane=%s', direction => {
    const reverse = direction !== 'FORWARD'
    const scene = new THREE.Scene()
    const renderer = useVehicleRenderer(shallowRef(scene))
    renderer.init()
    try {
      const lanes = new Map([['lane', {sections, offset:1.75, reverse:direction === 'BACKWARD'}]])
      const buffer = new Float32Array(VEHICLE_BUFFER_STRIDE)
      buffer[VEHICLE_BUFFER_OFFSETS.reverse] = Number(direction === 'BOTH')
      const mesh = scene.getObjectByName('wheels-CAR') as THREE.InstancedMesh
      const transform = new THREE.Matrix4()
      for (const progress of [0,.5,1]) {
        buffer[VEHICLE_BUFFER_OFFSETS.progress] = progress
        renderer.updateFromBuffer(buffer,1,lanes,['lane'])
        expect(mesh.count).toBe(1)
        mesh.getMatrixAt(0,transform)
        const contact = new THREE.Vector3(0,-.7,VEHICLE_SPECS.CAR.length/2).applyMatrix4(transform)
        const fraction = reverse ? 1-progress : progress
        expect(contact.x).toBeCloseTo(fraction*100,4)
        expect(contact.y).toBeCloseTo(fraction*4,5)
        expect(contact.z).toBeCloseTo(1.75,5)
        const vertices = mesh.geometry.getAttribute('position')
        for (let i = 0; i < vertices.count; i++) {
          if (vertices.getY(i) > -.69999) continue
          const p = new THREE.Vector3().fromBufferAttribute(vertices,i).applyMatrix4(transform)
          expect(p.y).toBeCloseTo(.04*p.x,5)
        }
      }
    } finally {
      renderer.dispose()
    }
    expect(scene.children).toHaveLength(0)
  })
})
