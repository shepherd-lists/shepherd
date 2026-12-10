import knexCreate from '../../../libs/utils/knexCreate'
import { TxRecord } from 'shepherd-plugin-interfaces/types'
import { APIAddonUpdateInput, APIAddonUpdateOutput } from 'shepherd-plugin-interfaces'
import { z } from 'zod'
import isEqual from 'lodash/isEqual'
import { getByteRange as getByteRangeOriginal } from '../../../libs/byte-ranges/byteRanges'
import { slackLog } from '../../../libs/utils/slackLog'
import { updateTxtLists } from '../../../libFunctions/updateTxtLists/index'


const knex = knexCreate()

// Zod schema for TxRecord validation
const TxRecordSchema = z.object({
	txid: z.string(),
	content_type: z.string(),
	content_size: z.string(),
	height: z.number().optional(), //optional for data that isn't mined. relevance: dnsr unmined data ref
	flagged: z.boolean().optional().nullable(),
	valid_data: z.boolean().optional().nullable(),
	parent: z.string().optional().nullable(),
	parents: z.array(z.string()).optional().nullable(),
	owner: z.string().optional().nullable(),
	data_reason: z.string().optional().nullable(),
	byte_start: z.string().optional().nullable(),
	byte_end: z.string().optional().nullable(),
	last_update_date: z.union([z.string(), z.date()]).optional().nullable().transform((val) => {
		if (typeof val === 'string') {
			return new Date(val)
		}
		return val
	}),
	flag_type: z.enum(['test', 'matched', 'classified']).optional().nullable(),
	top_score_name: z.string().optional().nullable(),
	top_score_value: z.number().optional().nullable()
})

const RecordsArraySchema = z.array(TxRecordSchema).min(1, 'At least one record is required').max(100, 'Maximum 100 records allowed per request')

const AddonHandlerArgsSchema = z.object({
	addonPrefix: z.string().min(1, 'Addon prefix is required'),
	records: RecordsArraySchema
})

/** addonHandler
 * @description - generic handler for adding/updating txs in the db and txt lists
 * 		- *** N.B. consideration for removing records from the lists is not implemented here ***
 * 		- why? e.g. an addon could mistakenly unflag a record that is 404.
 * 		- solution pending. suggest using manual removal method.
 * @param {Object} input - {addonPrefix: string; records: TxRecord[]}
 * @param {Function} getByteRange - dependency injection for testing
 * @returns {Promise<APIAddonUpdateOutput>} - number of records inserted and flagged, plus list of invalid records
 */
export const addonHandler = async (
	{ addonPrefix, records }: APIAddonUpdateInput,
	//dependency injection for testing
	getByteRange = getByteRangeOriginal,
): Promise<APIAddonUpdateOutput> => {

	/** use zod to check type of records is correct */
	try {
		AddonHandlerArgsSchema.parse({ addonPrefix, records })
	} catch (error) {
		if (error instanceof z.ZodError) {
			throw new Error(`Invalid arguments: ${error.errors.map(e => `${e.path.join('.')}: ${e.message}`).join(', ')}`)
		}
		throw error
	}

	/** plan:
	 * just take the record
	 * check if db needs updating
	 * calc byte-ranges if needed
	 * update txt lists
	 */

	/** pre-process input records */
	const existingRecords = await knex<TxRecord>(`${addonPrefix}_txs`).whereIn('txid', records.map(r => r.txid))

	/** collect invalid flagged state transitions */
	const invalidRecords: { record: TxRecord, msg: string }[] = []

	const updates = await Promise.all(records.map(async (record) => {

		const existingRecord = existingRecords.find(r => r.txid === record.txid)

		/** new record. most likely and basic event */
		if (!existingRecord) {
			if (record.flagged === true) {
				const { txid, parent, parents } = record
				const { start, end } = await getByteRange(txid, parent, parents)
				record.byte_start = start.toString()
				record.byte_end = end.toString()
			}
			record.last_update_date = new Date()
			return record; //updated
		}

		/** flagged=true is final, except a missing byte-range. flagged=false can only be overwritten by flagged=true */
		if (existingRecord.flagged === true) {
			if (record.flagged !== true)
				slackLog(addonHandler.name,
					`Cannot update a flagged record to unflagged: ${record.txid}`,
					JSON.stringify({ existingRecord, record }))
			if (hasValidByteRanges(existingRecord)) return undefined
			const { start, end } = await getByteRange(record.txid, record.parent, record.parents)
			if (start === -1n) return undefined
			return { ...existingRecord, byte_start: start.toString(), byte_end: end.toString(), last_update_date: new Date() }
		}
		if (existingRecord.flagged === false && record.flagged !== true) return undefined

		/** check what updates are needed, options:
		 * none
		 * byte-range (expensive)
		 * other fields
		 */
		const needsByteRange = record.flagged === true && !hasValidByteRanges(existingRecord)
		const fieldsMatch = otherFieldsMatch(existingRecord, record)


		/** short-circuit for no changes */
		if (!needsByteRange && fieldsMatch) {
			return undefined; //not updated
		}

		/** calc byte-range if needed */
		if (needsByteRange) {
			const { txid, parent, parents } = record
			const { start, end } = await getByteRange(txid, parent, parents)
			record.byte_start = start.toString()
			record.byte_end = end.toString()
		}

		record.last_update_date = new Date()

		/** `record` contains all the updates */
		return { ...existingRecord, ...record }

	}))

	/** remove undefined records */
	const updatedRecords = updates.filter(r => r !== undefined)

	/** update db */
	const inserts: string[] = (updatedRecords.length > 0)
		? await knex<TxRecord>(`${addonPrefix}_txs`).insert(updatedRecords).onConflict('txid').merge().returning('txid')
		: []
	console.info(addonHandler.name, `inserted ${inserts.length}/${records.length} records`)

	/** update txt lists. !!only flagged records!! */
	const flagged = updatedRecords.filter(r => r.flagged === true)
	if (flagged.length > 0) await updateTxtLists()

	return {
		inserted: inserts, //array of txids
		flagged: flagged.map(r => r.txid), //array of txids
		invalid: invalidRecords, //array of {record: TxRecord, msg: string}
	}
}

/** helper functions */
const hasValidByteRanges = (record: TxRecord) => {
	//testing start of byte-range is enough
	return !!record.byte_start && record.byte_start !== '-1'
}

const otherFieldsMatch = (existing: TxRecord, incoming: TxRecord) => {
	for (const key in incoming) {
		if (['last_update_date', 'byte_start', 'byte_end'].includes(key))
			continue; //skip these fields
		if (!isEqual(incoming[key as keyof TxRecord], existing[key as keyof TxRecord]))
			return false; //we found an updated value
	}
	return true;
}



