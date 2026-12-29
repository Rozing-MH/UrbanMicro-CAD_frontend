import { describe, expect, it } from 'vitest'
import { BufferGeometry, Float32BufferAttribute } from 'three'
import { junctionLineGeometry, nearestJunctionLine } from '@/utils/junctionLines'
import { readProjectFile } from '@/domain/scene-serializer/project-file'
import { SceneSerializer } from '@/domain/scene-serializer/scene-serializer'
import type { JunctionLine } from '@/types/road-network'

const curve: JunctionLine = {
  start: {x:-9,y:4}, end: {x:4,y:-9}, control: {x:4,y:4}, type:'DASHED_WHITE',
}

describe('U37 路口辅助线',()=>{
  it('手绘虚线与实线按节点偏移并贴合有坡度的三角面，移出边界的部分不悬空',()=>{
    const surface = new BufferGeometry()
    surface.setAttribute('position',new Float32BufferAttribute([
      20,1,10, 40,3,10, 20,1,30, 40,3,30,
    ],3))
    surface.setIndex([0,2,1,1,2,3])
    const origin = {x:30,y:20}
    const dashed = junctionLineGeometry(origin,[curve],surface)!
    const solid = junctionLineGeometry(origin,[{...curve,type:'SOLID_WHITE'}],surface)!
    expect(dashed.attributes.position.count).toBeGreaterThan(12)
    expect(dashed.attributes.position.count).toBeLessThan(solid.attributes.position.count)
    for (const mesh of [dashed,solid]) {
      const p = mesh.attributes.position
      for (let i=0; i<p.count; i++) expect(p.getY(i)).toBeCloseTo(p.getX(i)*.1-1+.04,5)
      mesh.dispose()
    }
    expect(junctionLineGeometry({x:70,y:20},[curve],surface)).toBeUndefined()
    surface.dispose()
  })

  it('按实际弧线而非端点连线擦除',()=>{
    const lines = [{...curve,control:undefined},curve]
    expect(nearestJunctionLine(lines,{x:.75,y:.75})).toBe(1)
    expect(nearestJunctionLine(lines,{x:-2.5,y:-2.5})).toBe(0)
    expect(nearestJunctionLine(lines,{x:7,y:7})).toBe(-1)
  })

  it('本地快照兼容旧节点并拒绝无效的开关、控制点和线型',()=>{
    const serializer = new SceneSerializer()
    const read = (extra:object) => readProjectFile(JSON.stringify({
      topologyData:{nodes:[{id:'n',position:{x:0,y:0},elevation:0,controlMode:'NONE',
        connectedSegmentIds:[],polygonVertices:[],...extra}],segments:[]}, ruleData:{ruleSets:[]},
    }),serializer).scene.network.nodes.get('n')!
    expect(read({}).hideStraightGuides).toBeUndefined()
    const saved = {hideStraightGuides:true,junctionLines:[curve]}
    expect(read(saved)).toMatchObject(saved)
    expect(()=>read({hideStraightGuides:1})).toThrow(/直行辅助线/)
    for (const line of [{...curve,control:{x:1}}, {...curve,type:'AUTO'},null]) {
      expect(()=>read({junctionLines:[line]})).toThrow(/路口标线/)
    }
  })
})
