import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { CHAT_LINK_PREFIX } from '../../../../shared/chat'
import { openChat } from './openChat'

const REMARK_PLUGINS = [remarkGfm]

const COMPONENTS = {
  a: ({ href, children }: { href?: string; children?: React.ReactNode }) => (
    <a
      href={href}
      title={href?.startsWith(CHAT_LINK_PREFIX) ? 'Open this session' : href}
      onClick={(e) => {
        e.preventDefault()
        // The master chat links a session as `#chat=<chatId>`.
        if (href?.startsWith(CHAT_LINK_PREFIX)) openChat(href.slice(CHAT_LINK_PREFIX.length))
      }}
    >
      {children}
    </a>
  )
}

export function Markdown({ children }: { children: string }): React.JSX.Element {
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={COMPONENTS}>
      {children}
    </ReactMarkdown>
  )
}
