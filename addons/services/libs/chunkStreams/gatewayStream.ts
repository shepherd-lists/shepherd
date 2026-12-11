import https from 'node:https'
import { ReadableStream } from 'node:stream/web'
import { min_data_size } from '../constants'
import { waitForHost, pauseHost } from '../utils/rate-limit'



//reuse connections
const agent = new https.Agent({
	keepAlive: true,
	maxSockets: 100,
	maxFreeSockets: 10,
	timeout: 30_000
})
const no_data_timeout = 30_000

const HOST_URL = process.env.HOST_URL!
if (!HOST_URL) throw new Error('HOST_URL is not set')


//export function to destroy agent after tests
export const destroyGatewayAgent = () => agent.destroy()

export const gatewayStream = async (
	txid: string,
	abortSignal: AbortSignal,
	httpsGet = https.get, //dependency injection for testing
): Promise<ReadableStream<Uint8Array> & { contentLength: number | null }> => {
	//try raw endpoint first (no redirects)
	try {
		return await httpsStream(`${HOST_URL}/raw/${txid}`, httpsGet, abortSignal)
	} catch {
		//fallback to regular endpoint
		return httpsStream(`${HOST_URL}/${txid}`, httpsGet, abortSignal)
	}
}

const httpsStream = async (url: string, httpsGet: typeof https.get, abortSignal?: AbortSignal, attempt = 0): Promise<ReadableStream<Uint8Array> & { contentLength: number | null }> => {
	await waitForHost(url, abortSignal)
	return new Promise((resolve, reject) => {
		httpsGet(url, { agent, signal: abortSignal, headers: { 'User-Agent': 'shepherd/1.0' } }, (res) => {
			//handle redirects
			if (res.statusCode && [301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
				res.resume() //discard the body
				return resolve(httpsStream(new URL(res.headers.location, url).href, httpsGet, abortSignal)) //location can be relative, e.g. `//<sandbox>.arweave.net/<txid>`
			}

			//429s pause every request to the host, then retry indefinitely
			if (res.statusCode === 429) {
				const wait = pauseHost(url, res.headers['retry-after'], attempt)
				console.warn(`${url} 429. pausing all requests to ${new URL(url).host} for ${wait}s`)
				res.resume() //discard the body
				return resolve(httpsStream(url, httpsGet, abortSignal, attempt + 1))
			}

			if (res.statusCode !== 200) {
				return reject(new Error(`${url} failed: ${res.statusCode}`, { cause: res }))
			}

			let bytesReceived = 0

			//timeout if no data received within timeout period
			res.setTimeout(no_data_timeout, () => {
				if (bytesReceived < min_data_size) {
					console.warn(`${url} data timeout - only ${bytesReceived} bytes received (< ${min_data_size})`)
					res.destroy(new Error('NO_DATA'))
				} else {
					console.warn(`${url} data timeout - ${bytesReceived} bytes received, ending stream`)
					res.destroy(new Error('GRACEFUL')) // End stream gracefully
				}
			})

			const stream = new ReadableStream({
				type: 'bytes',
				start(controller) {
					res.on('data', (chunk: Buffer) => {
						bytesReceived += chunk.length
						controller.enqueue(new Uint8Array(chunk))
					})
					res.on('end', () => controller.close())
					res.on('error', (err: Error) => {
						if (err.message === 'GRACEFUL') {
							return controller.close() //this would be a partial file, potentially still viewable
						}
						if (err.message === 'NO_DATA' || bytesReceived < min_data_size) {
							return controller.error(new Error('NO_DATA'))
						}
						if (err instanceof Error && err.name === 'AbortError') {
							return controller.error(new Error(abortSignal?.reason ?? 'aborted'))
						}
						controller.error(err)
					})
				},
				cancel(reason) {
					console.info(url, 'cancelled stream, reason:', reason)
					res.destroy(reason)
				}
			})

			//content-length is absent on chunked responses, callers treat null as unknown
			resolve(Object.assign(stream, { contentLength: res.headers['content-length'] ? Number(res.headers['content-length']) : null }))
		}).on('error', reject)
	})
}
