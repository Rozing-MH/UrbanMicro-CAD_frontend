import assert from 'node:assert/strict'
import {readFile, mkdir} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'

export async function checkUrban(t, openEditor) {
  const {page,errors} = await openEditor(t,true,true)
  page.on('console',msg=>{
    if (/Shader Error|INVALID_OPERATION|VALIDATE_STATUS false/.test(msg.text())) errors.push(msg.text())
  })
  const previousCounts = {CLOVERLEAF:168,TURBINE:190,DIAMOND:178,BASIC_INTERSECTION:94}
  const sql = await readFile(new URL('../docs/开发设计文档/数据库设计文档.md',import.meta.url),'utf8')
  const dir = new URL('./.cache/urban/',import.meta.url)
  await mkdir(dir,{recursive:true})
  for (const [name,category] of [['苜蓿叶立交','CLOVERLEAF'],['涡轮立交','TURBINE'],['菱形立交','DIAMOND'],['标准十字路口','BASIC_INTERSECTION']]) {
    const snapshotData = JSON.parse(sql.split("'" + name + "', '" + category + "',")[1].split("'")[1])
    await page.route('**/api/templates/'+category,route=>route.fulfill({json:{code:200,data:{id:category,name,category,snapshotData}}}))
    await page.evaluate(id=>projectStore.loadFromTemplate(id),category)
    await page.waitForFunction(()=>world && [...road.segments.values()].every(s=>s.meshData))
    const summary = await page.evaluate(async ()=>{
      const {buildRoutes} = await import('/src/services/simulationRoutes.ts')
      const {topology,rules:input} = rules.simulationInput(sim.odMatrix,sim.vehicleMix)
      const graph = buildRoutes(topology,input)
      const paths = []
      const {laneLayout} = await import('/src/utils/roadProfiles.ts')
      const {junctionLayout,junctionSurface} = await import('/src/services/junctionGeometry.ts')
      let tapers = 0
      for (const n of road.nodes.values()) {
        const layout = junctionLayout(n,road.segments)
        if (!layout?.transition) continue
        tapers++
        const mesh = junctionSurface(n,layout), p = mesh.positions
        for(let i=0;i<mesh.indices.length;i+=3) {
          const [a,b,c] = mesh.indices.slice(i,i+3).map(k=>k*3)
          if (!((p[b+2]-p[a+2])*(p[c]-p[a]) > (p[b]-p[a])*(p[c+2]-p[a+2]))) throw Error('flipped '+n.id)
        }
        for (const [i,arm] of layout.arms.entries()) for (const v of layout.vertices.slice(i*3,i*3+2)) {
          if (!p.some((x,k)=>k%3===0 && x===Math.fround(v.x) && p[k+1]===Math.fround(arm.section.z) &&
            p[k+2]===Math.fround(v.y))) throw Error('open seam '+n.id)
        }
        for (const lane of graph.lanes.values()) {
          if (lane.endNodeId!==n.id) continue
          for (const link of lane.exits.values()) {
            const guide = graph.guides.get(link.id)
            const a = guide.sample(0), b = guide.sample(1)
            if (guide.length<37 || Math.cos(a.heading-b.heading)<.999) throw Error('sharp turn '+link.id)
            for (let j=0;j<=20;j++) {
              const q = guide.sample(j/20)
              if (Math.abs(q.z-n.elevation)>.001 || Math.abs(q.pitch)>.001) throw Error('fork guide height '+link.id)
              const d = (q.y-n.position.y)*Math.cos(q.heading)-(q.x-n.position.x)*Math.sin(q.heading)
              if (d<1) throw Error('median crossing '+link.id)
            }
          }
        }
      }
      for (const from of graph.defaultStarts.keys()) for (const to of graph.defaultStarts.keys()) {
        if (from===to) continue
        const path = graph.plan(from,to,'CAR',()=>true,()=>0)
        if(typeof path==='string' || graph.lanes.get(path.at(-1).laneId).endNodeId!==to) {
          throw Error('unreachable '+from+' -> '+to)
        }
      }
      for(const seg of road.segments.values()) {
        if(seg.profile.lanes.length!==2) continue
        const {centers} = laneLayout(seg.profile)
        if(seg.profile.lanes.some((l,i)=>centers[i]*(l.direction==='FORWARD'?1:-1)<=0)) throw Error('left traffic '+seg.id)
        if(new Set(seg.profile.lanes.map(l=>l.direction)).size!==2) throw Error('one-way '+seg.id)
      }
      for(const from of graph.defaultStarts.keys()) for(let i=0;i<12;i++){
        const path = graph.plan(from,undefined,'CAR',()=>true,()=>i/12)
        if(typeof path==='string') throw Error(path)
        const last = graph.lanes.get(path.at(-1).laneId)
        if(road.nodes.get(last.endNodeId).connectedSegmentIds.length!==1) throw Error('internal exit '+last.id)
        paths.push(path.length)
      }
      const junctions = world.children.filter(o=>o.userData.isIntersection)
      return {tapers,sources:graph.defaultStarts.size,min:Math.min(...paths),links:rules.laneConnectors.size,
        surfaces:junctions.map(o=>[o.userData.nodeId,o.geometry.attributes.position.count,o.children.map(c=>c.name)]),
        steps:[...rules.trafficLights.values()].map(l=>l.steps.length)}
    })
    assert.equal(summary.tapers,category==='DIAMOND'?2:category==='BASIC_INTERSECTION'?0:8)
    console.log(category,JSON.stringify(summary))
    await page.waitForFunction(()=>world.getObjectByName('buildings')?.count>0 &&
      world.getObjectByName('neighborhood').children.some(o=>o.userData.district))
    const buildings = await page.evaluate(()=>{
      const mesh = world.getObjectByName('buildings')
      return {count:mesh.count,transparent:mesh.material.transparent,depthWrite:mesh.material.depthWrite,
        shadows:world.getObjectByName('building-shadows').count}
    })
    console.log(category,'buildings',JSON.stringify(buildings))
    assert.ok(buildings.count>=previousCounts[category]*1.8)
    assert.equal(buildings.transparent,true)
    assert.equal(buildings.shadows,buildings.count)
    assert.equal(buildings.depthWrite,false)
    const crests=summary.surfaces.filter(([id])=>/^s_semi_.._[ab]$/.test(id))
    assert.equal(crests.length,category==='TURBINE'?8:0)
    assert.ok(crests.every(([,count,parts])=>count===27 && parts.filter(p=>p==='parapet').length===2))
    assert.ok(summary.surfaces.filter(s=>!crests.includes(s)).every(([,count,parts])=>count>=53 && parts.includes('corner-curb')))
    await page.locator('canvas').first().screenshot({path:fileURLToPath(new URL(category+'.png',dir))})
    if(category==='CLOVERLEAF'){
      await page.keyboard.press('F7')
      await page.locator('canvas').first().screenshot({path:fileURLToPath(new URL('ground.png',dir))})
      await page.evaluate(()=>{
        viewCamera.position.set(87,19,136)
        viewCamera.lookAt(12,2,45)
      })
      await page.locator('canvas').first().screenshot({path:fileURLToPath(new URL('street.png',dir))})
      await page.keyboard.press('F7')
      assert.ok(summary.surfaces.every(([,count,parts])=>count===328 && parts.includes('corner-edge')))
      const trace = await page.evaluate(async ()=>{
        const {getSimulationWorker} = await import('/src/workers/index.ts')
        const {DEFAULT_IDM,DEFAULT_MOBIL,MAX_VEHICLES,VEHICLE_BUFFER_STRIDE:stride,VEHICLE_BUFFER_OFFSETS:s} =
          await import('/src/types/simulation.ts')
        const worker = getSimulationWorker()
        const od = {pairs:[{fromNodeId:'n_n',toNodeId:'n_e',volumePerHour:0}]}
        const mix = {ratios:[{type:'CAR',ratio:1}]}
        const {topology,rules:input} = JSON.parse(JSON.stringify(rules.simulationInput(od,mix)))
        const laneIndex = topology.lanes.findIndex(l=>l.id==='s_n_rn:lane:0')
        await worker.init(topology,input,od,DEFAULT_IDM,DEFAULT_MOBIL,mix,new ArrayBuffer(MAX_VEHICLES*stride*4),
          1972,[{laneIndex,type:'CAR',speed:10,progress:.6,toNodeId:'n_e'}])
        await worker.start()
        const lanes = new Set()
        let guided=0, completed=0
        for(let i=0;i<800;i++){
          const f = await worker.tick(.1)
          if(!f.vehicleCount){completed=f.stats.completedVehicles;break}
          const v = f.vehicleData
          lanes.add(topology.lanes[v[s.laneIndex]].id)
          guided += v[s.guided]
        }
        await worker.reset()
        return {lanes:[...lanes],guided,completed}
      })
      console.log('ramp trace', trace)
      assert.deepEqual(trace.lanes,['s_n_rn:lane:0','s_direct_ne:lane:0','s_e_re:lane:1'])
      assert.equal(trace.completed,1)
      assert.ok(trace.guided>0)
      await page.evaluate(()=>{
        const n=road.nodes.get('n_rn')
        viewCamera.position.set(n.position.x,68,n.position.y+20)
        viewCamera.lookAt(n.position.x,0,n.position.y)
      })
      await page.waitForTimeout(100)
      await page.locator('canvas').first().screenshot({path:fileURLToPath(new URL('ramp.png',dir))})
    }
    if(category==='BASIC_INTERSECTION'){
      // 同一条进口的相同初始位置，唯一差异为 OD。观察停止与进入导向曲线时的实际相位。
      const released = await page.evaluate(async ()=>{
        const {getSimulationWorker} = await import('/src/workers/index.ts')
        const {DEFAULT_IDM,DEFAULT_MOBIL,MAX_VEHICLES,VEHICLE_BUFFER_STRIDE:stride,VEHICLE_BUFFER_OFFSETS:s} =
          await import('/src/types/simulation.ts')
        const worker = getSimulationWorker(), result = []
        const mix = {ratios:[{type:'CAR',ratio:1}]}
        // U14 两条正交轴的直右相位分别用作本进口的绿灯和红灯。
        for (const [turn,initial] of [['STRAIGHT',0],['LEFT',0],['RIGHT',0],['STRAIGHT',2],['RIGHT',2]]) {
          const {topology,rules:input} = JSON.parse(JSON.stringify(rules.simulationInput(sim.odMatrix,mix)))
          const light = input.ruleSets.find(r=>r.trafficLight).trafficLight
          light.currentStepIndex=initial
          const laneIndex = topology.lanes.findIndex(l=>l.id===light.steps[0].greenLanes[0])
          const seg = topology.segments.find(r=>r.id===topology.lanes[laneIndex].segmentId)
          const {turnAt} = await import('/src/services/laneMovements.ts')
          const toNodeId = topology.segments.find(r=>turnAt('n1',seg,r)===turn).endNodeId
          const od = {pairs:[{fromNodeId:seg.endNodeId,toNodeId,volumePerHour:0}]}
          await worker.init(topology,input,od,DEFAULT_IDM,DEFAULT_MOBIL,mix,new ArrayBuffer(MAX_VEHICLES*stride*4),
            1972,[{laneIndex,reverse:true,type:'CAR',speed:6,progress:.6,toNodeId}])
          await worker.start()
          let stopped = false
          for(let i=0;i<450;i++){
            const f = await worker.tick(.1)
            if(!f.vehicleCount) throw Error('missing vehicle')
            if(f.vehicleData[s.speed]<.1 && f.signals[0].stepIndex===initial) stopped = true
            if(f.vehicleData[s.guided]){
              const frame = f.signals[0]
              result.push([turn,initial,stopped,frame.stepIndex,frame.phase])
              break
            }
          }
          await worker.reset()
        }
        return result
      })
      console.log('U14 signal movement',released)
      assert.deepEqual(released,[
        ['STRAIGHT',0,false,0,'GREEN'],['LEFT',0,true,1,'GREEN'],['RIGHT',0,false,0,'GREEN'],
        ['STRAIGHT',2,true,0,'GREEN'],['RIGHT',2,false,2,'GREEN'],
      ])
      const order = await page.evaluate(async()=>{
        const {getSimulationWorker} = await import('/src/workers/index.ts')
        const {DEFAULT_IDM,DEFAULT_MOBIL,MAX_VEHICLES,VEHICLE_BUFFER_STRIDE:stride,VEHICLE_BUFFER_OFFSETS:s} =
          await import('/src/types/simulation.ts')
        const {turnAt} = await import('/src/services/laneMovements.ts')
        const mix = {ratios:[{type:'CAR',ratio:1}]}
        const {topology,rules:input} = JSON.parse(JSON.stringify(rules.simulationInput(sim.odMatrix,mix)))
        const light=input.ruleSets.find(r=>r.trafficLight).trafficLight
        const index=id=>topology.lanes.findIndex(l=>l.id===id)
        const arm=i=>topology.segments.find(r=>r.id===topology.lanes[i].segmentId)
        const right=index(light.steps[2].greenLanes[0])
        const exit=topology.segments.find(r=>turnAt('n1',arm(right),r)==='RIGHT')
        const through=light.steps[0].greenLanes.map(index).find(i=>turnAt('n1',arm(i),exit)==='STRAIGHT')
        const od = {pairs:[{fromNodeId:arm(right).endNodeId,toNodeId:exit.endNodeId,volumePerHour:0}]}
        const worker=getSimulationWorker()
        await worker.init(topology,input,od,DEFAULT_IDM,DEFAULT_MOBIL,mix,new ArrayBuffer(MAX_VEHICLES*stride*4),
          1972,[right,through].map(laneIndex=>({laneIndex,reverse:true,type:'CAR',speed:6,progress:.8,toNodeId:exit.endNodeId})))
        await worker.start()
        const entered=[]
        for(let i=0;i<140;i++) {
          const f=await worker.tick(.1)
          for(const k of [0,1]) if(f.vehicleData[k*stride+s.guided] && !entered.includes(k)) entered.push(k)
          if(entered.length===2) break
        }
        await worker.reset()
        return entered
      })
      assert.deepEqual(order,[1,0],'同一出口应让绿灯直行车先进入')
      await page.evaluate(()=>{
        viewCamera.position.set(92,64,116)
        viewCamera.lookAt(0,0,0)
      })
      await page.waitForTimeout(120)
      assert.ok(await page.evaluate(()=>world.getObjectByName('neighborhood').children.some(o=>o.visible && o.userData.district)))
      await page.locator('canvas').first().screenshot({path:fileURLToPath(new URL('blocks.png',dir))})
      await page.getByLabel('街区背景').uncheck()
      await page.waitForFunction(()=>!world.getObjectByName('neighborhood'))
      await page.getByLabel('街区背景').check()
      await page.waitForFunction(count=>world.getObjectByName('buildings')?.count===count,buildings.count)
      await page.evaluate(()=>{
        sim.setODMatrix({pairs:['n','s','e','w'].map((d,i)=>({
          fromNodeId:'n_ext_'+d,toNodeId:'n_ext_'+['s','n','w','e'][i],volumePerHour:2500,
        }))})
        sim.setVehicleMix({ratios:[{type:'CAR',ratio:1}]})
        sim.setTimeScale(8)
        viewCamera.position.set(7,16,31)
        viewCamera.lookAt(0,1,4)
      })
      const controls = page.locator('.controls .ctrl-btn')
      await controls.first().click()
      await page.waitForFunction(()=>sim.currentTime>21 && world.getObjectByName('body-CAR').count>=4)
      await controls.nth(1).click()
      await page.waitForFunction(()=>sim.state==='PAUSED')
      const lamps = await page.evaluate(()=>{
        const heads = world.getObjectByName('signal-lenses').userData.heads
        const [frame] = sim.signals.values(), [light] = rules.trafficLights.values()
        const {greenLanes:lanes,movement} = light.steps[frame.stepIndex]
        if (movement!=='LEFT' || frame.phase!=='GREEN') throw Error(JSON.stringify(frame))
        return [new Set(heads.map(h=>h.arm)).size,heads.filter(h=>h.left).length,
          heads.filter(h=>!h.left).length,heads.every(h=>h.active===(lanes.includes(h.laneId) && h.left?2:0))]
      })
      assert.deepEqual(lamps,[4,4,4,true])
      await page.locator('canvas').first().screenshot({path:fileURLToPath(new URL('traffic.png',dir))})
      await controls.nth(2).click()
    }
    assert.equal(summary.sources,4)
    assert.ok(summary.min>=2)
    assert.deepEqual(errors,[])
  }
}
