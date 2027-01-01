import { useEditorStateStore } from '@/stores/editorStateStore'
import { ref } from 'vue'
import type { ValidationResult } from '@/types/validation'
import { createValidationContext, validateRules } from '@/services/ruleValidation'

const lastResult = ref<ValidationResult | null>(null)

export function useRuleValidation() {
  function runValidation(): ValidationResult {
    const result = validateRules(createValidationContext())
    lastResult.value = result
    return result
  }

  const editor = useEditorStateStore()
  function validateAndNotify(): void {
    const result = runValidation()
    if (result.issues.length === 0) {
      editor.showNotification({ type: 'success', message: '所有规则验证通过', durationMs: 3000 })
    } else {
      const e = result.issues.filter(i => i.severity === 'error').length
      const w = result.issues.filter(i => i.severity === 'warning').length
      editor.showNotification({
        type: e > 0 ? 'error' : 'warning',
        message: `发现 ${e} 个错误，${w} 个警告`,
        durationMs: 4000,
      })
    }
  }

  return { lastResult, runValidation, validateAndNotify }
}
