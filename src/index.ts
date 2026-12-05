// The Worker entrypoint. Everything lives in app.ts so `bun test` can import it.
import { createApp } from './app'

export default createApp()
