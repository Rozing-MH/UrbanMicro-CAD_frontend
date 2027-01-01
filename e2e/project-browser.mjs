import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { withP01Backend } from '../../Backend/scripts/p01.mjs'

// Use the real app, history router and HTTP client. Only expose test observations in Vite.
const observe = `
import {Scene,Vector3} from 'three'
import {useRoadNetworkStore} from '/src/stores/roadNetworkStore.ts'
import {useSimulationStore} from '/src/stores/simulationStore.ts'
import {useTrafficRuleStore} from '/src/stores/trafficRuleStore.ts'
import {useProjectStore} from '/src/stores/projectStore.ts'
import {useEditorStateStore} from '/src/stores/editorStateStore.ts'
import {readProjectFile} from '/src/domain/scene-serializer/project-file.ts'
import {SceneSerializer} from '/src/domain/scene-serializer/scene-serializer.ts'
Scene.prototype.onBeforeRender = function (_, scene, camera) {
  window.world = scene
  window.point = (x,y,z=0) => {
    const p = new Vector3(x,z,y).project(camera)
    const rect = document.querySelector('canvas').getBoundingClientRect()
    return [rect.x+(1+p.x)*rect.width/2, rect.y+(1-p.y)*rect.height/2]
  }
}
Object.assign(window, {road:useRoadNetworkStore(), sim:useSimulationStore(), rules:useTrafficRuleStore(),
  editor:useEditorStateStore(), projectStore:useProjectStore(), readScene:() => {
    const json = useProjectStore().exportToJson()
    readProjectFile(json,new SceneSerializer())
    return JSON.parse(json)
  }})
`

export function runProjectTest(exercise, port, backendOptions) {
  return withP01Backend(projectBrowser(exercise, port), backendOptions)
}

// A caller managing its own cluster can start a fresh browser for each app process.
export function projectBrowser(exercise, port = 5177) {
  return async (target,sql) => {
    const server = await createServer({
      root:fileURLToPath(new URL('../',import.meta.url)),cacheDir:'e2e/.cache/p01',
      server:{host:'127.0.0.1',port,strictPort:true,hmr:false,watch:null,proxy:{'/api':{target,changeOrigin:true}}},
      plugins:[{name:'p01-observe',transform(code,id) {
        if (id.endsWith('/src/main.ts')) return code + '\n' + observe
      }}],
    })
    let browser
    try {
      await server.listen()
      browser = await chromium.launch({channel:process.env.BROWSER_CHANNEL || 'chrome'})
      console.log('Chrome',browser.version())
      const page = await browser.newPage({viewport:{width:1510,height:910}})
      await exercise(page,server.resolvedUrls.local[0],sql)
    } finally {
      await browser?.close()
      await server.close()
    }
  }
}
