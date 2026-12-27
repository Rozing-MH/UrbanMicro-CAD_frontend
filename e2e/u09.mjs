import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runProjectTest } from './project-browser.mjs'
import { init, ddl } from '../../Backend/scripts/schema.mjs'

async function inspect(count) {
  const { buildRoutes } = await import('/src/services/simulationRoutes.ts')
  const { junctionLayout } = await import('/src/services/junctionGeometry.ts')
  const { topology, rules:input } = rules.simulationInput(sim.odMatrix,sim.vehicleMix)
  const graph = buildRoutes(topology,input)
  const {flightSampler}=await import('/src/services/flightLineService.ts')
  const flights=flightSampler(topology,graph)
  const { validateRules,createValidationContext } = await import('/src/services/ruleValidation.ts')
  const {issues}=validateRules(createValidationContext())
  if(issues.length) throw Error('template rules: '+JSON.stringify(issues.slice(0,3)))
  const junctions = world.children.filter(o=>o.userData.isIntersection)
  let tapers=0, paths=0, elevated=0, rampCuts=0, maxGrade=0
  const piers=[]
  for(const s of road.segments.values()) {
    if(s.profile.lanes.length!==1) {
      if(s.profile.lanes.length!==count) throw Error('wrong width '+s.id)
      continue
    }
    const parts = world.getObjectByName('section:'+s.id).children.map(o=>o.name)
    if(parts.filter(p=>p==='parapet').length!==2 || !parts.includes('deck')) throw Error('missing ramp edges '+s.id)
    piers.push(parts.filter(p=>p==='pier').length)
  }
  for(const n of road.nodes.values()){
    const layout = junctionLayout(n,road.segments)
    if(!layout) continue
    const surface=junctions.find(o=>o.userData.nodeId===n.id)
    const divider=surface?.getObjectByName('lane-divider')
    if(layout.transition) {
      tapers++
      const {entry,through,branches}=layout.transition
      for(const mesh of [surface,surface.getObjectByName('corner-edge')]){
        const pos=mesh.geometry.attributes.position
        const z=n.elevation+(mesh===surface?0:.035)
        for(let i=0;i<pos.count;i++) if(Math.abs(pos.getY(i)-z)>.001) throw Error('fork height '+n.id)
      }
      for(const arm of branches){
        const pos=world.children.find(o=>o.userData.segmentId===arm.id && !o.userData.isRoadMarking)
          .geometry.attributes.position
        const step=arm.start?2:-2, first=arm.start?0:pos.count-2
        const lane=[...graph.lanes.values()].find(l=>topology.lanes[l.bufferIndex].segmentId===arm.id)
        const sign=Math.sign(pos.getY(arm.start?pos.count-2:0)-n.elevation)
        const x=i=>(pos.getX(i)+pos.getX(i+1))/2
        const y=i=>(pos.getZ(i)+pos.getZ(i+1))/2
        let grade=0, arc=arm.section.arc
        for(let k=first;k>=0 && k<pos.count;k+=step){
          const z=pos.getY(k)
          if(Math.abs(pos.getY(k+1)-z)>.001) throw Error('banked ramp '+arm.id)
          if(k===first){
            if(Math.abs(z-n.elevation)>.001) throw Error('ramp step '+arm.id)
            continue
          }
          const prev=k-step
          const span=Math.hypot(x(k)-x(prev),y(k)-y(prev))
          const slope=sign*(z-pos.getY(prev))/span
          if(!(slope>=-.001 && Math.abs(slope-grade)<.01)) throw Error('ramp kink '+arm.id+' '+slope)
          arc+=arm.start?span:-span
          const progress=lane.reverse?1-arc/lane.length:arc/lane.length
          const sample=flights.record({currentLaneId:lane.id,progress,lateralOffset:0},undefined,false)
          if(Math.abs(sample.z-z)>.001) throw Error('ramp trace '+arm.id)
          grade=slope
          maxGrade=Math.max(maxGrade,slope)
        }
        rampCuts++
      }
      const a=entry.section, b=through.section, length=Math.hypot(b.x-a.x,b.y-a.y)
      const p=divider?.geometry.attributes.position
      const offsets=new Set()
      for(let k=0;k<(p?.count??0);k++){
        const d=((p.getZ(k)-a.y)*(b.x-a.x)-(p.getX(k)-a.x)*(b.y-a.y))/length
        offsets.add(Math.round((d-Math.sign(d))/3.5))
        if(Math.abs(p.getY(k)-a.z-.035)>.001) throw Error('divider height '+n.id)
      }
      if(offsets.size!==count-2 || offsets.has(0)) throw Error('divider count '+n.id+' '+[...offsets])
    }
    if(n.id==='n1' && count>2 && !divider) throw Error('missing crossing guides')
    if(n.elevation<=0) continue
    elevated++
    const rails = surface.children.filter(c=>c.name==='parapet')
    if(rails.length!==layout.arms.length) throw Error('missing rails '+n.id)
    for(const [i,rail] of rails.entries()){
      const p=rail.geometry.attributes.position
      for(const [j,k] of [[3*i+1,0],[(3*i+3)%layout.vertices.length,7]]){
        const v=layout.vertices[j]
        if(Math.hypot(v.x-p.getX(k),v.y-p.getZ(k))>.001 ||
          Math.abs(layout.arms[Math.floor(j/3)].section.z-p.getY(k))>.001) throw Error('rail gap '+n.id)
      }
    }
  }
  for(const from of graph.defaultStarts.keys()) for(const to of graph.defaultStarts.keys()){
    if(from===to) continue
    const path=graph.plan(from,to,'CAR',()=>true,()=>0)
    if(typeof path==='string') throw Error(from+' to '+to+': '+path)
    paths++
  }
  return {paths,tapers,elevated,piers,rampCuts,maxGrade}
}

// 按切口裁过的路段检查整幅投影。半米一站，半幅外再计两道护栏和半站的采样余量。
async function turbineClearance() {
  const {junctionLayout,clippedSections}=await import('/src/services/junctionGeometry.ts')
  const {cutAt}=await import('/src/services/roadElevation.ts')
  const {distance,projectArcOnPolyline}=await import('/src/services/polylineGeometry.ts')
  const cuts=new Map([...road.nodes.values()].map(n=>[n.id,junctionLayout(n,road.segments)]).filter(([,l])=>l))
  const spans=[...road.segments.values()].map(s=>{
    const rows=clippedSections(s,cuts)
    return {id:s.id,rows,width:s.profile.totalWidth/2,length:rows.at(-1).arc}
  })
  let min=Infinity, pairs=0
  for (const [i,a] of spans.entries()) for (const b of spans.slice(i+1)) {
    if(![a,b].some(s=>s.id.startsWith('s_semi_'))) continue
    let crosses=false
    for(let m=0;m<=Math.ceil(a.length*2);m++){
      const p=cutAt(a.rows,Math.min(a.length,m/2))
      const q=cutAt(b.rows,projectArcOnPolyline(p,b.rows))
      if(distance(p,q)>a.width+b.width+.73) continue
      const gap=Math.abs(p.z-q.z)
      if(gap<5.99) throw Error('clearance '+a.id+' '+b.id+' '+gap)
      min=Math.min(min,gap)
      crosses=true
    }
    if(crosses) pairs++
  }
  return {min,pairs}
}

async function runFlow() {
  const {getSimulationWorker} = await import('/src/workers/index.ts')
  const {DEFAULT_IDM,DEFAULT_MOBIL,MAX_VEHICLES,VEHICLE_BUFFER_STRIDE:stride,VEHICLE_BUFFER_OFFSETS:s} =
    await import('/src/types/simulation.ts')
  const worker=getSimulationWorker()
  const od=JSON.parse(JSON.stringify(sim.odMatrix))
  const mix={ratios:[{type:'CAR',ratio:1}]}
  const {topology,rules:input}=JSON.parse(JSON.stringify(rules.simulationInput(od,mix)))
  await worker.init(topology,input,od,DEFAULT_IDM,DEFAULT_MOBIL,mix,new ArrayBuffer(MAX_VEHICLES*stride*4),1972)
  await worker.start()
  const seen=new Set()
  let completed=0
  for(let i=0;i<750;i++){
    const f=await worker.tick(.1)
    for(let j=0;j<f.vehicleCount;j++) seen.add(topology.lanes[f.vehicleData[j*stride+s.laneIndex]].segmentId)
    completed=f.stats.completedVehicles
  }
  await worker.reset()
  return {seen:[...seen],completed}
}

await runProjectTest(async(page,base,sql)=>{
  sql(init.slice(ddl.length))
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(10000)
  await page.goto(base+'login')
  await page.locator('.tab').last().click()
  await page.locator('input[type=text]').fill('manual_flow')
  await page.locator('input[type=email]').fill('flow@example.invalid')
  await page.locator('input[type=password]').fill(crypto.randomUUID())
  await page.locator('.submit-btn').click()
  await page.getByText('+ 新建项目').click()
  await page.getByPlaceholder('例：东城区改造方案').fill('U09-U12')
  await page.locator('.confirm-btn').click()
  await page.waitForFunction(()=>window.point && projectStore.currentProject)
  for(const n of [2,4,6]){
    await page.getByTitle('横断面模板').click()
    await page.getByText(n===2 ? '默认双车道' : '双向'+n+'车道 · 普通干道').click()
    for(const [name,expected] of [['苜蓿叶立交',8],['菱形立交',2],['涡轮立交',8],['标准十字路口',0]]) {
      await page.evaluate(()=>{ window.oldSegments=road.segments })
      await page.getByTitle('项目资源').click()
      await page.getByLabel('样例主线车道数').selectOption(String(n))
      page.once('dialog',d=>d.accept())
      await page.locator('.asset-load-btn').filter({hasText:name}).click()
      await page.waitForFunction(()=>road.segments!==window.oldSegments && projectStore.isDirty && road.segments.size && [...road.segments.values()].every(s=>s.meshData))
      const result=await page.evaluate(inspect,n)
      console.log(name,n,result)
      if(name==='涡轮立交'){
        const clearance=await page.evaluate(turbineClearance)
        console.log('U13',n,clearance)
        assert.equal(clearance.min,6)
        assert.equal(clearance.pairs,12)
      }
      assert.equal(result.paths,12)
      assert.equal(result.tapers,expected)
      assert.equal(result.rampCuts,2*expected)
      assert.ok(result.maxGrade<=.08,'template ramp grade '+result.maxGrade)
      if(expected) assert.ok(result.elevated && result.piers.every(x=>x>0))
      await page.getByTitle('仿真参数').click()
      assert.equal(await page.locator('.flow nav button').count(),4)
      const entrance=page.getByLabel('入口合计')
      await entrance.fill('600')
      await entrance.blur()
      await page.waitForFunction(()=>sim.odMatrix.pairs.filter(p=>p.volumePerHour===200).length===3)
      page.once('dialog',d=>d.accept())
      await page.getByText('全部归零',{exact:true}).click()
      await page.getByRole('button',{name:'北口',exact:true}).click()
      const volume=page.getByLabel('到南口')
      assert.equal(await volume.inputValue(),'0')
      if(n===6 && !expected) assert.deepEqual(await page.evaluate(runFlow),{seen:[],completed:0})
      await volume.fill('900')
      await volume.blur()
      await page.locator('.flow header').click()
      await page.keyboard.press('Control+z')
      await page.waitForFunction(()=>sim.odMatrix.pairs.every(p=>p.volumePerHour===0))
      await page.keyboard.press('Control+y')
      await page.waitForFunction(()=>sim.odMatrix.pairs.some(p=>p.volumePerHour===900))
      if(n===6){
        await page.screenshot({path:fileURLToPath(new URL('./.cache/u09/'+name+'.png',import.meta.url))})
        if(name==='涡轮立交'){
          await page.getByLabel('街区背景').uncheck()
          await page.evaluate(()=>new Promise(resolve=>{
            const old=world.onAfterRender
            world.onAfterRender=function(renderer,scene,camera){
              world.onAfterRender=old
              camera.position.set(81,55,93)
              camera.lookAt(0,7,0)
              resolve()
            }
          }))
          await page.waitForTimeout(150)
          await page.locator('canvas').first().screenshot({path:fileURLToPath(new URL('./.cache/u09/turbine.png',import.meta.url))})
          await page.getByLabel('街区背景').check()
        }
        if(name==='苜蓿叶立交'){
          await page.getByLabel('街区背景').uncheck()
          await page.evaluate(()=>new Promise(resolve=>{
            const old=world.onAfterRender
            world.onAfterRender=function(renderer,scene,camera){
              world.onAfterRender=old
              camera.position.set(56,8.5,16.55)
              camera.lookAt(30,6,14.65)
              resolve()
            }
          }))
          await page.waitForTimeout(150)
          await page.locator('canvas').first().screenshot({path:fileURLToPath(new URL('./.cache/u09/ramp-grade.png',import.meta.url))})
          await page.evaluate(()=>new Promise(resolve=>{
            const old=world.onAfterRender
            world.onAfterRender=function(renderer,scene,camera){
              world.onAfterRender=old
              const {x,y}=road.nodes.get('n_re').position
              camera.position.set(x-66,17,y+42)
              camera.lookAt(x-8,5,y)
              resolve()
            }
          }))
          await page.waitForTimeout(150)
          await page.locator('canvas').first().screenshot({path:fileURLToPath(new URL('./.cache/u09/bridge.png',import.meta.url))})
          await page.getByLabel('街区背景').check()
          await page.keyboard.press('l')
          await page.evaluate(()=>new Promise(resolve=>{
            const old=world.onAfterRender
            world.onAfterRender=function(renderer,scene,camera){
              world.onAfterRender=old
              const {x,y}=road.nodes.get('n_re').position
              camera.position.set(x+30,68,y+44)
              camera.lookAt(x,6,y)
              resolve()
            }
          }))
          await page.waitForTimeout(150)
          await page.locator('canvas').first().screenshot({path:fileURLToPath(new URL('./.cache/u09/dividers.png',import.meta.url))})
          await page.keyboard.press('v')
        }
        if(!expected){
          const trace=await page.evaluate(runFlow)
          console.log('north to south',trace)
          assert.ok(trace.completed>0)
          const axis=await page.evaluate(()=>[...road.segments.values()]
            .filter(s=>/^n_ext_[ns]$/.test(s.endNodeId)).map(s=>s.id))
          assert.deepEqual(trace.seen.sort(),axis.sort())
        }
      }
      const before=await page.evaluate(()=>readScene())
      await page.evaluate(async()=>{await projectStore.saveProject();await projectStore.loadProject(projectStore.currentProject.id)})
      await page.waitForFunction(()=>!projectStore.isDirty && [...road.segments.values()].every(s=>s.meshData))
      const after=await page.evaluate(()=>readScene())
      if(expected) assert.deepEqual(await page.evaluate(inspect,n),result)
      assert.deepEqual(after.topologyData,before.topologyData)
      assert.deepEqual(after.ruleData,before.ruleData)
      page.once('dialog',d=>d.accept())
      await page.getByText('恢复随机',{exact:true}).click()
      await page.waitForFunction(()=>sim.odMatrix.pairs.length===0)
      assert.deepEqual(errors,[])
    }
  }
  console.log('U09-U12 OK')
})
