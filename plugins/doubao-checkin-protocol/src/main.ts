import { runPlugin } from '@antumi/plugin-sdk'
import manifest from '../manifest.json' with { type: 'json' }
import { createHandlers } from './handlers.js'

runPlugin({ manifest, ...createHandlers() })
