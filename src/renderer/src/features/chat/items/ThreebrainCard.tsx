import { useState } from 'react'
import type { AskQuestion, ChatItem, ChatMeta } from '../../../../../shared/types'
import { api } from '../../../lib/api'
import { QuestionCard } from './QuestionCard'

type Reply = Extract<ChatItem, { kind: 'assistant' }>

// Codex offers the pass in its final text, after the turn has closed.
const separator = /[*_`]*\s*[/,|·]\s*[*_`]*/.source
const choices = new RegExp(
  [
    /[*_`]*\bReview\s*\+\s*Simplify/.source,
    'Review',
    'Simplify',
    /(?:or\s+)?[*_`]*No\b[*_`]*/.source
  ].join(separator),
  'i'
)

export function threebrainOffer(reply: Reply): Reply | null {
  const text = reply.markdown.trimEnd()
  const tail = text
    .split(/\n\s*\n/)
    .slice(-2)
    .join('\n\n')
  const match = choices.exec(tail)
  if (!match) return null
  const line = tail.slice(tail.lastIndexOf('\n', match.index) + 1, match.index)
  const after = tail.slice(match.index + match[0].length)
  if (/^\s*>/.test(line) || /^(?:`{3}|~~~)/m.test(after.trimStart())) return null
  if (after.replace(/^[.?!]/, '').trim() && !/threebrain/i.test(tail)) return null

  const before = text.slice(0, text.lastIndexOf(match[0])).trimEnd().replace(/:$/, '')
  return {
    ...reply,
    markdown: [before, after.replace(/^[.?!]/, '').trim()].filter(Boolean).join('\n\n')
  }
}
function question(header: string, question: string, labels: string[]): AskQuestion {
  return {
    header,
    question,
    multiSelect: false,
    options: labels.map((label) => ({ label, description: '' }))
  }
}

const questions = [
  question('Threebrain', 'Which pass would you like?', [
    'Review + Simplify',
    'Review',
    'Simplify',
    'No'
  ]),
  question('Reviewer', 'Who should review? [when: Threebrain = Review + Simplify | Review]', [
    'Fable 5.2',
    'Astra 6.3',
    'Both'
  ]),
  question('Fable effort', 'Fable 5.2 effort [when: Reviewer = Fable 5.2 | Both]', [
    'medium',
    'high',
    'xhigh',
    'max'
  ]),
  question('Astra effort', 'Astra 6.3 effort [when: Reviewer = Astra 6.3 | Both]', [
    'low',
    'medium',
    'high',
    'xhigh'
  ])
]

export function ThreebrainCard({ chat, id }: { chat: ChatMeta; id: string }): React.JSX.Element {
  const [skipped, setSkipped] = useState(false)
  async function submit(answers: Record<string, string> | null): Promise<void> {
    if (!answers) {
      setSkipped(true)
      return
    }
    const text = questions
      .filter((q) => answers[q.question])
      .map((q) => q.header + ': ' + answers[q.question])
      .join('\n')
    await api.chat.send({ chatId: chat.chatId, text, attachments: [], toggles: chat.toggles })
  }
  return (
    <QuestionCard
      chatId={chat.chatId}
      asker="Astra"
      onSubmit={submit}
      item={{ kind: 'question', id, questions, state: skipped ? 'skipped' : 'pending' }}
    />
  )
}
