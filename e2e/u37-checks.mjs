import assert from 'node:assert/strict'

export async function paintTurn(page,{key,click},ready) {
  if (await page.evaluate(()=>editor.activeTool!=='ROAD_DRAW')) await key('d')
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('main-4lane'))
  await click(-70,0)
  await click(70,0)
  await ready(1)
  await click(0,-50)
  await click(0,50)
  await ready(4)
  await key('r')
  const tool=page.getByRole('group',{name:'标线画笔'})
  const choose=name=>tool.getByRole('button',{name,exact:true}).click()
  const inspect=()=>page.evaluate(()=>{
    const node=[...road.nodes.values()].find(n=>n.connectedSegmentIds.length===4)
    const surface=world.children.find(o=>o.userData.isIntersection && o.userData.nodeId===node.id)
    const count=name=>surface.getObjectByName(name)?.geometry.attributes.position.count ?? 0
    return {lines:node.junctionLines ?? [],hidden:!!node.hideStraightGuides,
      guides:count('guide'),dividers:count('lane-divider'),custom:count('junction-lines')}
  })
  await choose('路口')
  const automatic=await inspect()
  assert.ok(automatic.guides && automatic.dividers)
  await click(-16,4.9)
  await key('Escape')
  assert.deepEqual(await inspect(),automatic)
  await click(-16,4.9)
  await click(4.1,-12)
  const painted=await inspect()
  assert.equal(painted.lines.length,1)
  assert.equal(painted.lines[0].type,'DASHED_WHITE')
  const {start,end,control,control2}=painted.lines[0]
  assert.ok(control && control2 && painted.custom>0)
  assert.deepEqual(start,{x:-13,y:4.5})
  assert.deepEqual(end,{x:4.5,y:-13})
  assert.equal(control.y,start.y)
  assert.equal(control2.x,end.x)
  await choose('直行线开关')
  await click(0,0)
  const hidden=await inspect()
  assert.deepEqual(hidden,{...painted,hidden:true,guides:0,dividers:0})
  return {choose,inspect,automatic,painted,hidden}
}
