// Derived from Octo Channel Gateway 7aff1de, Apache-2.0. See resources/licenses/octo-channel-gateway.
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { wukongSessionKey, decodeWukongPayload } from './wukong-crypto'
import WebSocket from 'ws'
import { Reader, Writer, frame, LIMIT } from './wukong-packet'
import { ImConnectionError, wukongConnectionFailure } from './wukong-error'

export type WukongSessionEndpoint = {
  robot_id: string
  im_token: string
  ws_url: string
}

export type ImMessage = {
  messageId: string
  messageSeq: number
  fromUid: string
  channelId: string
  channelType: number
  timestamp: number
  payload: Record<string, unknown>
}
export class WukongConnection {
  #socket?: WebSocket
  #closing?: Promise<void>
  #key?: Buffer
  #iv?: Buffer
  #version = 0
  #buffer = Buffer.alloc(0)
  #heartbeat?: NodeJS.Timeout
  #awaitingPong = false
  #closed = false
  #ready = false
  constructor(
    readonly onMessage: (message: ImMessage) => Promise<boolean>,
    readonly onDisconnect: (error: Error) => void
  ) {}
  get connected(): boolean {
    return this.#ready && this.#socket?.readyState === WebSocket.OPEN
  }
  async connect(registration: WukongSessionEndpoint): Promise<void> {
    if (this.#socket) {
      throw new Error('IM_ALREADY_CONNECTED')
    }
    const keys = generateKeyPairSync('x25519')
    const publicKey = keys.publicKey
      .export({ format: 'der', type: 'spki' })
      .subarray(-32)
      .toString('base64')
    const socket = new WebSocket(registration.ws_url, {
      maxPayload: LIMIT,
      handshakeTimeout: 15_000,
      followRedirects: false
    })
    this.#socket = socket
    let failure: Error | undefined
    const armHeartbeat = (awaitingPong = false) => {
      clearTimeout(this.#heartbeat)
      this.#awaitingPong = awaitingPong
      this.#heartbeat = setTimeout(() => {
        if (awaitingPong) {
          this.#ready = false
          failure = new ImConnectionError('IM_HEARTBEAT_TIMEOUT', true)
          socket.terminate()
        } else if (this.connected) {
          socket.send(Buffer.from([7 << 4]))
          armHeartbeat(true)
        }
      }, 10_000).unref()
    }
    await new Promise<void>((resolve, reject) => {
      let ready = false
      const timeout = setTimeout(() => {
        failure = new ImConnectionError('IM_CONNECT_TIMEOUT', true)
        socket.terminate()
        reject(failure)
      }, 15_000)
      socket.on('open', () =>
        socket.send(
          frame(
            1,
            new Writer()
              .byte(4)
              .byte(0)
              .string(`${randomUUID()}W`)
              .string(registration.robot_id)
              .string(registration.im_token)
              .u64(BigInt(Date.now()))
              .string(publicKey)
              .finish()
          )
        )
      )
      socket.on('error', () => {
        failure ??= new ImConnectionError('IM_WS_ERROR', true)
        if (!ready) {
          clearTimeout(timeout)
          reject(failure)
        }
      })
      socket.on('close', () => {
        this.#ready = false
        clearTimeout(timeout)
        if (this.#heartbeat) {
          clearTimeout(this.#heartbeat)
        }
        const error = failure ?? new ImConnectionError('IM_DISCONNECTED', true)
        if (!ready) {
          reject(error)
        } else if (!this.#closed) {
          this.onDisconnect(error)
        }
      })
      socket.on('message', (data, binary) => {
        try {
          if (!binary) {
            throw new Error('IM_BINARY_REQUIRED')
          }
          const bytes = Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.isBuffer(data)
              ? data
              : Buffer.from(data)
          this.#buffer = Buffer.concat([this.#buffer, bytes])
          if (this.#buffer.length > LIMIT) {
            throw new Error('IM_FRAME_TOO_LARGE')
          }
          while (this.#buffer.length) {
            const header = this.#buffer[0],
              kind = header >> 4
            if (kind === 7 || kind === 8) {
              this.#buffer = this.#buffer.subarray(1)
              if (kind === 7) {
                socket.send(Buffer.from([8 << 4]))
              } else if (ready) {
                armHeartbeat()
              }
              continue
            }
            let length = 0,
              multiplier = 1,
              offset = 1,
              complete = false
            for (; offset < this.#buffer.length && offset <= 4; offset++) {
              const n = this.#buffer[offset]
              length += (n & 127) * multiplier
              multiplier *= 128
              if (!(n & 128)) {
                offset++
                complete = true
                break
              }
            }
            if (!complete) {
              if (offset > 4) {
                throw new Error('IM_LENGTH_INVALID')
              }
              break
            }
            if (length > LIMIT) {
              throw new Error('IM_FRAME_TOO_LARGE')
            }
            if (this.#buffer.length < offset + length) {
              break
            }
            const reader = new Reader(this.#buffer.subarray(offset, offset + length))
            this.#buffer = this.#buffer.subarray(offset + length)
            if (kind === 2 && !ready) {
              if (header & 1) {
                this.#version = reader.byte()
              }
              reader.u64()
              const reason = reader.byte()
              if (reason !== 1) {
                throw wukongConnectionFailure('CONNECT_REJECTED', reason)
              }
              const remoteKey = reader.string()
              const salt = reader.string()
              if (this.#version >= 4) {
                reader.u64()
              }
              this.#key = wukongSessionKey(keys.privateKey, remoteKey, salt)
              this.#iv = Buffer.from(salt).subarray(0, 16)
              ready = true
              this.#ready = true
              clearTimeout(timeout)
              armHeartbeat()
              resolve()
            } else if (kind === 9) {
              throw wukongConnectionFailure('SERVER_DISCONNECTED', reader.byte())
            } else if (!ready) {
              throw new Error('IM_HANDSHAKE_REQUIRED')
            } else if (kind === 5) {
              this.#receive(reader, registration.robot_id)
              if (!this.#awaitingPong) {
                armHeartbeat()
              }
            }
          }
        } catch (error) {
          this.#ready = false
          failure = error instanceof Error ? error : new Error('IM_PROTOCOL_ERROR')
          clearTimeout(timeout)
          if (!ready) {
            reject(failure)
          }
          socket.terminate()
        }
      })
    })
    if (!this.connected) {
      throw failure ?? new ImConnectionError('IM_DISCONNECTED', true)
    }
  }
  #receive(reader: Reader, ownUid: string): void {
    const key = this.#key
    const iv = this.#iv
    if (!key || !iv) {
      throw new Error('IM_NOT_READY')
    }
    const setting = reader.byte(),
      msgKey = reader.string(),
      fromUid = reader.string(),
      channelId = reader.string(),
      channelType = reader.byte()
    if (this.#version >= 3) {
      reader.u32()
    }
    const clientNo = reader.string(),
      messageId = reader.u64(),
      messageSeq = reader.u32(),
      timestamp = reader.u32()
    if (setting & 8) {
      reader.string()
    }
    const encrypted = reader.rest().toString()
    const payload = decodeWukongPayload(
      encrypted,
      `${messageId}${messageSeq}${clientNo}${timestamp}${fromUid}${channelId}${channelType}`,
      msgKey,
      key,
      iv
    )
    const message: ImMessage = {
      messageId: messageId.toString(),
      messageSeq,
      fromUid,
      channelId: channelType === 1 ? fromUid : channelId,
      channelType,
      timestamp,
      payload
    }
    const ack = (accepted: boolean) => {
      if (accepted && this.connected) {
        this.#socket?.send(frame(6, new Writer().u64(messageId).u32(messageSeq).finish()))
      }
    }
    if (fromUid === ownUid) {
      ack(true)
      return
    }
    // Reconnect without an ACK if the inbox did not confirm a durable write.
    void this.onMessage(message)
      .then(ack)
      .catch(() => {
        this.#ready = false
        this.#socket?.terminate()
      })
  }
  close(): Promise<void> {
    if (this.#closing) {
      return this.#closing
    }
    this.#closed = true
    this.#ready = false
    if (this.#heartbeat) {
      clearTimeout(this.#heartbeat)
    }
    const socket = this.#socket
    this.#closing =
      !socket || socket.readyState === WebSocket.CLOSED
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            socket.once('close', resolve)
            socket.terminate()
          })
    return this.#closing
  }
}
