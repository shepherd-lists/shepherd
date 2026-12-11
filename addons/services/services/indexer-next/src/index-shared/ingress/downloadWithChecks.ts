import { TxRecord } from 'shepherd-plugin-interfaces/types'
import { gatewayStream } from '../../../../../libs/chunkStreams/gatewayStream'
import { detectMime } from './mimePool'
import { Upload } from '@aws-sdk/lib-storage'
import { S3Client } from '@aws-sdk/client-s3'
import { ReadableStream, ReadableStreamDefaultReader } from 'node:stream/web'
import { slackLog } from '../../../../../libs/utils/slackLog'
import { chunkTxDataStream } from '../../../../../libs/chunkStreams/chunkTxDataStream'
import { NodeHttpHandler } from '@aws-sdk/node-http-handler'
import { s3HeadObject } from '../../../../../libs/utils/s3-services'

/** re-exported so tests/tools can tear down the worker pool in their cleanup hooks */
export { destroyMimeWorkers } from './mimePool'

const s3client = new S3Client({
	requestHandler: new NodeHttpHandler({
		connectionTimeout: 30_000, // 30 seconds
		requestTimeout: 600_000,   // 10 minutes (matches Lambda timeout)
	}),
	maxAttempts: 3,
	retryMode: 'adaptive', // handles varying AWS load conditions
	forcePathStyle: true, // required for MinIO (path-style: endpoint/bucket/key instead of bucket.endpoint/key)
})
const AWS_INPUT_BUCKET = process.env.AWS_INPUT_BUCKET!

/** bytes read off the stream to feed `file`/libmagic for MIME sniffing.
 * 64 KB is ample: the deepest offset any video/image/audio rule reads in
 * libmagic 5.x is ~188 bytes (mp4/mov `ftyp`). Formats needing more (disk
 * images, DICOM, legacy Office) are non-media and fall through as
 * application/octet-stream, which the allowlist passes on regardless. */
const MIME_SAMPLE_SIZE = 64 * 1024 // 64 KB

/** build a human-readable reason from any thrown value. recurses through
 * AggregateError.errors and Error.cause so socket-level failures (which carry
 * the real info on `.code`/`.cause`, not `.message`) surface instead of a bare
 * "AggregateError". */
export const describeError = (err: unknown, depth = 0): string => {
	if (err instanceof AggregateError) {
		const inner = err.errors
			.slice(0, 5)
			.map(e => describeError(e, depth + 1))
			.filter(Boolean)
			.join(' | ')
		return `AggregateError[${err.errors.length}]${inner ? `: ${inner}` : ''}`
	}
	if (err instanceof Error) {
		const code = (err as { code?: string }).code
		const head = [err.name, code && `(${code})`].filter(Boolean).join(' ')
		const base = err.message ? `${head}: ${err.message}` : head
		const cause = (err as { cause?: unknown }).cause
		if (cause && depth < 4) return `${base} <= ${describeError(cause, depth + 1)}`
		return base
	}
	return String(err)
}


type SourceStream = typeof chunkTxDataStream | typeof gatewayStream

export const downloadWithChecks = async (
	records: TxRecord[],
	downloadTimeout: number,
	sourceStream?: SourceStream,
) => {

	//track results to identify hanging txids
	const promiseResults = new Map<string, { queued: boolean; record: TxRecord; errorId?: string }>()

	//create AbortController for cancelling hanging promises
	const abortController = new AbortController()

	//processRecord never rejects, always resolves with result
	const promises = records.map(async (record, index) => {
		console.debug(`${record.txid} promise ${index + 1}/${records.length} starting`)
		const result = await processRecord(record, abortController.signal, sourceStream)
		promiseResults.set(record.txid, result)
		console.debug(`${record.txid} promise ${index + 1}/${records.length} completed`)
		return result
	})

	//add timeout to collect partial results
	let timeoutId: NodeJS.Timeout | null = null
	const timeoutPromise = new Promise<Array<{ queued: boolean; record: TxRecord; errorId?: string }>>((resolve) => {
		timeoutId = setTimeout(async () => {
			const completedTxids = Array.from(promiseResults.keys())
			const pendingRecords = records.filter(r => !promiseResults.has(r.txid))

			console.error(`Promise.all timeout after ${(downloadTimeout / 1000 / 60).toFixed(1)} minutes!`)
			console.error(`HANGING: ${pendingRecords.length} ${pendingRecords.map(r => r.txid).join(', ')}`)
			pendingRecords.forEach(r => {
				console.error(`${r.txid} ${(+r.content_size / 1024).toFixed(1)}kb`)
			})
			console.error(`COMPLETED: ${completedTxids.length} ${completedTxids.join(', ')}`)

			//abort all pending operations to clean up resources
			console.info('Aborting pending promises and their associated streams/uploads')
			abortController.abort('timeout')

			//check S3 for hanging records to see if they actually completed
			const s3CheckResults = new Map<string, { queued: boolean; record: TxRecord; errorId?: string }>()

			await Promise.all(pendingRecords.map(async (record) => {
				try {
					const head = await s3HeadObject(AWS_INPUT_BUCKET, record.txid)
					if (Number(record.content_size) >= 0 && Number(head.ContentLength) !== Number(record.content_size)) throw new Error(`content size mismatch: ${head.ContentLength} !== ${record.content_size}`)
					const metaid = JSON.parse(head.Metadata!.txrecord).txid
					if (metaid !== record.txid) throw new Error(`txid mismatch: ${metaid} !== ${record.txid}`)

					console.info(`${record.txid} found in S3 despite hanging promise`)
					s3CheckResults.set(record.txid, {
						queued: true,
						record: { ...record, content_size: String(head.ContentLength), valid_data: true, last_update_date: new Date() }
					})
				} catch (e) {
					console.error(`${record.txid} confirmed hanging - not fully found in S3.`, String(e))
					s3CheckResults.set(record.txid, {
						queued: false,
						record,
						errorId: 'timeout'
					})
				}
			}))
			const [s3ChecksOk, s3ChecksFailed] = [...s3CheckResults.values()].reduce((acc, result) => (!result.errorId ? ++acc[0] : ++acc[1], acc), [0, 0])
			console.error(`S3 checks ok: ${s3ChecksOk}/${s3CheckResults.size}, failed: ${s3ChecksFailed}/${s3CheckResults.size}`)

			//build final results: promise results + S3 check results + defaults
			const timeoutResults = records.map(record =>
				promiseResults.get(record.txid) ||
				s3CheckResults.get(record.txid) ||
				{ queued: false, record, errorId: 'timeout' }
			)

			resolve(timeoutResults)
		}, downloadTimeout)
	})

	const results = await Promise.race([
		Promise.all(promises),
		timeoutPromise
	]) as Array<{ queued: boolean; record: TxRecord; errorId?: string }>

	//clear timeout if Promise.all resolved first
	if (timeoutId) clearTimeout(timeoutId)

	console.info(`downloadWithChecks completed for ${results.length} records`)
	return results
}


/** exported for test and tools use.
 * `extraMetadata` is merged into the S3 object user-metadata alongside `txrecord`
 * (keys must be lowercase). Used in rechecks to set `shepherd-bypass-notify=1`
 * so minio2mq skips the input queue. */
export const processRecord = async (
	record: TxRecord,
	abortSignal: AbortSignal, //abort signal for cancellation
	sourceStream: SourceStream = chunkTxDataStream,
	extraMetadata?: Record<string, string>,
): Promise<{ queued: boolean; record: TxRecord; errorId?: string }> => {

	const key = record.txid
	let inputStream: ReadableStream | null = null
	let reader: ReadableStreamDefaultReader<Uint8Array> | null = null //holds the lock from sampling through upload drain; cancelled in catch
	let upload: Upload | null = null

	console.debug(`${record.txid} starting processRecord - size: ${record.content_size}`)

	try {
		//get input stream
		console.debug(`${record.txid} getting input stream...`)
		if (sourceStream === gatewayStream) {
			console.debug(`${record.txid} calling gatewayStream`)
			const res = await (sourceStream as typeof gatewayStream)(record.txid, abortSignal)
			inputStream = res
			//gql size unknown (-1): the gateway's content-length is the source of truth
			if (Number(record.content_size) < 0 && res.contentLength) record = { ...record, content_size: res.contentLength.toString() }
		} else {
			console.debug(`${record.txid} calling chunkTxDataStream`)
			const res = await (sourceStream as typeof chunkTxDataStream)(record.txid, record.parent || null, record.parents, abortSignal).catch(e => {
				if (abortSignal.aborted || sourceStream !== chunkTxDataStream) throw e
				console.warn(record.txid, 'nodes failed, falling back to gateway:', String(e))
				return gatewayStream(record.txid, abortSignal)
			})
			if ('byteRange' in res) {
				inputStream = res.stream
				//stamp the byte-range discovered during download. it rides the queue pipeline in the
				//s3 `txrecord` metadata, so sqsFinalHandler doesn't need to recompute it for flagged txs
				record = { ...record, byte_start: res.byteRange.start.toString(), byte_end: res.byteRange.end.toString() }
				//gql size unknown (-1): the discovered byte-range is the source of truth
				if (Number(record.content_size) < 0) record = { ...record, content_size: res.byteRange.dataSize.toString() }
			} else {
				inputStream = res //mock sourceStreams in tests return a bare stream
			}
		}
		console.debug(`${record.txid} input stream obtained, sampling for MIME detection...`)

		//read up to MIME_SAMPLE_SIZE bytes off the stream to sniff the MIME type with `file`/libmagic.
		//we keep this reader for the rest of the function (no releaseLock) so the upload stream below
		//can continue draining the same reader after the sampled bytes - no second reader needed.
		reader = inputStream.getReader()
		const sampleChunks: Uint8Array[] = []
		let sampledBytes = 0
		while (sampledBytes < MIME_SAMPLE_SIZE) {
			if (abortSignal.aborted) throw new Error('aborted')
			const { done, value } = await reader.read()
			if (done) break
			if (value) {
				sampleChunks.push(value)
				sampledBytes += value.byteLength
			}
		}
		const sample = Buffer.concat(sampleChunks.map(c => Buffer.from(c)), sampledBytes)

		//detect MIME via libmagic over stdin (no disk I/O); async so concurrent records don't block the event loop
		const detectedMime = await detectMime(sample)
		const recordMime = record.content_type

		const recordMimeAllowed = recordMime.startsWith('image/') || recordMime.startsWith('video/') || recordMime.startsWith('audio/')

		if (
			detectedMime.startsWith('image')
			|| detectedMime.startsWith('video')
			|| detectedMime.startsWith('audio')
			|| (detectedMime.startsWith('application/octet-stream')
				&& recordMimeAllowed)
		) {
			console.info(record.txid, `proceeding with stream, detectedMime: "${detectedMime}", recordMime: "${recordMime}"`)
		} else {
			try {
				console.info(record.txid, `cancelling stream, detectedMime: "${detectedMime}", recordMime: "${recordMime}"`)
				await reader.cancel('unsupported file type') //reader holds the lock, so cancel inputStream through it
			} catch (e) {
				slackLog(record.txid, 'error cancelling stream', e)
			}
			return {
				queued: false,
				record: {
					...record,
					flagged: false,
					valid_data: false,
					data_reason: 'mimetype',
					content_type: detectedMime,
					last_update_date: new Date(),
				}
			}
		}

		//reconstruct the full stream: replay the sampled bytes, then keep draining the same reader
		const lockedReader = reader // keep typescript happy
		let sampleIndex = 0
		const uploadStream = new ReadableStream<Uint8Array>({
			async pull(controller) {
				if (sampleIndex < sampleChunks.length) {
					controller.enqueue(sampleChunks[sampleIndex++])
					return
				}
				const { done, value } = await lockedReader.read()
				if (done) {
					controller.close()
					return
				}
				if (value) controller.enqueue(value)
			},
			cancel(reason) {
				return lockedReader.cancel(reason)
			},
		})

		//last update before upload. detectedMime supersedes the gql placeholder, and rides the s3 txrecord metadata
		record = { ...record, content_type: detectedMime, valid_data: true, last_update_date: new Date() }

		//create and start S3 upload
		console.debug(`${record.txid} creating S3 upload...`)
		upload = new Upload({
			client: s3client,
			params: {
				Bucket: AWS_INPUT_BUCKET,
				Key: key,
				Body: uploadStream as globalThis.ReadableStream, //fussy types, we want the nodejs iterator version
				ContentType: (detectedMime || record.content_type || 'application/octet-stream').replace(/\r|\n/g, ''),
				Metadata: { ...extraMetadata, txrecord: JSON.stringify(record) } //only lowercase supported in key name!!
			},
			// partSize: default & minimum is 5MB
			queueSize: 1, // that's queueSize * partSize per concurrent upload, up to 100
		})
		console.debug(`${record.txid} S3 upload created, waiting for completion...`)

		//wait for upload completion
		await upload.done()
		console.debug(`${record.txid} S3 upload completed successfully`)

		//verify the uploaded object matches expected content size. upload.done() can
		//resolve fractionally before a just-written object is HEAD-able under load, so a
		//NotFound is retried with backoff before we treat it as a real failure. a size
		//*mismatch* means a real corrupt upload (object exists, wrong size) — fail fast.
		//note: no abort() here. the object either doesn't exist (nothing to abort; a
		//completed single-part PUT can't be aborted anyway) or exists with the right size.
		const VERIFY_ATTEMPTS = 4
		let verified = false
		for (let attempt = 1; attempt <= VERIFY_ATTEMPTS; attempt++) {
			try {
				const head = await s3HeadObject(AWS_INPUT_BUCKET, key)

				const uploadedSize = Number(head.ContentLength)
				const expectedSize = Number(record.content_size)

				//gql size unknown (-1): nothing to verify against, the uploaded data is the source of truth
				if (expectedSize < 0) {
					record = { ...record, content_size: uploadedSize.toString() }
				} else if (uploadedSize !== expectedSize) {
					console.error(`${record.txid} size mismatch: uploaded ${uploadedSize}, expected ${expectedSize}`)
					throw new Error(`Upload size verification failed: ${uploadedSize} !== ${expectedSize} bytes`)
				}

				console.debug(`${record.txid} upload verification successful, uploaded===expected: ${uploadedSize}===${expectedSize} bytes`)
				verified = true
				break
			} catch (verifyErr) {
				const notFound = (verifyErr as { name?: string }).name === 'NotFound'
				if (notFound && attempt < VERIFY_ATTEMPTS) {
					const backoff = 250 * 2 ** (attempt - 1) // 250, 500, 1000ms
					console.warn(`${record.txid} verify HEAD NotFound (attempt ${attempt}/${VERIFY_ATTEMPTS}), retrying in ${backoff}ms`)
					await new Promise(r => setTimeout(r, backoff))
					continue
				}
				console.error(`${record.txid} upload verification failed:`, String(verifyErr))
				throw verifyErr
			}
		}
		if (!verified) throw new Error(`${record.txid} upload verification failed after ${VERIFY_ATTEMPTS} attempts`)

		return {
			queued: true,
			record,
		}

	} catch (e) {
		//abort S3 upload if it was started
		if (upload) {
			try {
				await upload.abort()
				console.info(`Aborted S3 upload for ${key}`)
			} catch (abortError) {
				slackLog(key, 'S3 upload abort failed', abortError)
			}
		}

		//cleanup streams on error - cancel via the reader if it holds the lock, else cancel the stream directly
		try {
			if (reader) {
				await reader.cancel()
			} else if (inputStream) {
				await inputStream.cancel()
			}
		} catch (cleanupError) {
			console.warn(`Cleanup error for ${key}:`, cleanupError)
		}

		//handle specific error types we expect
		if (e instanceof Error) {
			if (/failed: 404\b/.test(e.message)) { //http status only. txids/offsets can contain "404"
				return {
					queued: false,
					record: {
						...record,
						flagged: false,
						valid_data: false,
						data_reason: '404',
						last_update_date: new Date(),
					}
				}
			}
			if (e.message.includes('NO_DATA')) {
				return {
					queued: false,
					record: {
						...record,
						flagged: false,
						valid_data: false,
						data_reason: 'nodata',
						last_update_date: new Date(),
					}
				}
			}
			const errorId = describeError(e)
			console.error(`Failed to process ${record.txid}: ${errorId}`)
			return {
				queued: false,
				record, //n.b. incomplete record
				errorId, //should be retried
			}
		}

		//shouldn't get here
		throw new Error(`Failed to process ${record.txid}: ${e}`)
	}
}
