import assert from 'node:assert/strict'
import { network } from './s02-checks.mjs'
import { corridor } from './s04-checks.mjs'

const button = (page,title) => page.getByTitle(title,{exact:true}).click()
const lines = page => page.evaluate(()=> (world.getObjectByName('flightLines')?.children ?? []).map(line=>{
  const {vehicleId:id,vehicleType:type,headIndex:i} = line.userData
  const pos = line.geometry.getAttribute('position')
  const point = k => [pos.getX(k),pos.getZ(k),pos.getY(k)-1.8].map(x=>+x.toFixed(4))
  const end = line.geometry.drawRange.count-1
  return {id,type,first:point(0),head:point(i),last:point(end),i,end,time:line.material.uniforms.time.value,
    color:line.material.uniforms.tint.value.getHexString()}
}).sort((a,b)=>Number(a.id.slice(2))-Number(b.id.slice(2))))
const overlays = page => page.evaluate(()=>Object.fromEntries(world.children.filter(m=>m.name==='heatmap')
  .map(m=>[m.userData.segmentId,m.material.color.getHexString()])))

export async function checkSignalViews(page,click,advance) {
  const shaders = []
  page.on('console',msg=>{if (/Shader Error|INVALID_OPERATION/.test(msg.text())) shaders.push(msg.text())})
  assert.deepEqual(await overlays(page),{})
  await advance(6)
  await button(page,'暂停仿真')
  await page.waitForFunction(()=>sim.state==='PAUSED')
  await button(page,'流量热力图')
  await button(page,'OD 轨迹飞线')
  await click(-15,0)
  const [a,b] = await page.evaluate(()=>[...road.segments.keys()])
  const legend = page.locator('.viewport-legend')
  const table = page.locator('.lane-metric-table')
  assert.deepEqual(await table.locator('tbody tr').allInnerTexts(),[
    '1\t7.6\t720\t26.1\t0/0\t0.40\t0.0\tA',
    '2\t—\t0\t0.0\t0/0\t0.00\t—\t—'
  ])
  assert.match(await legend.innerText(),/6.0 s · 所选路段/)
  const [track] = await lines(page)
  assert.equal(track.time,6)
  assert.equal(track.i,60)
  assert.deepEqual(track.first.slice(0,2),[-30,1.75])
  assert.deepEqual(track.head.slice(0,2),[1.75,-23.0152])
  assert.deepEqual(track.last.slice(0,2),[1.75,-40])
  assert.equal(track.end,61)
  console.log('E02 turn',track)
  for (const [title,text,labels,inbound,outbound] of [
    ['流量热力图','流量 / 容量 · 路段',['0','0.5','≥1'],'7cc94a','2ecc71'],
    ['速度热力图','平均速度 (m/s)',['0','10','≥20'],'efa71a','e8c413'],
    ['拥堵热力图','拥堵 · 单道最高流容比',['0','0.5','≥1'],'cac623','2ecc71'],
    ['延误热力图','信控延误 (秒/车)',['0','40','≥80'],'2ecc71'],
    ['服务水平评级','进口 LOS · 路口徽章',['A','B','C','D','E','F'],'2ecc71'],
  ]) {
    await button(page,title)
    assert.equal(await page.locator('.legend-title').innerText(),text)
    assert.deepEqual(await legend.locator('.legend-labels span,.los-cell').allInnerTexts(),labels)
    assert.match(await legend.innerText(),/0–5 s/)
    assert.deepEqual(await overlays(page),outbound ? {[a]:inbound,[b]:outbound} : {[a]:inbound})
    // 在画布完成绘制后直接取入口路面像素，避开中心线、车道线及车身。
    const pixel = await page.evaluate(()=>new Promise(resolve=>{
      world.onAfterRender = renderer=>{
        world.onAfterRender = ()=>{}
        const gl = renderer.getContext(), rect = renderer.domElement.getBoundingClientRect()
        const [x,y] = project(-16,-1.75)
        const rgba = new Uint8Array(4)
        gl.readPixels(Math.floor((x-rect.x)*gl.drawingBufferWidth/rect.width),
          Math.floor((rect.bottom-y)*gl.drawingBufferHeight/rect.height),1,1,gl.RGBA,gl.UNSIGNED_BYTE,rgba)
        resolve([...rgba].slice(0,3))
      }
    }))
    const expected = Buffer.from(inbound,'hex')
    assert.ok(pixel.every((c,i)=>Math.abs(c-expected[i])<=1),title+' pixel '+pixel+' expected '+inbound)
    assert.deepEqual(await lines(page),[track])
  }
  assert.deepEqual(await page.evaluate(()=>badges()),['A'])
  await page.getByText('查看全部路段（含匝道）',{exact:true}).click()
  assert.match(await legend.innerText(),/速度比/)
  assert.deepEqual(await page.evaluate(()=>badges()),[])
  assert.deepEqual(Object.keys(await overlays(page)).sort(),[a,b].sort())
  await page.getByText('查看信控进口',{exact:true}).click()
  assert.deepEqual(await page.evaluate(()=>badges()),['A'])
  assert.deepEqual(await overlays(page),{[a]:'2ecc71'})
  await click(0,0)
  assert.match(await legend.innerText(),/所选节点/)
  assert.deepEqual(await lines(page),[track])
  const filter = page.getByLabel('飞线车型')
  await filter.selectOption('BUS')
  assert.deepEqual(await lines(page),[])
  await filter.selectOption('CAR')
  assert.deepEqual(await lines(page),[track])
  await button(page,'OD 轨迹飞线')
  assert.deepEqual(await lines(page),[])
  assert.deepEqual(await overlays(page),{[a]:'2ecc71'})
  await button(page,'OD 轨迹飞线')
  await button(page,'开始仿真')
  await page.waitForFunction(()=>sim.state==='RUNNING')
  await advance(10)
  assert.deepEqual(await overlays(page),{})
  assert.deepEqual(await lines(page),[])
  assert.deepEqual(await page.evaluate(()=>badges()),[])
  await button(page,'重置仿真')
  await page.waitForFunction(()=>sim.state==='IDLE')
  assert.equal(await legend.count(),0)
  assert.deepEqual(shaders,[])
}

export async function checkCorridorViews(page) {
  const input = corridor()
  await page.evaluate(async ({topology,rules:config,od})=>{
    for (const n of topology.nodes) Object.assign(n,{elevation:0,polygonVertices:[],controlMode:['b','c'].includes(n.id)?'TRAFFIC_LIGHT':'NONE'})
    topology.version = road.topologyVersion+1
    road.deserialize(topology)
    window.nowMs = 0
    performance.now = () => window.nowMs
    sim.setODMatrix(od)
    sim.setVehicleMix({ratios:[{type:'CAR',ratio:.85},{type:'TRUCK',ratio:.15}]})
    await sim.start(topology,config)
  },input)
  await button(page,'OD 轨迹飞线')
  await button(page,'拥堵热力图')
  await page.evaluate(()=>{window.nowMs=120000})
  await page.waitForFunction(()=>sim.currentTime===120)
  await button(page,'暂停仿真')
  await page.waitForFunction(()=>sim.state==='PAUSED')
  const all = await lines(page)
  console.log('E02 corridor',all.length,'tracks, first head',all[0]?.head,'last head',all.at(-1)?.head)
  assert.equal(all.length,19)
  assert.equal(await page.evaluate(()=>sim.vehicleCount),all.length)
  const slots = await page.evaluate(async ()=>{
    const {VEHICLE_BUFFER_STRIDE:stride,VEHICLE_BUFFER_OFFSETS:s} = await import('/src/types/simulation.ts')
    const data = sim.getVehicleView()
    return Array.from({length:sim.vehicleCount},(_,i)=>{
      const offset = i*stride, lane = data[offset+s.laneIndex]
      const x = data[offset+s.guided] ? data[offset+s.headX]
        : [-90,0,60][lane]+data[offset+s.progress]*[90,60,90][lane]
      return [x,data[offset+s.typeIndex]===2?'TRUCK':'CAR']
    })
  })
  all.forEach((track,i)=>{
    assert.equal(track.id,'v_'+(7+i))
    assert.equal(track.time,120)
    assert.equal(track.first[0],-90)
    assert.equal(track.last[0],150)
    assert.ok(track.i>0 && track.end>track.i)
    assert.ok(Math.abs(track.head[0]-slots[i][0])<.0001)
    assert.equal(track.type,slots[i][1])
    assert.equal(track.color,track.type==='CAR'?'4fc3f7':'a5d6a7')
  })
  assert.deepEqual(await overlays(page),{west:'2ecc71',mid:'cac623',east:'2ecc71',s:'2ecc71',t:'2ecc71'})
  await button(page,'实时车数热力图')
  const counts = await page.evaluate(async()=>{
    const {VEHICLE_BUFFER_STRIDE:stride,VEHICLE_BUFFER_OFFSETS:s} = await import('/src/types/simulation.ts')
    const lanes=[...road.lanes.values()], counts={}
    for (let i=0;i<sim.vehicleCount;i++) {
      const id=lanes[sim.getVehicleView()[i*stride+s.laneIndex]].segmentId
      counts[id]=(counts[id]??0)+1
    }
    return counts
  })
  await page.waitForFunction(n=>document.querySelectorAll('.traffic-labels .count').length===n,Object.keys(counts).length)
  assert.deepEqual(await page.locator('.traffic-labels .count').evaluateAll(nodes=>
    Object.fromEntries(nodes.map(g=>[g.dataset.id,Number(g.textContent)]))),counts)
  assert.deepEqual(Object.keys(await overlays(page)).sort(),Object.keys(counts).sort())
  console.log('U40 vehicles per segment',counts)
  await button(page,'OD 轨迹飞线')
  await page.screenshot({path:'e2e/.cache/live.png'})
  await button(page,'OD 轨迹飞线')
  await button(page,'评估指标')
  const select = async id=>page.evaluate(id=>{road.clearSelection(); road.selectSegment(id)},id)
  await select('mid')
  const row = await page.locator('.lane-metric-table tbody tr').innerText()
  assert.match(row,/0\.4\t720\t.*0\.40\t72\.4\tE$/)
  await button(page,'服务水平评级')
  assert.deepEqual(await overlays(page),{mid:'e74c3c'})
  assert.deepEqual(await page.evaluate(()=>world.children.filter(o=>o.userData.losGrade)
    .map(o=>[o.userData.nodeId,o.userData.losGrade])),[['c','E']])
  const filter = page.getByLabel('飞线车型')
  await filter.selectOption('TRUCK')
  const trucks = all.filter(l=>l.type==='TRUCK')
  assert.equal(trucks.length,2)
  assert.deepEqual(await lines(page),trucks)
  await select('s')
  assert.deepEqual(await lines(page),[])
  await select('east')
  assert.deepEqual(await lines(page),trucks)
  await filter.selectOption('')
  assert.deepEqual(await lines(page),all)
  await page.evaluate(()=>{road.clearSelection(); road.selectNode('e')})
  assert.deepEqual(await lines(page),[])
  await page.evaluate(()=>road.selectNode('c'))
  assert.deepEqual(await lines(page),all)
  await button(page,'隐藏评估视图')
  assert.deepEqual(await overlays(page),{})
  assert.deepEqual(await lines(page),[])
  await button(page,'OD 轨迹飞线')
  assert.deepEqual(await lines(page),all)
  await button(page,'重置仿真')
  await page.waitForFunction(()=>sim.state==='IDLE')
  assert.deepEqual(await lines(page),[])
  assert.equal(await page.evaluate(()=>sim.flights.size),0)
}

export async function checkReverseFlight(page) {
  const n = network()
  n.node('a',0)
  n.node('b',100)
  n.road('bridge','a','b',{direction:'BOTH',speedLimit:36})
  const [segment] = n.topology.segments
  segment.elevation = {mode:'BRIDGE',startZ:0,endZ:10}
  segment.centerLine.splice(1,0,{x:30,y:0})
  n.topology.nodes.forEach((node,i)=>{node.elevation = i*10})
  const samples = await page.evaluate(async ({topology,rules})=>{
    const {getSimulationWorker} = await import('/src/workers/index.ts')
    const {DEFAULT_IDM,DEFAULT_MOBIL,DEFAULT_VEHICLE_MIX,MAX_VEHICLES,VEHICLE_BUFFER_STRIDE:stride}
      = await import('/src/types/simulation.ts')
    const worker = getSimulationWorker()
    const od = {pairs:[{fromNodeId:'b',toNodeId:'a',volumePerHour:0}]}
    await worker.init(topology,rules,od,DEFAULT_IDM,DEFAULT_MOBIL,DEFAULT_VEHICLE_MIX,
      new ArrayBuffer(MAX_VEHICLES*stride*4),1972,[{type:'BUS',laneIndex:0,progress:.1,speed:10,reverse:true}])
    await worker.start()
    const first = await worker.tick(.1,20)
    const next = await worker.tick(.1,20)
    await worker.reset()
    return [first.flights[0],next.flights[0]]
  },{topology:n.topology,rules:n.rules})
  const [a,b] = samples
  assert.equal(a.type,'BUS')
  assert.equal(a.samples.length,21)
  assert.equal(b.samples.length,20)
  assert.equal(b.plan,undefined)
  assert.deepEqual(a.plan.segments,['bridge'])
  assert.equal(a.plan.points.length,2)
  for (const [i,p] of a.plan.points.entries()) {
    assert.ok(Math.abs(p.x-[30,0][i])<1e-6 && Math.abs(p.z-p.x/10)<1e-6)
  }
  for (const [i,p] of [...a.samples,...b.samples].entries()) {
    assert.ok(Math.abs(p.x-(90-i))<1e-6 && Math.abs(p.z-p.x/10)<1e-6)
  }
}
