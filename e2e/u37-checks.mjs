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
  await click(-12,4.5)
  await click(4.5,-12)
  await key('Escape')
  assert.deepEqual(await inspect(),automatic)
  await click(-12,4.5)
  await click(4.5,-12)
  await click(4.5,4.5)
  const painted=await inspect()
  assert.equal(painted.lines.length,1)
  assert.equal(painted.lines[0].type,'DASHED_WHITE')
  assert.ok(painted.lines[0].control && painted.custom>0)
  await choose('直行线开关')
  await click(0,0)
  const hidden=await inspect()
  assert.deepEqual(hidden,{...painted,hidden:true,guides:0,dividers:0})
  return {choose,inspect,automatic,painted,hidden}
}
