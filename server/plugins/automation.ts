import { globalAutomationScheduler } from '../utils/automation'
import { ConfigService } from '../utils/config'

export default defineNitroPlugin(async () => {
    const config = await ConfigService.getConfig()
    if (config.automationEnabled) {
        globalAutomationScheduler.start(config.automationInterval || 360)
    }
})
