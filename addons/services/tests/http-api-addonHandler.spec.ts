import './_import-test-env-vars'
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from 'node:test'
import { addonHandler } from '../services/http-api/src/addonHandler'
import { TxRecord } from 'shepherd-plugin-interfaces/types'
import knexCreate from '../libs/utils/knexCreate';
import { s3DeleteFolder } from '../libs/utils/s3-services';
import { redis } from '../libs/utils/redis-state'
import { clearTimerHttpApiNodes } from '../libs/utils/update-range-nodes'

const knex = knexCreate()

describe('addonHandler', () => {

	const addonPrefix = 'tests'

	const mockRecord: Partial<TxRecord> = {
		txid: 'test-txid'.padEnd(43, '-'),
		content_type: 'text/plain',
		content_size: '123',
		height: 123,
		// parent: null,
		// parents: undefined,
		// owner: null,
		flagged: true,
		valid_data: true,
		// data_reason: 'unsupported',
		// byte_start: undefined,
		// byte_end: undefined,
		// last_update_date: new Date(),
		// flag_type: undefined,
		// top_score_name: undefined,
		// top_score_value: undefined
	}

	before(async () => {
		await knex.raw(`CREATE TABLE IF NOT EXISTS ${addonPrefix}_txs (txid VARCHAR(43) PRIMARY KEY, content_type VARCHAR(255) NOT NULL, content_size INT NOT NULL, height INT NOT NULL, flagged BOOLEAN, valid_data BOOLEAN, data_reason VARCHAR(255), byte_start VARCHAR(255), byte_end VARCHAR(255), last_update_date TIMESTAMP, flag_type VARCHAR(255), top_score_name VARCHAR(255), top_score_value FLOAT)`)
	})

	after(async () => {
		await knex.raw(`DROP TABLE IF EXISTS ${addonPrefix}_txs`)
		await knex.destroy()
		await s3DeleteFolder(process.env.LISTS_BUCKET!, `${addonPrefix}/`)
		await redis.quit().catch(console.error)
		clearTimerHttpApiNodes()
	})

	it('should invalidate incorrect input', async () => {
		/** test empty addonPrefix */
		try {
			await addonHandler({
				addonPrefix: '',
				records: [mockRecord as TxRecord]
			})
			assert.fail('Should have thrown error for empty addonPrefix')
		} catch (e) {
			assert.ok(e instanceof Error)
			assert.ok(e.message.includes('addonPrefix'))
		}

		/** test too many records */
		const manyRecords = Array(101).fill(mockRecord)
		try {
			await addonHandler({
				addonPrefix,
				records: manyRecords
			})
			assert.fail('Should have thrown error for too many records')
		} catch (e) {
			assert.ok(e instanceof Error)
			assert.ok(e.message.includes('Maximum 100 records'))
		}

		/** test bad record (missing required content fields) */
		try {
			await addonHandler({
				addonPrefix,
				records: [{ txid: 'test-txid-bad-record'.padEnd(43, '-') } as TxRecord]
			})
			assert.fail('Should have thrown error for bad record')
		} catch (e) {
			assert.ok(e instanceof Error)
			assert.ok(e.message.includes('Invalid arguments'))
		}
	})


	it('should process correct input', async () => {
		const counts = await addonHandler({
			addonPrefix,
			records: [mockRecord as TxRecord]
		}, async (txid, parent, parents) => ({ start: -1n, end: -1n, dataStart: -1n, dataSize: -1n })
		)
		assert.equal(counts.inserted.length, 1)
		assert.equal(counts.flagged.length, 1)
		const firstRecord = await knex<TxRecord>(`${addonPrefix}_txs`).where('txid', mockRecord.txid).first()
		assert(firstRecord)
		assert.equal(firstRecord.byte_start, '-1')
		assert.equal(firstRecord.byte_end, '-1')
		assert.equal(firstRecord.flagged, true)

		/** existing flagged record, byte-range still not found: no update */
		const counts2 = await addonHandler({
			addonPrefix,
			records: [mockRecord as TxRecord]
		}, async (txid, parent, parents) => ({ start: -1n, end: -1n, dataStart: -1n, dataSize: -1n })
		)
		assert.equal(counts2.inserted.length, 0)

		/** existing flagged record, byte-range found: only the byte-range is updated */
		const counts3 = await addonHandler({
			addonPrefix,
			records: [{ ...mockRecord, data_reason: 'negligible-data' } as TxRecord]
		}, async (txid, parent, parents) => ({ start: 1n, end: 2n, dataStart: -1n, dataSize: -1n })
		)
		assert.equal(counts3.inserted.length, 1)
		assert.equal(counts3.flagged.length, 1)
		const updatedRecord = await knex<TxRecord>(`${addonPrefix}_txs`).where('txid', mockRecord.txid).first()

		assert(updatedRecord)
		assert.equal(updatedRecord.byte_start, '1')
		assert.equal(updatedRecord.byte_end, '2')
		assert.equal(updatedRecord.data_reason, null)

	})

	it('should never update a "flagged:true" record', async () => {
		/** intial record */
		await addonHandler({
			addonPrefix,
			records: [mockRecord as TxRecord]
		})
		const { flagged, ...withoutFlagged } = mockRecord

		for (const record of [withoutFlagged, { ...mockRecord, flagged: false }, { ...mockRecord, flagged: null }]) {
			const result = await addonHandler({ addonPrefix, records: [record as TxRecord] })
			assert.equal(result.inserted.length, 0)
			assert.equal(result.invalid.length, 0)
		}
		const row = await knex<TxRecord>(`${addonPrefix}_txs`).where('txid', mockRecord.txid).first()
		assert.equal(row?.flagged, true)
	})

	it('should only let "flagged:true" overwrite a "flagged:false" record', async () => {
		const unflagged = { ...mockRecord, txid: 'test-txid-unflagged'.padEnd(43, '-'), flagged: false, byte_start: undefined, byte_end: undefined } as TxRecord
		const getByteRange = async () => ({ start: 1n, end: 2n, dataStart: -1n, dataSize: -1n })
		await addonHandler({ addonPrefix, records: [unflagged] }, getByteRange)
		const { flagged, ...withoutFlagged } = unflagged

		for (const record of [withoutFlagged, { ...unflagged, flagged: null }, { ...unflagged, data_reason: 'negligible-data' }]) {
			const result = await addonHandler({ addonPrefix, records: [record as TxRecord] }, getByteRange)
			assert.equal(result.inserted.length, 0)
		}
		const row = await knex<TxRecord>(`${addonPrefix}_txs`).where('txid', unflagged.txid).first()
		assert.equal(row?.flagged, false)
		assert.equal(row?.data_reason, null)
		assert.equal(row?.byte_start, null)

		const result = await addonHandler({ addonPrefix, records: [{ ...unflagged, flagged: true }] }, getByteRange)
		assert.deepEqual(result.flagged, [unflagged.txid])
		const flaggedRow = await knex<TxRecord>(`${addonPrefix}_txs`).where('txid', unflagged.txid).first()
		assert.equal(flaggedRow?.byte_start, '1')
		assert.equal(flaggedRow?.byte_end, '2')
	})

})

