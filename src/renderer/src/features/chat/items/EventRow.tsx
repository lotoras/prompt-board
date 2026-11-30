import { Radio } from 'lucide-react'
import { parseEventLine } from '../../../../../shared/chat'
import type { ChatItem } from '../../../../../shared/types'
import { openChat } from '../openChat'

/** Session events in the master chat: one compact row per session, a click opens its tab. */
export function EventRow({
  item
}: {
  item: Extract<ChatItem, { kind: 'event' }>
}): React.JSX.Element {
  return (
    <div className="evt-group">
      {item.lines.map((line, i) => {
        const { text, chatId } = parseEventLine(line)
        return (
          <button
            key={i}
            type="button"
            className="evt"
            title={chatId ? 'Open this session' : undefined}
            disabled={!chatId}
            onClick={() => chatId && openChat(chatId)}
          >
            <Radio className="i sm" strokeWidth={1.8} />
            <span>{text}</span>
          </button>
        )
      })}
    </div>
  )
}
