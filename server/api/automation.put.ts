import { ConfigService } from '../utils/config'
import { globalAutomationScheduler } from '../utils/automation'

export default defineEventHandler(async (event) => {
    const body = await readBody(event)
    const { automationEnabled, automationInterval, automationModel, automationMaxBatch } = body

    if (automationEnabled !== undefined) {
        await ConfigService.updateConfig('automationEnabled', automationEnabled ? 'true' : 'false')
    }
    if (automationInterval !== undefined) {
        await ConfigService.updateConfig('automationInterval', Number(automationInterval))
    }
    if (automationModel !== undefined) {
        await ConfigService.updateConfig('automationModel', automationModel)
    }
    if (automationMaxBatch !== undefined) {
        await ConfigService.updateConfig('automationMaxBatch', Number(automationMaxBatch))
    }

    // Reconcile scheduler state after config change
    const config = await ConfigService.getConfig()
    if (config.automationEnabled && config.automationInterval) {
        globalAutomationScheduler.start(config.automationInterval)
    } else {
        globalAutomationScheduler.stop()
    }

    return { success: true }
})
