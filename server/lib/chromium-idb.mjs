/**
 * Read one value out of a Chromium IndexedDB blob file.
 *
 * Electron apps keep large IndexedDB values as separate files under
 * `IndexedDB/<origin>.indexeddb.blob/<db>/<nn>/<n>`. Each one is a Blink envelope around a V8
 * serialization of the stored JavaScript value, Snappy-compressed when it is big:
 *
 *   ff <blink version> 02 <snappy block>            — compressed wrapper
 *   ff <blink version> [fe <u64 offset> <u32 size>]  — Blink header, optional trailer pointer
 *   ff <v8 version> …                                — what `v8.deserialize` reads
 *
 * Nothing here knows which app wrote the file. No dependency: the raw Snappy format is a few
 * lines, and pulling a native module into a project whose install is `npm i` would be worse.
 */
import v8 from 'node:v8'

function varint(buf, pos) {
  let result = 0
  let shift = 0
  let b
  do {
    if (pos >= buf.length) throw new Error('truncated varint')
    b = buf[pos++]
    result += (b & 0x7f) * 2 ** shift
    shift += 7
  } while (b & 0x80)
  return [result, pos]
}

/** Raw (unframed) Snappy, as Chromium writes it. Throws on anything that does not add up. */
export function snappyDecompress(buf, pos = 0) {
  let len
  ;[len, pos] = varint(buf, pos)
  const out = Buffer.alloc(len)
  let o = 0
  while (pos < buf.length && o < len) {
    const tag = buf[pos++]
    const type = tag & 3
    if (type === 0) {
      let n = tag >> 2
      if (n >= 60) {
        const k = n - 59
        n = buf.readUIntLE(pos, k)
        pos += k
      }
      n += 1
      if (pos + n > buf.length || o + n > len) throw new Error('snappy literal overruns')
      buf.copy(out, o, pos, pos + n)
      pos += n
      o += n
    } else {
      let n
      let off
      if (type === 1) {
        n = ((tag >> 2) & 7) + 4
        off = ((tag >> 5) << 8) | buf[pos++]
      } else if (type === 2) {
        n = (tag >> 2) + 1
        off = buf.readUInt16LE(pos)
        pos += 2
      } else {
        n = (tag >> 2) + 1
        off = buf.readUInt32LE(pos)
        pos += 4
      }
      if (!off || off > o || o + n > len) throw new Error('snappy copy out of range')
      for (let i = 0; i < n; i++, o++) out[o] = out[o - off]
    }
  }
  if (o !== len) throw new Error('snappy stream ended early')
  return out
}

/** The V8 serialization inside a Blink envelope, with the envelope peeled off. */
export function unwrapBlink(raw) {
  let data = raw
  if (data[0] === 0xff && data[2] === 0x02) data = snappyDecompress(data, 3)
  let pos = 0
  // `ff <blink version>` is followed by the trailer pointer or straight by V8's own `ff`; a bare
  // V8 serialization has a value tag in that slot instead.
  if (data[0] === 0xff && (data[2] === 0xfe || data[2] === 0xff)) {
    pos = 2
    if (data[pos] === 0xfe) pos += 1 + 8 + 4 // trailer offset and size
  }
  if (data[pos] !== 0xff) throw new Error('no V8 header where one was expected')
  return data.subarray(pos)
}

/**
 * Deserialize, tolerating a writer one serializer version ahead of this Node.
 *
 * Electron ships a newer V8 than the Node running the colony, and V8 refuses any version it does
 * not know even when the payload uses nothing new. So a refusal is retried once, labelled as the
 * newest version Node accepts. If the payload really does use something new, that retry throws
 * too, and the caller reports it rather than guessing.
 */
export function deserializeV8(body) {
  try {
    return v8.deserialize(body)
  } catch (err) {
    if (body[1] <= 15) throw err
    const relabelled = Buffer.from(body)
    relabelled[1] = 15
    return v8.deserialize(relabelled)
  }
}

export const readIdbBlob = (raw) => deserializeV8(unwrapBlink(raw))
