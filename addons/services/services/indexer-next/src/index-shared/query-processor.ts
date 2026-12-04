import pLimit from 'p-limit'
import { createHash } from 'crypto'
import { slackLog } from '../../../../libs/utils/slackLog'
import { waitForHost, pauseHost } from '../../../../libs/utils/rate-limit'
import { arGql } from 'ar-gql'
import GQLResultInterface, { GQLError, GQLEdgeInterface } from 'ar-gql/dist/faces'
import { ingressHandler } from './ingress/index'
import { TxRecord } from 'shepherd-plugin-interfaces/types'
import { batchUpsertTxsWithRules } from '../../../../libs/utils/pgClient'


const ARIO_DELAY_MS = 500
const MAX_INGRESS_CONCURRENCY = 20
export const limit = pLimit(MAX_INGRESS_CONCURRENCY)
const CHUNKS_BATCH_SIZE = 50
const SHORT_DOWNLOAD_TIMEOUT = 90_000 //ms
const LONG_DOWNLOAD_TIMEOUT = 14 * 60_000 //14 mins
const LARGE_DATA_SIZE = 500 * 1024 * 1024 //500MB
const canonicalOwners = new Map<string, string>() //native (base58/0x) => canonical owner, fixed per wallet


const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** canonical owner address from a base64url public key */
export const canonicalOwner = (key: string) => createHash('sha256').update(Buffer.from(key, 'base64url')).digest('base64url')

interface IngestResult {
	numQueued: number;
	numUpdated: number;
	errored: { queued: boolean; record: TxRecord; errorId?: string }[];
	done: string[]; //txids queued in S3 or stored in txs
}

/* function to split ingress results into timeout-pending vs hard-errored records */
const splitPendingErrored = (results: IngestResult[]) => results.reduce((acc, result) => {
	result.errored.forEach(value => value.errorId === 'timeout' ? acc.pending.push(value.record) : acc.errored.push({ ...value.record, errorId: value.errorId } as TxRecord))
	return acc
}, { pending: [], errored: [] } as { pending: TxRecord[], errored: TxRecord[] })


export const gqlPages = async ({
	query,
	variables,
	indexName,
	gqlUrl,
	streamSourceName = 'gateway',// 'nodes',
}: {
	query: string
	variables: Record<string, any>,
	indexName: string,
	gqlUrl: string,
	streamSourceName?: 'gateway' | 'nodes',
}) => {

	const gql = arGql({ endpointUrl: gqlUrl, retries: 3 })
	const gqlProvider = new URL(gqlUrl).host


	let hasNextPage = true
	let cursor = ''
	const ingestPromises: Promise<IngestResult>[] = []
	const t0 = performance.now()
	let pageCount = 0, itemCount = 0

	const allEdges = new Map<string, GQLEdgeInterface>()

	while (hasNextPage) {
		const p0 = performance.now()

		let edges, res!: GQLResultInterface
		let attempt = 0
		while (true) {
			await waitForHost(gqlUrl)
			try {
				res = await gql.run(query, {
					...variables,
					cursor,
				})
				edges = res.data.transactions.edges

				cursor = edges.length ? edges[edges.length - 1].cursor : ''

				break
			} catch (err: unknown) {
				console.error('err', JSON.stringify(err))
				console.error('res', JSON.stringify(res))
				console.error('edges', JSON.stringify(edges))
				const e = err as GQLError
				const status = e.cause?.status || undefined

				/** ar-gql http errors have a cause.status, otherwise connection issue */
				if (!status) {
					console.error(indexName, `gql-error '${e.message}'. trying again`, gqlProvider)
					continue
				}

				/** 429s pause every request to the host, then retry indefinitely */
				if (Number(status) === 429) {
					const wait = pauseHost(gqlUrl, e.cause?.headers?.get('retry-after'), attempt++)
					console.warn(indexName, `gql 429. pausing all requests to ${new URL(gqlUrl).host} for ${wait}s`, gqlProvider)
					continue
				}

				/** HB refuses blocks it hasn't fully indexed: skip. pass2 (tip-20) retries pass1's skips, pass2's are lost */
				if (e.cause?.gqlError?.includes('is not fully indexed') && ingestPromises.length === 0) {
					if (indexName === 'indexer_pass2') await slackLog(indexName, 'skipped, block not fully indexed', JSON.stringify(variables), gqlProvider)
					else console.warn(indexName, 'skipped, block not fully indexed', JSON.stringify(variables), gqlProvider)
					return
				}

				const ms = 10_000

				/** in all other cases sleep before retrying */
				let cause = 'unprintable?'
				try { cause = JSON.stringify(e.cause) } catch (e) { }
				await slackLog(indexName, 'gql-error', status, ':', e.message, gqlProvider, cause, `retrying in ${ms / 1000}s`)
				console.log(err)
				await sleep(ms)
				continue
			}
		}//end while-gql.run

		let logstring = ''
		let tPage = 0
		if (edges && edges.length) {
			itemCount += edges.length

			/* filter dupes from edges. batch insert does not like dupes */
			edges = [...new Map(edges.map(edge => [edge.node.id, edge])).values()]

			/* non-RSA owners come back native (base58/0x), canonicalise from owner.key */
			for (const { node } of edges) {
				const native = node.owner.address
				if (native.length === 43) continue
				if (!canonicalOwners.has(native)) {
					await waitForHost(gqlUrl)
					canonicalOwners.set(native, canonicalOwner((await gql.tx(node.id)).owner.key))
				}
				node.owner.address = canonicalOwners.get(native)!
			}

			/* store for our retries */
			edges.forEach(edge => allEdges.set(edge.node.id, edge))

			/* separate out large files */
			const { small, large } = edges.reduce((acc, edge) => {
				const size = edge.node.data.size as number | null; //null size is unknown, treat as large
				(size !== null && size < LARGE_DATA_SIZE) ? acc.small.push(edge) : acc.large.push(edge)
				return acc;
			}, { small: [], large: [] } as { small: GQLEdgeInterface[], large: GQLEdgeInterface[] })

			if (large.length > 0) {
				console.info(indexName, `large files: ${large.length}`)
			}

			/* split page into batches to ingest concurrently */
			let batchCountTot = 0, batchSizesTot = []
			if (small.length > 0) {
				const { batchCount, batchSizes } = batchAndDispatchEdges(
					small,
					pageCount.toString(),
					streamSourceName,
					gqlProvider,
					indexName,
					ingestPromises,
					SHORT_DOWNLOAD_TIMEOUT, //this is what we are separating really
				)
				batchCountTot += batchCount
				batchSizesTot.push(...batchSizes)
			}
			if (large.length > 0) {
				const { batchCount, batchSizes } = batchAndDispatchEdges(
					large,
					pageCount.toString(),
					streamSourceName,
					gqlProvider,
					indexName,
					ingestPromises,
					LONG_DOWNLOAD_TIMEOUT,
				)
				batchCountTot += batchCount
				batchSizesTot.push(...batchSizes)
			}

			pageCount++
			tPage = performance.now() - p0

			logstring = `retrieved & dispatched gql page into ${batchCountTot} batches [${batchSizesTot.join(', ')}] in ${tPage.toFixed(0)} ms. cursor: ${cursor}. ${gqlProvider}`
		} else {
			logstring = `no pages to dispatch. cursor: ${cursor}`
		}


		/* slow down, too hard to get out of arweave.net's rate-limit once it kicks in */
		if (gql.endpointUrl.includes('arweave.net')) {
			let timeout = ARIO_DELAY_MS - tPage
			if (timeout < 0) timeout = 0
			logstring += ` pausing for ${timeout}ms.`
			console.info(indexName, logstring)
			await sleep(timeout)
		} else {
			console.info(indexName, logstring)
		}

		hasNextPage = res.data.transactions.pageInfo.hasNextPage
	}//end while(hasNextPage)

	/** wait for all ingest batches to complete */
	const results = await Promise.all(ingestPromises)

	const { pending, errored } = splitPendingErrored(results)

	//debug slacks
	if (errored.length > 0) slackLog(`DEBUG chunks errored ${errored.length}.`, JSON.stringify(errored))
	if (pending.length > 0) slackLog(`DEBUG chunks pending ${pending.length}.`, JSON.stringify(pending))//.map(({ txid, content_size, content_type }) => ({ txid, content_size, content_type }))))

	console.info(`pending: ${pending.length}, errored: ${errored.length}`)

	/** retry the pending/errored records with a longer download timeout on HOST_URL gateway */

	let failedCount = 0
	if (pending.length > 0 || errored.length > 0) {
		const ingestPromisesRetries: Promise<IngestResult>[] = []
		const toRetry = [...pending, ...errored].map(record => allEdges.get(record.txid)).filter(Boolean) as GQLEdgeInterface[]

		const { batchCount, batchSizes } = batchAndDispatchEdges(
			toRetry,
			'retries',
			'gateway', //
			gqlProvider,
			indexName,
			ingestPromisesRetries,
			LONG_DOWNLOAD_TIMEOUT,
		)

		const resultsRetries = await Promise.all(ingestPromisesRetries)
		const retried = splitPendingErrored(resultsRetries)
		failedCount = retried.pending.length + retried.errored.length

		console.info(`retried ${batchCount} batches [${batchSizes.join(', ')}] for pending/errored records using 'gateway' stream source`)

		/** if items are still failing, make some noise, they need to be manually attempted currently! */

		if (retried.pending.length > 0) slackLog(`DEBUG retried pending 💀❌ ${retried.pending.length}.`, JSON.stringify(retried.pending))
		if (retried.errored.length > 0) slackLog(`DEBUG retried errored 💀❌ ${retried.errored.length}.`, JSON.stringify(retried.errored))

		console.info(`retried pending: ${retried.pending.length}, retried errored: ${retried.errored.length}`)

		/** write out	*failed* retried records to db with flagged=null <- need to re-check! */
		const recordsToUpsert = [...retried.pending, ...retried.errored].map((r: TxRecord & { errorId?: string }): TxRecord => ({
			txid: r.txid,
			content_type: r.content_type,
			content_size: r.content_size,
			height: r.height,
			parent: r.parent,
			parents: r.parents,
			owner: r.owner,
			last_update_date: new Date(),
			data_reason: r.errorId as TxRecord['data_reason'] || 'timeout',
			//@ts-expect-error flagged: null is valid for retry records.
			flagged: null, valid_data: null,
		}))
		const upserted = await batchUpsertTxsWithRules(recordsToUpsert, 'txs')
		console.info(`upserted ${upserted?.length || 0} records`)
	}

	/** final log for current query processor run */

	const totalQueued = results.reduce((acc, result) => acc + result.numQueued, 0)
	const totalInserts = results.reduce((acc, result) => acc + result.numUpdated, 0)
	const numProgressed = totalQueued + totalInserts
	console.info(`${indexName}_ingress_stats`,
		`gql=${itemCount} queued=${totalQueued} inserts=${totalInserts} retry_extra_time=${pending.length} retry_gateway=${errored.length} failed=${failedCount}`
	)

	console.info(indexName, `finished ${pageCount} pages, ${numProgressed}/${itemCount} items progressed in ${(performance.now() - t0).toFixed(0)} ms`)
}

/** dispatch edges from outside gqlPages (e.g. the feed) through the same limit and download timeouts */
export const dispatchEdges = (edges: GQLEdgeInterface[], pageNumber: string, gqlProvider: string, indexName: string, retry = false) => {
	const promises: Promise<IngestResult>[] = []
	const small = edges.filter(edge => edge.node.data.size !== null && +edge.node.data.size < LARGE_DATA_SIZE)
	const large = edges.filter(edge => !small.includes(edge))
	const source = retry ? 'gateway' : 'nodes' //gateway is the fallback
	if (small.length > 0) batchAndDispatchEdges(small, pageNumber, source, gqlProvider, indexName, promises, retry ? LONG_DOWNLOAD_TIMEOUT : SHORT_DOWNLOAD_TIMEOUT)
	if (large.length > 0) batchAndDispatchEdges(large, pageNumber, source, gqlProvider, indexName, promises, LONG_DOWNLOAD_TIMEOUT)
	return Promise.allSettled(promises)
}

const batchAndDispatchEdges = (
	edges: GQLEdgeInterface[],
	pageNumber: string,
	streamSourceName: 'gateway' | 'nodes',
	gqlProvider: string,
	indexName: string,
	promises: Promise<IngestResult>[],
	downloadTimeout: number,
) => {
	const batchSize = (streamSourceName === 'nodes') ? CHUNKS_BATCH_SIZE : 100
	const batchSizes = []
	let batchCount = 0
	for (let i = 0; i < edges.length; i += batchSize) {
		const batch = edges.slice(i, i + batchSize)
		const batchPage = `${pageNumber}-${batchCount}`
		batchSizes.push(batch.length)
		promises.push(limit(async () => {
			const processed = await ingressHandler({
				metas: batch,
				pageNumber: batchPage,
				gqlProvider,
				indexName,
				streamSourceName,
				downloadTimeout,
			})
			console.info(indexName, `page ${batchPage}, total records ${batch.length}, ${processed.numQueued} queued in S3, ${processed.numUpdated} inserts, ${processed.errored.length} errored.`, streamSourceName)
			return processed
		}))
		batchCount++
	}
	return { batchCount, batchSizes }
}
