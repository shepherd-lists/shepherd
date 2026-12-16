import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'

const NON_RETRYABLE_FFMPEG_ERRORS = [
  'does not contain any stream', // ffmpeg dropped the "Output file #0" prefix after v5.x; match the stable tail
  'is not a decoding option', // amd64 ffmpeg 7.1: -skip_frame on an audio-only input
  'Error opening input files: End of file', // truncated/empty input
  'Invalid data found when processing input',
  'No such file or directory',
  'Conversion failed!',
  'Error opening filters!',
  'Error marking filters as finished',
]
export const NO_FRAMES_EXTRACTED = 'No frames extracted'

export class FfmpegProcessingError extends Error {
  constructor(message: string, public readonly stderr: string) {
    super(message)
    this.name = 'FfmpegProcessingError'
  }
}

const parseFfmpegErrorMessage = (stderr: string) => {
  const trimmed = stderr.trim()
  if (!trimmed) return 'ffmpeg failed'
  const lines = trimmed.split('\n').map(line => line.trim()).filter(Boolean)
  const relevant = lines[lines.length - 1] ?? trimmed
  return relevant
}

/**
 * Full diagnostic text for classification. `parseFfmpegErrorMessage` only keeps the last stderr
 * line, but the useful signature is often NOT on the last line (e.g. a no-stream failure ends with
 * "Error opening output files: Invalid argument"). Classify against the parsed message AND the raw
 * stderr so a corrupt video isn't misread as retryable and looped to the DLQ.
 */
export const ffmpegErrorText = (error: unknown): string => {
  if (error instanceof FfmpegProcessingError) {
    return [error.message, error.stderr].filter(Boolean).join('\n')
  }
  return (error as Error)?.message ?? ''
}

export const isRetryableFfmpegError = (error: unknown) => {
  const text = ffmpegErrorText(error)
  if (text.includes('ENOMEM')) return true
  if (text.includes(NO_FRAMES_EXTRACTED)) return false
  return !NON_RETRYABLE_FFMPEG_ERRORS.some(item => text.includes(item))
}

/**
 * Run ffmpeg with the given args, then collect the `frame-*.png` files it wrote into `outputDir`.
 * Shared by video keyframe extraction and GIF full-frame extraction — only the args differ.
 */
const runFfmpegFrameExtraction = async (
  args: string[],
  outputDir: string,
): Promise<string[]> => {
  const stderrChunks: string[] = []
  await new Promise<void>((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] })

    child.stderr.on('data', chunk => {
      stderrChunks.push(chunk.toString())
    })

    child.on('error', reject)
    child.on('close', code => {
      if (code === 0) {
        resolve()
        return
      }
      const stderr = stderrChunks.join('')
      console.error(stderr)
      reject(new FfmpegProcessingError(parseFfmpegErrorMessage(stderr), stderr))
    })
  })

  const files = await readdir(outputDir)
  const frames = files
    .filter(file => file.startsWith('frame-') && file.endsWith('.png'))
    .sort((a, b) => a.localeCompare(b))
    .map(file => path.join(outputDir, file))

  if (frames.length === 0) {
    throw new Error(NO_FRAMES_EXTRACTED)
  }

  return frames
}

export const extractKeyframes = async (
  videoPath: string,
  outputDir: string,
): Promise<string[]> => runFfmpegFrameExtraction([
  '-hide_banner',
  '-loglevel',
  'error',
  '-skip_frame',
  'nokey',
  '-i',
  videoPath,
  '-vf',
  'select=key', // vp9 decoder ignores -skip_frame
  '-fps_mode',
  'vfr',
  '-frame_pts',
  '1',
  path.join(outputDir, 'frame-%06d.png'),
], outputDir).catch(error => {
  if (error.message !== NO_FRAMES_EXTRACTED) throw error
  // e.g. edit-list trimmed mov whose only keyframe is in the discarded pre-roll: decode every frame
  return runFfmpegFrameExtraction([
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    videoPath,
    '-vf',
    `select='key+isnan(prev_selected_t)+gte(t-prev_selected_t,6)'`, // keyframes + first frame + every 6s
    '-fps_mode',
    'vfr',
    '-frame_pts',
    '1',
    path.join(outputDir, 'frame-%06d.png'),
  ], outputDir)
})

/**
 * Extract *every* frame of a GIF as PNGs. Unlike video keyframe extraction there is no
 * `-skip_frame nokey` — a plain decode dumps all frames in order, so an animated GIF is classified
 * frame by frame rather than as a single still.
 */
export const extractGifFrames = async (
  gifPath: string,
  outputDir: string,
): Promise<string[]> => runFfmpegFrameExtraction([
  '-hide_banner',
  '-loglevel',
  'error',
  '-i',
  gifPath,
  '-fps_mode',
  'vfr',
  path.join(outputDir, 'frame-%06d.png'),
], outputDir)

