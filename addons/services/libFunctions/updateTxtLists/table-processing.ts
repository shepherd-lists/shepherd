import pool from '../../libs/utils/pgClient'
import QueryStream from "pg-query-stream"
import { slackLog } from '../../libs/utils/slackLog'
import { s3UploadReadable } from '../../libs/utils/s3-services'

// type WriteableWithPromise = ReturnType<typeof s3UploadReadable>


export const processAddonTable = async (config: {
	LISTS_BUCKET: string,
	tablename: string,
	highWaterMark: number,
}) => {

	const { LISTS_BUCKET, tablename, highWaterMark } = config
	const prefix = tablename.split('_')[0] //e.g. my_txs => my
	console.info(tablename, 'stream starting')

	/** open s3 upload stream */
	const s3AddonTxids = s3UploadReadable(LISTS_BUCKET, `${prefix}/txids.txt`)
	const s3AddonRanges = s3UploadReadable(LISTS_BUCKET, `${prefix}/ranges.txt`)

	/** set up db cnn */
	let query = `SELECT txid, "byte_start", "byte_end" FROM "${tablename}" WHERE flagged = true`
	const stream: AsyncIterable<{ txid: string; byte_start: string; byte_end: string }> = new QueryStream(query, [], { highWaterMark })
	const cnn = await pool.connect()
	cnn.query(stream as QueryStream)

	/** loop thru table */
	let c = 0
	const t = Date.now()
	try {
		for await (const row of stream) {
			// console.debug('row', row)
			++c
			s3AddonTxids.write(`${row.txid}\n`)
			if (!row.byte_start) {
				slackLog(tablename, `missing byte-range`, JSON.stringify(row))

				continue;
			} else if (row.byte_start === '-1') {
				console.info(`${tablename} bad byte-range`, JSON.stringify(row))
				continue;
			}
			s3AddonRanges.write(`${row.byte_start},${row.byte_end}\n`)
		}

	} catch (e) {
		/** abort the uploads so the previous complete lists stay published */
		s3AddonTxids.destroy(e as Error)
		s3AddonRanges.destroy(e as Error)
		await Promise.allSettled([s3AddonTxids.promise, s3AddonRanges.promise])
		throw e
	} finally {
		/** release db cnn */
		cnn.release()
	}

	/** end s3 streams and await */
	s3AddonTxids.end()
	s3AddonRanges.end()
	await Promise.all([s3AddonTxids.promise, s3AddonRanges.promise])

	/** return count */
	console.info(`${tablename}  stream done. ${c} items in ${(Date.now() - t).toLocaleString()}ms`)
	return c;
}
