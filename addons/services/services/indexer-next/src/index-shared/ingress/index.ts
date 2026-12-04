import { slackLog } from '../../../../../libs/utils/slackLog'
import { GQLEdgeInterface } from 'ar-gql/dist/faces'
import { TxRecord } from 'shepherd-plugin-interfaces/types'
import pool, { batchUpsertTxsWithRules } from '../../../../../libs/utils/pgClient'
import { min_data_size } from '../../../../../libs/constants'
import { downloadWithChecks } from './downloadWithChecks'
import { chunkTxDataStream } from '../../../../../libs/chunkStreams/chunkTxDataStream'
import { gatewayStream } from '../../../../../libs/chunkStreams/gatewayStream'


interface Inputs {
	metas: GQLEdgeInterface[]
	pageNumber: string
	gqlProvider: string
	indexName: string
	streamSourceName: 'gateway' | 'nodes'
	downloadTimeout: number
}

/** in-flight claims, txid => expiry, in insertion order. covers download until the classifier result reaches txs */
const claims = new Map<string, number>()
const CLAIM_MS = 60 * 60_000

/** ingest 1 page (batch) of new items to index. */
export const ingressHandler = async (inputs: Inputs) => {
	const { metas, pageNumber, gqlProvider, indexName, streamSourceName, downloadTimeout } = inputs
	const records: TxRecord[] = []
	try {
		console.info(indexName, `processing page ${pageNumber} of ${metas.length} records`)

		/**
		 * filter records:-
		 * using metadata (in filterMetas):
		 * - already in the database with the same/older height, or already flagged => discarded
		 * - size <= 4k => marked negligible-data and stored as-is (no download)
		 * while retrieving data (downloadWithChecks):
		 * - use network nodes to retrieve data (make this modular so we can switch to gateway streams also)
		 * - MIME sniffed by `file`/libmagic (256kb sample) starts with image/video/audio (sometimes detected as audio contains video)
		 *   - everything else is rejected, incl. unidentified octet-stream. gql no longer pre-filters content-type
		 *   - [handle html/pdf/docs later]
		 * - partial data allowed
		 * - actual data > 4kb again
		 * - 404 is 404 if nodes tried as well as gateway
		 * - abort dead connections (partial?)
		 * - connection and 4xx/5xx retrying <= do outside this function
		 */
		let numQueued = 0
		const updated: TxRecord[] = []
		const errored: { queued: boolean; record: TxRecord; errorId?: string }[] = []

		//discard already-stored/flagged metas and split off negligible records *before* building
		const { negligible, toBuild, stored } = await filterMetas(metas, indexName, gqlProvider)
		updated.push(...negligible)

		//only build the records we'll actually download
		records.push(...buildRecords(toBuild))

		const streamSource = streamSourceName === 'gateway' ? gatewayStream : chunkTxDataStream
		console.debug(indexName, `page ${pageNumber} starting downloadWithChecks for ${records.length}/${metas.length} records, source '${streamSourceName}', timeout ${downloadTimeout}ms. txids: ${records.map(r => r.txid).join(', ')}`)
		const queued = await downloadWithChecks(records, downloadTimeout, streamSource)
		console.debug(indexName, `page ${pageNumber} downloadWithChecks completed for ${queued.length} records, source '${streamSourceName}'`)

		//sort processed records
		for (const entry of queued) {
			if (entry.queued === true) numQueued++
			else if (!entry.errorId) updated.push(entry.record)
			else {
				errored.push(entry)
				claims.delete(entry.record.txid) //let retries and later passes take it
			}
		}

		//upsert updated records
		console.debug(indexName, `starting database batch insert for ${updated.length} records`)
		const numInserted = (await batchUpsertTxsWithRules(updated.map(r => ({
			//initial fields
			txid: r.txid,
			content_type: r.content_type,
			content_size: r.content_size,
			height: r.height,
			parent: r.parent || null,
			parents: r.parents || null,
			owner: r.owner,
			//added fields
			flagged: r.flagged,
			valid_data: r.valid_data || null, //should be deprecating this field
			data_reason: r.data_reason,
			byte_start: r.byte_start ?? null, //present when the download discovered the byte-range (e.g. mimetype rejects)
			byte_end: r.byte_end ?? null,
			last_update_date: r.last_update_date || new Date(),
		}) as TxRecord), 'txs'))?.length ?? 0

		console.info(indexName, `page ${pageNumber}, ${metas.length} metas (${records.length} built), ${numQueued} queued in S3, ${numInserted}/${updated.length} inserts, ${errored.length} errored.`)

		return {
			numQueued,
			numUpdated: updated.length,
			errored,
			done: [...stored, ...queued.filter(e => e.queued).map(e => e.record.txid), ...updated.map(r => r.txid)],
		}
	} catch (err: unknown) {
		const e = err as Error
		records.forEach(r => claims.delete(r.txid))
		await slackLog(indexName, 'ingressHandler', `Fatal error ❌ ${e.name}:${e.message}`, JSON.stringify(e))
		throw e
	}
}

/** map a raw GQL meta to the record fields we store. Shared by buildRecords (for big records) and the negligible path. */
const metaToRecord = (item: GQLEdgeInterface) => ({
	txid: item.node.id,
	content_type: item.node.data.type || item.node.tags.find(t => t.name.toLowerCase() === 'content-type')?.value || 'application/octet-stream', //placeholder only: `file`/libmagic in downloadWithChecks is the source of truth
	content_size: item.node.data.size?.toString() ?? '-1', //null size is unknown, not zero
	height: item.node.block?.height ?? null, //null for unmined
	parent: item.node.parent?.id || null, // the direct parent, if exists
	owner: item.node.owner.address,
})

/** exported for manual flagging tool */
export const buildRecords = (metas: GQLEdgeInterface[]) => metas.map(item => metaToRecord(item) as TxRecord)

/**
 * Filter raw GQL metas against the db *before* building records:
 * - discard metas already stored unchanged (existing & not newer height, or flagged)
 * - negligible survivors (<= min_data_size) are marked and returned for writing as-is
 *   (no download)
 * - big survivors are returned as metas to build + download
 * Keys only on txid/height/size, all present in the raw meta.
 */
const filterMetas = async (metas: GQLEdgeInterface[], indexName: string, gqlProvider: string): Promise<{ negligible: TxRecord[]; toBuild: GQLEdgeInterface[]; stored: string[] }> => {
	if (metas.length === 0) return { negligible: [], toBuild: [], stored: [] }

	try {
		const existing = (await pool.query(`SELECT txid, height, flagged FROM txs WHERE txid IN (${metas.map(m => `'${m.node.id}'`).join(',')})`)).rows as Pick<TxRecord, 'txid' | 'height' | 'flagged'>[]
		const existingById = new Map(existing.map(e => [e.txid, e]))

		const negligible: TxRecord[] = []
		const toBuild: GQLEdgeInterface[] = []
		const stored: string[] = []

		// no await from here: check and claim must not interleave with another ingest
		const now = Date.now()
		for (const [txid, expiry] of claims) {
			if (expiry > now) break
			claims.delete(txid)
		}

		for (const m of metas) {
			const exist = existingById.get(m.node.id)
			// keep only genuinely new, or existing with newer height and not already flagged. null height (feed) is never re-ingested
			if (exist && !(exist.flagged !== true && exist.height !== null && m.node.block?.height > exist.height)) {
				stored.push(m.node.id)
				continue
			}
			if (claims.has(m.node.id)) continue

			const size = m.node.data.size as number | null //null size is unknown
			if (size !== null && size <= min_data_size) {
				negligible.push({
					...metaToRecord(m),
					parent: null, //negligible data is never fetched, so no parent chain is stored (matches prior behaviour)
					flagged: false,
					valid_data: false,
					data_reason: 'negligible-data',
					last_update_date: new Date(),
				} as TxRecord)
			} else {
				claims.set(m.node.id, now + CLAIM_MS)
				toBuild.push(m)
			}
		}

		return { negligible, toBuild, stored }

	} catch (err: unknown) {
		const e = err as Error & { code?: string, detail: string }
		if (e.code && Number(e.code) === 23502) {
			slackLog('Error!', 'Null value in column violates not-null constraint', e.detail, gqlProvider, indexName)
			throw e
		} else {
			if (e.code) console.error('Error!', e.code, gqlProvider, indexName, e)
			throw e
		}
	}
}
