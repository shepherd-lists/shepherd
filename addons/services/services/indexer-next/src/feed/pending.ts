import { GQLEdgeInterface } from 'ar-gql/dist/faces'
import { redis } from '../../../../libs/utils/redis-state'
import { slackLog } from '../../../../libs/utils/slackLog'
import { dispatchEdges, limit } from '../index-shared/query-processor'

/** feed items stay here from before the 202 (the node then deletes its page) until they are queued in S3 or stored in txs */
const ITEMS = 'feed:items' //txid => { edge, name }
const ATTEMPTS = 'feed:attempts' //txid => failed attempts
const DUE = 'feed:due' //txid => next attempt, ms
const ERRORS = 'feed:errors' //txid => last error
export const MAX_PENDING_ITEMS = 20_000
const LEASE_MS = 30 * 60_000 //in-flight items become due after this, i.e. after a restart
const MAX_BACKOFF_MS = 60 * 60_000
const ALERT_ATTEMPTS = 10
const SWEEP_MS = 60_000
const SWEEP_ITEMS = 1_000
const prefix = 'feed'

const inflight = new Set<string>()
let sweepCount = 0

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const exec = async (multi: ReturnType<typeof redis.multi>) => {
	const res = await multi.exec()
	const err = res ? res.find(([e]) => e)?.[0] : new Error('redis transaction aborted')
	if (err) throw err
}

export const pendingCount = () => redis.zcard(DUE)

/** store items durably before the feed answers 202 */
export const addPending = async (edges: GQLEdgeInterface[], name: string) => {
	const multi = redis.multi()
	for (const edge of edges) {
		multi.hsetnx(ITEMS, edge.node.id, JSON.stringify({ edge, name }))
		multi.zadd(DUE, 'NX', Date.now() + LEASE_MS, edge.node.id)
	}
	await exec(multi)
	const [local] = await redis.call('WAITAOF', 1, 0, 10_000) as [number, number]
	if (local < 1) throw new Error('WAITAOF: items not fsynced')
}

/** ingest items not already in flight, then drop the done ones and back off the rest */
export const ingestPending = async (edges: GQLEdgeInterface[], label: string, name: string, retry = false) => {
	edges = edges.filter(e => !inflight.has(e.node.id))
	if (edges.length === 0) return
	edges.forEach(e => inflight.add(e.node.id))
	try {
		const results = (await dispatchEdges(edges, label, `feed-${name}`, prefix, retry)).flatMap(r => r.status === 'fulfilled' ? [r.value] : [])
		const done = new Set(results.flatMap(r => r.done))
		const errors = new Map(results.flatMap(r => r.errored.map(e => [e.record.txid, e.errorId])))
		const failed = edges.map(e => e.node.id).filter(id => !done.has(id))
		const attempts = failed.length ? (await redis.hmget(ATTEMPTS, ...failed)).map(a => Number(a) + 1) : []

		const multi = redis.multi()
		for (const id of done) multi.hdel(ITEMS, id).hdel(ATTEMPTS, id).hdel(ERRORS, id).zrem(DUE, id)
		failed.forEach((id, i) => multi.hset(ATTEMPTS, id, attempts[i]).hset(ERRORS, id, errors.get(id) ?? 'not done').zadd(DUE, Date.now() + Math.min(60_000 * 2 ** (attempts[i] - 1), MAX_BACKOFF_MS), id))
		await exec(multi)

		const sum = (f: (r: typeof results[number]) => number) => results.reduce((acc, r) => acc + f(r), 0)
		console.info(prefix, `${label}: ${edges.length} items, ${sum(r => r.numQueued)} queued, ${sum(r => r.numUpdated)} inserts, ${failed.length} kept for retry`)

		const stuck = failed.filter((_, i) => attempts[i] % ALERT_ATTEMPTS === 0)
		if (stuck.length) slackLog(prefix, `${stuck.length} items failed ${ALERT_ATTEMPTS}+ times, still retrying`, JSON.stringify(stuck.slice(0, 20).map(id => [id, errors.get(id) ?? 'not done'])))
	} finally {
		edges.forEach(e => inflight.delete(e.node.id))
	}
}

/** retry due items, including those a restart left in flight */
export const pendingLoop = async () => {
	while (true) {
		await sleep(SWEEP_MS)
		try {
			if (limit.pendingCount > 0) continue
			const ids = (await redis.zrangebyscore(DUE, '-inf', Date.now(), 'LIMIT', 0, SWEEP_ITEMS + inflight.size)).filter(id => !inflight.has(id)).slice(0, SWEEP_ITEMS)
			if (ids.length === 0) continue
			const values = await redis.hmget(ITEMS, ...ids)
			const orphans = ids.filter((_, i) => values[i] === null)
			if (orphans.length) await exec(redis.multi().zrem(DUE, ...orphans).hdel(ATTEMPTS, ...orphans).hdel(ERRORS, ...orphans))

			const byName = new Map<string, GQLEdgeInterface[]>()
			for (const v of values) {
				if (!v) continue
				const { edge, name } = JSON.parse(v) as { edge: GQLEdgeInterface, name: string }
				byName.set(name, [...(byName.get(name) ?? []), edge])
			}
			for (const [name, edges] of byName) {
				ingestPending(edges, `${name}-retry-${sweepCount++}`, name, true).catch(e => slackLog(prefix, name, 'retry failed', String(e)))
			}
		} catch (e) {
			slackLog(prefix, 'pending sweep failed', String(e))
		}
	}
}
