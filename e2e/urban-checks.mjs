import assert from 'node:assert/strict'
import {readFile, mkdir} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'

export async function checkUrban(t, openEditor) {
  const {page,errors} = await openEditor(t,true,true)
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
      for (const from of graph.defaultStarts.keys()) for (const to of graph.defaultStarts.keys()) {
        if (from===to) continue
        const path = graph.plan(from,to,'CAR',()=>true,()=>0)
        if(typeof path==='string' || graph.lanes.get(path.at(-1).laneId).endNodeId!==to) {
          throw Error('unreachable '+from+' -> '+to)
        }
      }
      for(const seg of road.segments.values()) {
        if(seg.profile.lanes.length!==2) continue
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
      return {sources:graph.defaultStarts.size,min:Math.min(...paths),links:rules.laneConnectors.size,
        surfaces:junctions.map(o=>[o.userData.nodeId,o.geometry.attributes.position.count,o.children.map(c=>c.name)]),
        steps:[...rules.trafficLights.values()].map(l=>l.steps.length)}
    })
    console.log(category,JSON.stringify(summary))
    await page.waitForFunction(()=>world.getObjectByName('buildings')?.count>0 &&
      world.getObjectByName('neighborhood').children.some(o=>o.userData.district))
    assert.ok(summary.surfaces.every(([,count,parts])=>count>=53 && parts.includes('corner-curb')))
    await page.locator('canvas').first().screenshot({path:fileURLToPath(new URL(category+'.png',dir))})
    if(category==='CLOVERLEAF'){
      assert.ok(summary.surfaces.every(([,count,parts])=>count===79 && parts.includes('corner-edge')))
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
      await page.getByLabel('街区背景').uncheck()
      await page.waitForFunction(()=>!world.getObjectByName('neighborhood'))
      await page.getByLabel('街区背景').check()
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
      await page.waitForFunction(()=>sim.currentTime>19 && world.getObjectByName('body-CAR').count>=4)
      await controls.nth(1).click()
      await page.waitForFunction(()=>sim.state==='PAUSED')
      const lamps = await page.evaluate(()=>{
        const heads = world.getObjectByName('signal-lenses').userData.heads
        const [frame] = sim.signals.values(), [light] = rules.trafficLights.values()
        const lanes = light.steps[frame.stepIndex].greenLanes
        return [new Set(heads.map(h=>h.arm)).size,heads.filter(h=>h.left).length,
          heads.filter(h=>!h.left).length,heads.every(h=>h.active===(lanes.includes(h.laneId)?2:0))]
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
