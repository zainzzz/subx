import { AutomationService } from '../utils/automation'

export default defineEventHandler(async () => {
    const logs = AutomationService.getRecentLogs(20)
    return { logs }
})
