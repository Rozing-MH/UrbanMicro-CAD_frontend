import { describe, expect, it } from 'vitest'
import { BufferGeometry, Float32BufferAttribute } from 'three'
import { autoTurn, junctionLineGeometry, nearestJunctionLine, nearestTurnAnchor, turnTargets } from '@/utils/junctionLines'
import { mainRoadProfile } from '@/utils/roadProfiles'
import { readProjectFile } from '@/domain/scene-serializer/project-file'
import { SceneSerializer } from '@/domain/scene-serializer/scene-serializer'
import type { JunctionLine, RoadSegment } from '@/types/road-network'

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
    const saved = {hideStraightGuides:true,junctionLines:[curve,{...curve,control2:{x:4,y:-3}}]}
    expect(read(saved)).toMatchObject(saved)
    expect(()=>read({hideStraightGuides:1})).toThrow(/直行辅助线/)
    for (const line of [{...curve,control:{x:1}}, {...curve,type:'AUTO'},null,
      {...curve,control2:{x:0}}, {...curve,control:undefined,control2:curve.control}]) {
      expect(()=>read({junctionLines:[line]})).toThrow(/路口标线/)
    }
  })
})

describe('U38 自动转向线',()=>{
  const a = {armId:'west',point:{x:-10,y:4},inward:{x:1,y:0}}
  const b = {armId:'north',point:{x:4,y:-10},inward:{x:0,y:1}}

  it('正交时接近四分之一圆，反向起笔和擦除使用同一条弧，虚线两端贴住切口',()=>{
    const turn = autoTurn(a,b,'DASHED_WHITE')!
    const reverse = autoTurn(b,a,'DASHED_WHITE')!
    expect(turn.control).toEqual(reverse.control2)
    expect(turn.control2).toEqual(reverse.control)
    expect(turn.control!.x).toBeCloseTo(-10+14*.55228475,6)
    const mid = -10+14/Math.SQRT2
    expect(nearestJunctionLine([turn],{x:mid,y:mid})).toBe(0)
    expect(nearestJunctionLine([turn],{x:-3,y:-3})).toBe(-1)
    const surface = new BufferGeometry()
    surface.setAttribute('position',new Float32BufferAttribute([-10,0,-10,10,0,-10,-10,0,10,10,0,10],3))
    surface.setIndex([0,2,1,1,2,3])
    const mesh = junctionLineGeometry({x:0,y:0},[turn],surface)!
    const p = mesh.attributes.position
    expect(p.getX(0)).toBe(-10)
    expect(p.getX(1)).toBe(-10)
    expect(p.getZ(p.count-2)).toBe(-10)
    expect(p.getZ(p.count-3)).toBe(-10)
    mesh.dispose()
    surface.dispose()
  })

  it('对向错位取有限控制柄，同一臂不成线',()=>{
    const opposite = {armId:'east',point:{x:14,y:-1},inward:{x:-1,y:0}}
    const turn = autoTurn(a,opposite,'SOLID_WHITE')!
    expect(turn.control!.y).toBe(4)
    expect(turn.control2!.y).toBe(-1)
    expect(turn.control!.x).toBeLessThan(turn.control2!.x)
    expect(autoTurn(a,{...opposite,armId:a.armId},'SOLID_WHITE')).toBeUndefined()
  })

  it('沿弯曲分界线拾取，排除路缘、中央分隔带及已擦除的进口',()=>{
    const origin = {x:40,y:50}
    const seg = {id:'east',profile:mainRoadProfile(4),length:28} as RoadSegment
    const sections = [
      {x:53,y:50,nx:0,ny:1,z:0,arc:0},
      {x:60,y:53,nx:-.6,ny:.8,z:0,arc:8},
      {x:64,y:59,nx:-.8,ny:.6,z:0,arc:15},
    ]
    const arm = {id:seg.id,start:true,section:sections[0],width:10,heading:0}
    const targets = turnTargets(origin,arm,seg,sections,{},13)
    expect(targets).toHaveLength(2)
    expect(nearestTurnAnchor({x:17.3,y:6.6},targets,seg.id)?.point).toEqual({x:13,y:4.5})
    expect(nearestTurnAnchor({x:12,y:4.7},targets)?.point).toEqual({x:13,y:4.5})
    for (const y of [1,8]) expect(nearestTurnAnchor({x:13,y},targets)).toBeUndefined()
    const erased = turnTargets(origin,arm,seg,sections,{},13,new Map([[0,{markingType:'NONE'}]]))
    expect(erased).toHaveLength(1)
  })
})
