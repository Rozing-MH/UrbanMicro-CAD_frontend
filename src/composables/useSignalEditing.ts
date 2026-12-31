import { computed } from 'vue'
import { historyStack } from '@/commands/HistoryStack'
import { AddSignalStepCommand, SetNodeControlModeCommand, UpdateTrafficLightCommand } from '@/commands/roadCommands'
import { useEditorStateStore } from '@/stores/editorStateStore'
import { useSimulationStore } from '@/stores/simulationStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { simulationDefaults } from '@/types/simulation'
import type { SignalStep, TrafficLightController } from '@/types/traffic-rule'

export function previewStep(light:TrafficLightController, id:string) {
  return light.steps.find(step=>step.id===id) ?? light.steps[light.currentStepIndex] ?? light.steps[0]
}

export function useSignalEditing(light:()=>TrafficLightController) {
  const editor = useEditorStateStore()
  const sim = useSimulationStore()
  const rules = useTrafficRuleStore()
  const step = computed(()=>previewStep(light(),editor.signalStepId))

  async function exec(command:Parameters<typeof historyStack.execute>[0]) {
    const session = editor.historySessionId
    if (session===null || !historyStack.isSessionActive(session)) return
    try {
      await historyStack.execute(command,session)
    } catch (err) {
      editor.setError(err instanceof Error ? err.message : '操作失败')
    }
  }

  // 删除整个路口的信控时沿用控制方式命令，节点、道路及其他规则不进入道路删除流程。
  async function removeSignal() {
    const {id,nodeId} = light()
    if (sim.state!=='IDLE' || rules.trafficLights.get(id)?.nodeId!==nodeId) return
    await exec(new SetNodeControlModeCommand(nodeId,'NONE'))
    if (!rules.trafficLights.has(id)) {
      editor.showNotification({type:'success',message:'已删除此路口信号灯，保留道路 · Ctrl+Z 撤销',durationMs:3000})
    }
  }

  async function addStep() {
    const controller = light()
    const id = controller.id+':step:'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,6)
    await exec(new AddSignalStepCommand(controller.id,{
      id,greenLanes:[],...simulationDefaults().nextStep,sensorBindings:[],
    }))
    if (light().steps.some(s=>s.id===id)) editor.previewSignal(id)
  }

  function update(patch:Partial<TrafficLightController>) {
    void exec(new UpdateTrafficLightCommand(light().id,patch))
  }

  function setStep(target:SignalStep, patch:Partial<SignalStep>) {
    editor.previewSignal(target.id,editor.signalLaneId)
    update({steps:light().steps.map(s=>s.id===target.id ? {...s,...patch} : s)})
  }

  function toggleLanes(target:SignalStep, ids:string[]) {
    if (!ids.length) return
    const green = new Set(target.greenLanes)
    const turnOff = ids.every(id=>green.has(id))
    for (const id of ids) {
      if (turnOff) green.delete(id)
      else green.add(id)
    }
    setStep(target,{greenLanes:[...green]})
  }
  return {step,exec,addStep,removeSignal,update,setStep,toggleLanes}
}
