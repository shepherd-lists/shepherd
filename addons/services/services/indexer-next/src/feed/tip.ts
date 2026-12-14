import { slackLog } from '../../../../libs/utils/slackLog'


const prefix = 'feed-tip'
const DEPTH = 30 //blocks below the chain tip that copycat must have indexed by now; its tip cron only retries 20 deep
const WINDOW = 5 //consecutive blocks, so empty blocks can't trip it
const CHECK_MS = 5 * 60_000
const ALERT_MS = 60 * 60_000

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** alert when HyperBEAM's copycat has indexed nothing in a window of blocks DEPTH below the chain tip */
export const tipLagLoop = async () => {
	const hbUrl = process.env.HB_URL
	if (!hbUrl || Object.keys(JSON.parse(process.env.HB_FEED_NODES || '{}')).length === 0) return
	let alertedAt = 0
	while (true) {
		await sleep(CHECK_MS)
		let height: number
		try {
			height = (await (await fetch(`${process.env.HOST_URL || 'https://arweave.net'}/info`, { signal: AbortSignal.timeout(30_000) })).json()).height
			if (!Number.isInteger(height)) throw new Error(`bad height ${height}`)
		} catch (e) {
			console.warn(prefix, 'chain height unavailable', String(e))
			continue
		}

		const from = height - DEPTH, to = from - WINDOW + 1
		let behind = ''
		try {
			const res = await fetch(`${hbUrl}/~copycat@1.0/arweave&mode=list&from=${from}&to=${to}`, { signal: AbortSignal.timeout(120_000) })
			if (!res.ok) behind = `copycat list returned ${res.status}`
			else if (Object.keys(await res.json()).length === 0) behind = `copycat has indexed nothing in blocks ${to}..${from}, chain tip ${height}`
		} catch (e) {
			behind = `copycat list failed: ${String(e)}`
		}

		if (!behind) continue
		console.warn(prefix, behind)
		if (Date.now() - alertedAt > ALERT_MS) {
			alertedAt = Date.now()
			slackLog(prefix, `💀❌ HyperBEAM tip is ${DEPTH}+ blocks behind, live ingest stalled.`, behind, ' 💀❌')
		}
	}
}
