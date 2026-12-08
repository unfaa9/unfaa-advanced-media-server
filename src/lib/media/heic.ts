import pLimit from 'p-limit';
import sharp from 'sharp';
import { Worker } from 'worker_threads';
import config from '../../config';
import ProblemError from '../../errors/ProblemError';

// iPhone photos (HEIC/HEIF). sharp's bundled libheif has no HEVC decoder, so the WASM build of
// libheif (`heic-decode`) decodes the primary image and the pixels become a normal JPEG (PNG when
// the image has transparency); processImage then compresses it like any upload. libheif applies
// the HEIF rotation/mirror itself, so the output is upright. The Display P3 colour profile iPhones
// write is carried into the JPEG so colours do not shift.
//
// The WASM decode is synchronous (≈1 s for 12 MP), so it runs in a worker thread and file
// delivery on the main thread never stalls. One decode at a time; the worker exits when idle,
// which also gives back the WASM heap.

const invalid = (detail: string) => new ProblemError('invalid_content', detail);

const IDLE_EXIT_MS = 60_000;
const DECODE_TIMEOUT_MS = 60_000;

// Plain JS: works the same under ts-node-dev, vitest and the compiled dist.
const WORKER_SOURCE = `
const { parentPort, workerData } = require('worker_threads');
const decode = require(workerData.lib);
parentPort.on('message', async ({ buffer, maxPixels }) => {
  try {
    const images = await decode.all({ buffer: Buffer.from(buffer) });
    try {
      const image = images[0];
      if (image.width * image.height > maxPixels) {
        return parentPort.postMessage({ error: 'pixels' });
      }
      const { width, height, data } = await image.decode();
      parentPort.postMessage({ width, height, data }, [data.buffer]);
    } finally {
      images.dispose();
    }
  } catch (e) {
    parentPort.postMessage({ error: String((e && e.message) || e) });
  }
});
`;

type TDecoded = { width: number; height: number; data: Uint8ClampedArray };
type TReply = Partial<TDecoded> & { error?: string };

let worker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
const slot = pLimit(1);

const stopWorker = () => {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  const w = worker;
  worker = null;
  if (w) void w.terminate();
};

const getWorker = () => {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  if (!worker) {
    worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { lib: require.resolve('heic-decode') },
    });
    worker.unref();
  }
  return worker;
};

const decodeInWorker = (input: Buffer) =>
  slot(
    () =>
      new Promise<TDecoded>((resolve, reject) => {
        const w = getWorker();
        const done = () => {
          clearTimeout(timer);
          w.off('message', onMessage);
          w.off('error', onError);
          w.off('exit', onExit);
          if (worker === w) {
            idleTimer = setTimeout(stopWorker, IDLE_EXIT_MS);
            idleTimer.unref();
          }
        };
        const onMessage = (reply: TReply) => {
          done();
          if (reply.error === 'pixels') {
            reject(invalid('image exceeds the pixel limit'));
          } else if (reply.error || !reply.data) {
            reject(invalid('corrupt or unsupported HEIC image'));
          } else {
            resolve(reply as TDecoded);
          }
        };
        const onError = () => {
          done();
          if (worker === w) worker = null;
          reject(invalid('corrupt or unsupported HEIC image'));
        };
        const onExit = () => {
          done();
          if (worker === w) worker = null;
          reject(invalid('HEIC decoder stopped'));
        };
        const timer = setTimeout(() => {
          done();
          stopWorker();
          reject(invalid('HEIC image took too long to decode'));
        }, DECODE_TIMEOUT_MS);
        w.on('message', onMessage);
        w.on('error', onError);
        w.on('exit', onExit);
        w.postMessage({ buffer: input, maxPixels: config.image.maxPixels });
      })
  );

// ---- colour profile ----------------------------------------------------------------------

type TBox = { type: string; start: number; end: number };

const boxes = (buf: Buffer, from: number, to: number): TBox[] => {
  const out: TBox[] = [];
  let i = from;
  while (i + 8 <= to && out.length < 1000) {
    let size = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    let header = 8;
    if (size === 1) {
      if (i + 16 > to) break;
      size = Number(buf.readBigUInt64BE(i + 8));
      header = 16;
    } else if (size === 0) {
      size = to - i;
    }
    if (size < header || i + size > to) break;
    out.push({ type, start: i + header, end: i + size });
    i += size;
  }
  return out;
};

const child = (buf: Buffer, parent: TBox, type: string, skip = 0) =>
  boxes(buf, parent.start + skip, parent.end).find(b => b.type === type);

/** The ICC profile stored in the HEIF item properties (meta/iprp/ipco/colr 'prof' | 'rICC'), if any. */
export const heifIccProfile = (buf: Buffer): Buffer | null => {
  try {
    const meta = boxes(buf, 0, buf.length).find(b => b.type === 'meta');
    if (!meta) return null;
    const iprp = child(buf, meta, 'iprp', 4); // meta is a FullBox
    const ipco = iprp && child(buf, iprp, 'ipco');
    if (!ipco) return null;
    for (const b of boxes(buf, ipco.start, ipco.end)) {
      if (b.type !== 'colr' || b.end - b.start <= 4) continue;
      const kind = buf.toString('latin1', b.start, b.start + 4);
      if (kind === 'prof' || kind === 'rICC') {
        return Buffer.from(buf.subarray(b.start + 4, b.end));
      }
    }
  } catch {
    // a broken property box only costs the colour profile
  }
  return null;
};

const ICC_MARKER = Buffer.from('ICC_PROFILE\0', 'latin1');
const ICC_CHUNK = 65_519; // 65535 − 2 (length) − 12 (marker) − 2 (seq/count)

/** Insert an ICC profile (APP2 segments) right after the JPEG SOI marker. */
export const withJpegIcc = (jpeg: Buffer, icc: Buffer): Buffer => {
  const count = Math.ceil(icc.length / ICC_CHUNK);
  if (!count || count > 255) return jpeg;
  const segments: Buffer[] = [];
  for (let n = 0; n < count; n++) {
    const part = icc.subarray(n * ICC_CHUNK, (n + 1) * ICC_CHUNK);
    const head = Buffer.alloc(4);
    head.writeUInt16BE(0xffe2, 0);
    head.writeUInt16BE(2 + ICC_MARKER.length + 2 + part.length, 2);
    segments.push(head, ICC_MARKER, Buffer.from([n + 1, count]), part);
  }
  return Buffer.concat([jpeg.subarray(0, 2), ...segments, jpeg.subarray(2)]);
};

// ---- convert -----------------------------------------------------------------------------

export type THeicConverted = { data: Buffer; ext: 'jpg' | 'png' };

const hasTransparency = (rgba: Uint8ClampedArray) => {
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) return true;
  return false;
};

/**
 * HEIC/HEIF bytes → a high-quality JPEG (or lossless PNG with transparency) for processImage.
 * Throws `invalid_content` (422) for corrupt files or images over the pixel limit.
 */
export const heicToImage = async (input: Buffer): Promise<THeicConverted> => {
  const { width, height, data } = await decodeInWorker(input);
  const alpha = hasTransparency(data);
  const raw = sharp(Buffer.from(data.buffer, data.byteOffset, data.length), {
    raw: { width, height, channels: 4 },
    limitInputPixels: config.image.maxPixels,
  });
  try {
    if (alpha) return { data: await raw.png().toBuffer(), ext: 'png' };
    const jpeg = await raw.removeAlpha().jpeg({ quality: 95 }).toBuffer();
    const icc = heifIccProfile(input);
    return { data: icc ? withJpegIcc(jpeg, icc) : jpeg, ext: 'jpg' };
  } catch {
    throw invalid('corrupt or unsupported HEIC image');
  }
};

/** Stop the decoder worker (tests / shutdown). */
export const stopHeicWorker = stopWorker;
