// Derived from Octo Channel Gateway 7aff1de, Apache-2.0. See resources/licenses/octo-channel-gateway.

export const LIMIT = 1 << 20

export class Writer {
  chunks: Buffer[] = []
  byte(n: number): this {
    this.chunks.push(Buffer.from([n]))
    return this
  }
  u32(n: number): this {
    const b = Buffer.alloc(4)
    b.writeUInt32BE(n)
    this.chunks.push(b)
    return this
  }
  u64(n: bigint): this {
    const b = Buffer.alloc(8)
    b.writeBigUInt64BE(n)
    this.chunks.push(b)
    return this
  }
  string(s: string): this {
    const b = Buffer.from(s)
    if (b.length > 65535) {
      throw new Error('IM_FIELD_TOO_LARGE')
    }
    const h = Buffer.alloc(2)
    h.writeUInt16BE(b.length)
    this.chunks.push(h, b)
    return this
  }
  finish(): Buffer {
    return Buffer.concat(this.chunks)
  }
}
export class Reader {
  offset = 0
  constructor(readonly data: Buffer) {}
  take(n: number): Buffer {
    if (this.offset + n > this.data.length) {
      throw new Error('IM_FRAME_TRUNCATED')
    }
    const value = this.data.subarray(this.offset, this.offset + n)
    this.offset += n
    return value
  }
  byte(): number {
    return this.take(1)[0]
  }
  u32(): number {
    return this.take(4).readUInt32BE()
  }
  u64(): bigint {
    return this.take(8).readBigUInt64BE()
  }
  string(): string {
    return this.take(this.take(2).readUInt16BE()).toString()
  }
  rest(): Buffer {
    return this.take(this.data.length - this.offset)
  }
}
export function frame(kind: number, body: Buffer, flags = 0): Buffer {
  const length: number[] = []
  let n = body.length
  do {
    let b = n % 128
    n = Math.floor(n / 128)
    if (n) {
      b |= 128
    }
    length.push(b)
  } while (n)
  return Buffer.concat([Buffer.from([(kind << 4) | flags, ...length]), body])
}
