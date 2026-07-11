import { ConfigService } from '../utils/config'
import { ConfigService } from '../utils/config'
import { globalAutomationScheduler } from '../utils/automation'

export default defineEventHandler(async (event) => {
    const body = await readBody(event)

    for (const [key, value] of Object.entries(body)) {
        // Basic validation
        if (key === 'apiKey' && String(value).includes('*')) continue // Ignore masked values

        await ConfigService.updateConfig(key, value)
    }

    // If automation settings changed, reschedule the scheduler
    if ('automationEnabled' in body || 'automationInterval' in body) {
        const config = await ConfigService.getConfig()
        if (config.automationEnabled && config.automationInterval) {
            globalAutomationScheduler.start(config.automationInterval)
        } else {
            globalAutomationScheduler.stop()
        }
    }

    return { success: true }
})
