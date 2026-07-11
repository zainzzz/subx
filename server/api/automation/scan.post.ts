import { AutomationService } from '../../utils/automation'

export default defineEventHandler(async () => {
    const result = await AutomationService.scanAndSubmit()
    return result
})
