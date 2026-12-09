// Parses standalone chat control commands (/stop, /cancel) before messages enter the agent session queue.

export function parseOctoStopCommand(msg: {
  text: string
  channelType: 1 | 2 | 5
  mentioned: boolean
}): boolean {
  let text = msg.text.trim()
  if (msg.channelType !== 1) {
    if (!msg.mentioned) {
      return false
    }
    text = text.replace(/^(?:@\S+\s*)+/, '').trim()
  }
  return text === '/stop' || text === '/cancel'
}
