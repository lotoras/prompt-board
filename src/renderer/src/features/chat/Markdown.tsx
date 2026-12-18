import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { CHAT_LINK_PREFIX } from '../../../../shared/chat'
import { isWebUrl } from '../../../../shared/links'
import { openChat } from './openChat'

const REMARK_PLUGINS = [remarkGfm]

const COMPONENTS = {
  a: ({ href, children }: { href?: string; children?: React.ReactNode }) => {
    if (href && isWebUrl(href)) {
      return (
        <a href={href} title={href} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      )
    }
    if (!href?.startsWith(CHAT_LINK_PREFIX)) return <>{children}</>

    return (
      <a
        href={href}
        title="Open this session"
        onClick={(e) => {
          e.preventDefault()
          openChat(href.slice(CHAT_LINK_PREFIX.length))
        }}
      >
        {children}
      </a>
    )
  }
}

export function Markdown({ children }: { children: string }): React.JSX.Element {
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={COMPONENTS}>
      {children}
    </ReactMarkdown>
  )
}
