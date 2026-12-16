const DB_NAME = 'mon_cahier_audio_v1';
const STORE_NAME = 'podcast_blobs';

interface StoredAudioRecord {
  key: string;
  scriptId: string;
  blob: Blob;
  savedAt: number;
}

function makeKey(roomId: string, lessonId: string): string {
  return `${roomId}__${lessonId}`;
}

function openAudioDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open audio DB'));
  });
}

export async function savePodcastAudio(
  roomId: string,
  lessonId: string,
  scriptId: string,
  blob: Blob
): Promise<void> {
  try {
    const db = await openAudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const record: StoredAudioRecord = {
        key: makeKey(roomId, lessonId),
        scriptId,
        blob,
        savedAt: Date.now(),
      };
      store.put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Graceful fallback if private browsing blocks IndexedDB
  }
}

export async function getPodcastAudio(
  roomId: string,
  lessonId: string,
  expectedScriptId?: string
): Promise<Blob | null> {
  try {
    const db = await openAudioDb();
    const record = await new Promise<StoredAudioRecord | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(makeKey(roomId, lessonId));
      req.onsuccess = () => resolve(req.result as StoredAudioRecord | undefined);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (!record) return null;
    if (expectedScriptId && record.scriptId !== expectedScriptId) {
      return null;
    }
    return record.blob;
  } catch {
    return null;
  }
}

export async function deletePodcastAudio(roomId: string, lessonId: string): Promise<void> {
  try {
    const db = await openAudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.delete(makeKey(roomId, lessonId));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Graceful fallback if IndexedDB is unavailable
  }
}

interface ParsedWav {
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  pcm: Uint8Array;
}

function parseWavBuffer(buffer: ArrayBuffer): ParsedWav {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  // Check RIFF/WAVE header
  if (
    bytes.length >= 44 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x41 && // A
    bytes[10] === 0x56 && // V
    bytes[11] === 0x45 // E
  ) {
    let channels = 1;
    let sampleRate = 24000;
    let bitsPerSample = 16;
    let pcmOffset = 44;
    let pcmLength = bytes.length - 44;

    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const id = String.fromCharCode(
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3]
      );
      const size = view.getUint32(offset + 4, true);
      if (id === 'fmt ' && offset + 24 <= bytes.length) {
        channels = view.getUint16(offset + 10, true) || 1;
        sampleRate = view.getUint32(offset + 12, true) || 24000;
        bitsPerSample = view.getUint16(offset + 22, true) || 16;
      } else if (id === 'data') {
        pcmOffset = offset + 8;
        pcmLength = Math.min(size, bytes.length - pcmOffset);
        break;
      }
      offset += 8 + size + (size % 2);
    }

    return {
      channels,
      sampleRate,
      bitsPerSample,
      pcm: bytes.slice(pcmOffset, pcmOffset + pcmLength),
    };
  }

  // Fallback for raw L16 PCM at 24kHz mono
  return {
    channels: 1,
    sampleRate: 24000,
    bitsPerSample: 16,
    pcm: bytes,
  };
}

export function mergeWavChunks(buffers: ArrayBuffer[]): Blob {
  if (buffers.length === 0) {
    return new Blob([], { type: 'audio/wav' });
  }
  if (buffers.length === 1) {
    return new Blob([buffers[0]], { type: 'audio/wav' });
  }

  const parsed = buffers.map(parseWavBuffer);
  const { channels, sampleRate, bitsPerSample } = parsed[0];
  const bytesPerSample = Math.max(1, bitsPerSample / 8);
  // 180ms clean silence pause between synthesized segments
  const gapFrames = Math.round(sampleRate * 0.18);
  const gapBytes = gapFrames * channels * bytesPerSample;

  let totalPcmBytes = 0;
  parsed.forEach((p, idx) => {
    totalPcmBytes += p.pcm.byteLength;
    if (idx < parsed.length - 1) {
      totalPcmBytes += gapBytes;
    }
  });

  const out = new Uint8Array(44 + totalPcmBytes);
  const view = new DataView(out.buffer);
  const byteRate = sampleRate * channels * bytesPerSample;
  const blockAlign = channels * bytesPerSample;

  // RIFF header
  out.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  view.setUint32(4, 36 + totalPcmBytes, true);
  out.set([0x57, 0x41, 0x56, 0x45], 8); // "WAVE"
  // fmt subchunk
  out.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt "
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  // data subchunk
  out.set([0x64, 0x61, 0x74, 0x61], 36); // "data"
  view.setUint32(40, totalPcmBytes, true);

  let cursor = 44;
  parsed.forEach((p, idx) => {
    out.set(p.pcm, cursor);
    cursor += p.pcm.byteLength;
    if (idx < parsed.length - 1) {
      cursor += gapBytes; // already zero-filled (silence)
    }
  });

  return new Blob([out.buffer], { type: 'audio/wav' });
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}
