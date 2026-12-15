import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { describe, test } from 'node:test'
import './_import-test-env-vars'

/* process-video imports constants/s3-read, which throw at module load unless the required env vars
 * are set (above), so set them then dynamic-import the module under test. */
const { mapVideoErrorResult, isRetryableVideoError, resetVideoTempDir } = await import('../src/2-processing/process-video')
const { FfmpegProcessingError } = await import('../src/2-processing/extract-frames')
const { TMP_DIR } = await import('../src/constants')

describe('mapVideoErrorResult', () => {
  test('no-stream maps to corrupt (with or without the "#0")', () => {
    for (const msg of ['Output file does not contain any stream', 'Output file #0 does not contain any stream', '[in#0/mp3 @ 0x1] Codec AVOption skip_frame (Allow frame skipping) is not a decoding option.', 'Error opening input files: End of file']) {
      assert.equal(mapVideoErrorResult(new Error(msg)).data_reason, 'corrupt', msg)
    }
  })

  test('known signatures map to corrupt-maybe', () => {
    const signatures = [
      'Invalid data found when processing input',
      'Error opening filters!',
      'Conversion failed!',
      'Error marking filters as finished',
    ]
    for (const msg of signatures) {
      assert.equal(mapVideoErrorResult(new Error(msg)).data_reason, 'corrupt-maybe', msg)
    }
  })

  test('unknown errors map to corrupt-maybe', () => {
    assert.equal(mapVideoErrorResult(new Error('mystery failure')).data_reason, 'corrupt-maybe')
  })

  test('reads the full stderr when the signature is not on the last line', () => {
    const stderr = [
      '[out#0] Output file does not contain any stream',
      'Error opening output files: Invalid argument',
    ].join('\n')
    const err = new FfmpegProcessingError('Error opening output files: Invalid argument', stderr)
    assert.equal(mapVideoErrorResult(err).data_reason, 'corrupt')
  })
})

describe('isRetryableVideoError', () => {
  test('ENOMEM/ECONNRESET retryable; corrupt signatures not', () => {
    assert.equal(isRetryableVideoError(new Error('spawnSync /bin/sh ENOMEM')), true)
    assert.equal(isRetryableVideoError(new Error('socket hang up ECONNRESET')), true)
    assert.equal(isRetryableVideoError(new Error('Invalid data found when processing input')), false)
    assert.equal(isRetryableVideoError(new Error('Output file does not contain any stream')), false)
  })
})

describe('resetVideoTempDir', () => {
  test('removes orphaned workdirs and leaves an empty temp dir', async () => {
    /* simulate a per-txid workdir left behind by a crash (the per-job finally never ran) */
    const txid = 'sometxid'
    const orphan = TMP_DIR + txid
    await mkdir(orphan, { recursive: true })
    await writeFile(path.join(orphan, txid), Buffer.from([0]))
    await writeFile(path.join(orphan, 'frame-000001.png'), Buffer.from([1]))

    try {
      await resetVideoTempDir()
      const entries = await readdir(TMP_DIR)
      assert.deepEqual(entries, []) // dir is present but empty
    } finally {
      await rm(TMP_DIR, { recursive: true, force: true }) // don't leave artifacts in the working tree
    }
  })
})
