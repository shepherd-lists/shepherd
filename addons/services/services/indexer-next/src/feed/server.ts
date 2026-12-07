import express from 'express'
import { GQLEdgeInterface } from 'ar-gql/dist/faces'
import { slackLog } from '../../../../libs/utils/slackLog'
import pool from '../../../../libs/utils/pgClient'
import { verifyReport } from './verify'
import { canonicalOwner, limit } from '../index-shared/query-processor'
import { addPending, ingestPending, MAX_PENDING_ITEMS, pendingCount } from './pending'


const prefix = 'feed'
const port = 85
const MAX_PENDING_BATCHES = 50 //past this the feed 503s and the node keeps its page and retries

/** node address => name */
const feedNodes: Record<string, string> = JSON.parse(process.env.HB_FEED_NODES || '{}')

interface FeedItem {
	id: string
	data: { size: string, type?: string }
	tags: { name: string, value: string }[]
	owner: { address: string, key: string }
}

/** ids go into raw sql in filterMetas, so check them strictly */
const isItem = (i: any): i is FeedItem =>
	/^[a-zA-Z0-9_-]{43}$/.test(i?.id)
	&& /^\d+$/.test(i?.data?.size)
	&& ['undefined', 'string'].includes(typeof i.data.type)
	&& Array.isArray(i.tags) && i.tags.every((t: any) => typeof t?.name === 'string' && typeof t?.value === 'string')
	&& typeof i.owner?.key === 'string'

let pageCount = 0
let capAlertedAt = 0

const toEdges = (items: FeedItem[]) => [...new Map(items.map(i => [i.id, i])).values()].map(i => ({
	cursor: '',
	node: { ...i, owner: { address: canonicalOwner(i.owner.key), key: i.owner.key }, block: null, parent: null },
}) as unknown as GQLEdgeInterface)

export const feedServer = () => {
	const app = express()

	app.post('/feed', express.raw({ type: () => true, limit: '1mb' }), async (req, res) => {
		let signer: string
		try {
			signer = verifyReport(req.headers, req.body)
		} catch (e) {
			console.warn(prefix, '401', (e as Error).message, req.headers['x-forwarded-for'])
			return res.sendStatus(401)
		}
		const name = feedNodes[signer]
		if (!name) {
			console.warn(prefix, '403', `unknown signer ${signer}`, req.headers['x-forwarded-for'])
			return res.sendStatus(403)
		}

		let items: unknown
		try {
			items = JSON.parse(req.body.toString()).items
		} catch (e) { }
		if (!Array.isArray(items) || !items.every(isItem)) {
			console.warn(prefix, '400', `malformed report from ${name}`)
			return res.sendStatus(400)
		}

		let edges = toEdges(items)
		try {
			const stored = new Set((await pool.query(`SELECT txid FROM txs WHERE txid = ANY($1)`, [edges.map(e => e.node.id)])).rows.map(r => r.txid))
			edges = edges.filter(e => !stored.has(e.node.id))
			if (edges.length === 0) return res.sendStatus(202)

			if (limit.pendingCount > MAX_PENDING_BATCHES) {
				console.warn(prefix, '503', `${limit.pendingCount} batches pending, refusing ${items.length} items from ${name}`)
				return res.sendStatus(503)
			}
			const pending = await pendingCount()
			if (pending > MAX_PENDING_ITEMS) {
				console.warn(prefix, '503', `${pending} items pending, refusing ${items.length} items from ${name}`)
				if (Date.now() - capAlertedAt > 60 * 60_000) {
					capAlertedAt = Date.now()
					slackLog(prefix, `${pending} items pending retry, feed is refusing reports until they drain`)
				}
				return res.sendStatus(503)
			}
			await addPending(edges, name)
		} catch (e) {
			console.error(prefix, '500', `could not store ${edges.length} items from ${name}`, String(e))
			return res.sendStatus(500)
		}

		res.sendStatus(202)
		ingestPending(edges, `${name}-${pageCount++}`, name).catch(e => slackLog(prefix, name, 'ingest failed', String(e)))
	})

	return app.listen(port, () => console.info(prefix, `listening on ${port}. nodes: ${Object.values(feedNodes).join(', ') || 'none'}`))
}
