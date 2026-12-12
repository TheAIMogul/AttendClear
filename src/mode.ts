export type AppMode = 'demo' | 'product'

export const APP_MODE: AppMode = __APP_MODE__ === 'demo' ? 'demo' : 'product'
export const IS_DEMO = APP_MODE === 'demo'
