import { useState } from 'react'
import { MessageCircleQuestion } from 'lucide-react'
import type { AskQuestion, ChatItem } from '../../../../../shared/types'
import { api } from '../../../lib/api'

type QuestionItem = Extract<ChatItem, { kind: 'question' }>

interface Pick {
  labels: string[]
  other: boolean
  otherText: string
}

const EMPTY: Pick = { labels: [], other: false, otherText: '' }

function answerOf(pick: Pick): string | undefined {
  if (pick.other && pick.otherText.trim()) return pick.otherText.trim()
  if (pick.labels.length) return pick.labels.join(', ')
  return undefined
}

/**
 * A question can end with a show condition: ` [when: <header> = <label> | <label>]`.
 * It is shown only while the earlier question with that header is shown and has one of those
 * labels picked. A trailing " (Recommended)" on a picked label is ignored.
 */
const WHEN = /\s*\[when:\s*(.+?)\s*=\s*(.+?)\s*\]\s*$/

function whenOf(question: string): { text: string; header?: string; values: string[] } {
  const m = WHEN.exec(question)
  if (!m) return { text: question, values: [] }
  return {
    text: question.slice(0, m.index),
    header: m[1],
    values: m[2].split('|').map((v) => v.trim())
  }
}

function visibleQuestions(questions: AskQuestion[], picks: Record<string, Pick>): AskQuestion[] {
  const shown: AskQuestion[] = []
  for (const q of questions) {
    const when = whenOf(q.question)
    if (!when.header) {
      shown.push(q)
      continue
    }
    const parent = shown.find((p) => p.header === when.header)
    const picked = parent ? (picks[parent.question]?.labels ?? []) : []
    if (picked.some((l) => when.values.includes(l.replace(/\s*\(Recommended\)$/, ''))))
      shown.push(q)
  }
  return shown
}

export function QuestionCard({
  chatId,
  item,
  asker = 'Claude',
  onSubmit
}: {
  chatId: string
  item: QuestionItem
  asker?: string
  onSubmit?: (answers: Record<string, string> | null) => Promise<void>
}): React.JSX.Element {
  const [picks, setPicks] = useState<Record<string, Pick>>({})
  const [sent, setSent] = useState(false)

  if (item.state !== 'pending') {
    return (
      <div className="answered-list">
        {item.questions
          .filter((q) => !whenOf(q.question).header || item.answers?.[q.question] !== undefined)
          .map((q) => (
            <div key={q.question} className="answered">
              <MessageCircleQuestion className="i sm" strokeWidth={1.8} />
              <span>{whenOf(q.question).text}</span>
              <b>
                {item.state === 'skipped' ? 'Skipped' : (item.answers?.[q.question] ?? 'Answered')}
              </b>
            </div>
          ))}
        {item.questions.length === 0 && (
          <div className="answered">
            <MessageCircleQuestion className="i sm" strokeWidth={1.8} />
            <b>{item.state === 'skipped' ? 'Skipped' : 'Answered'}</b>
          </div>
        )}
      </div>
    )
  }

  const pickOf = (q: string): Pick => picks[q] ?? EMPTY
  const patch = (q: string, next: Partial<Pick>): void =>
    setPicks((prev) => ({ ...prev, [q]: { ...(prev[q] ?? EMPTY), ...next } }))

  const choose = (q: string, label: string, multi: boolean): void => {
    const cur = pickOf(q)
    if (multi) {
      const labels = cur.labels.includes(label)
        ? cur.labels.filter((l) => l !== label)
        : [...cur.labels, label]
      patch(q, { labels })
    } else {
      patch(q, { labels: [label], other: false })
    }
  }

  const toggleOther = (q: string, multi: boolean): void => {
    const cur = pickOf(q)
    patch(q, { other: !cur.other, ...(multi || cur.other ? {} : { labels: [] }) })
  }

  const shown = visibleQuestions(item.questions, picks)
  const answers: Record<string, string> = {}
  for (const q of shown) {
    const a = answerOf(pickOf(q.question))
    if (a !== undefined) answers[q.question] = a
  }
  const complete = shown.every((q) => answers[q.question] !== undefined)

  const submit = (value: Record<string, string> | null): void => {
    setSent(true)
    const result = onSubmit ? onSubmit(value) : api.chat.answer(chatId, item.id, value)
    void Promise.resolve(result).catch((e) => {
      console.error(e)
      setSent(false)
    })
  }

  return (
    <div className="ask">
      <div className="cx-head">
        <MessageCircleQuestion className="i sm" strokeWidth={1.8} />
        <span>{asker} is asking</span>
        {item.questions[0]?.header && (
          <span className="right">
            <span className="tag">{item.questions[0].header}</span>
          </span>
        )}
      </div>
      {shown.map((q) => {
        const cur = pickOf(q.question)
        return (
          <div key={q.question}>
            <div className="ask-q">{whenOf(q.question).text}</div>
            <div className="ask-opts">
              {q.options.map((o) => (
                <button
                  key={o.label}
                  type="button"
                  className={`opt${cur.labels.includes(o.label) ? ' on' : ''}`}
                  onClick={() => choose(q.question, o.label, q.multiSelect)}
                >
                  <span className="radio" />
                  <span>
                    <div className="opt-label">{o.label}</div>
                    {o.description && <div className="opt-desc">{o.description}</div>}
                  </span>
                </button>
              ))}
              <button
                type="button"
                className={`opt${cur.other ? ' on' : ''}`}
                onClick={() => toggleOther(q.question, q.multiSelect)}
              >
                <span className="radio" />
                <span>
                  <div className="opt-label">Other</div>
                </span>
              </button>
            </div>
            {cur.other && (
              <input
                className="ask-other"
                placeholder="Type a different answer"
                autoFocus
                value={cur.otherText}
                onChange={(e) => patch(q.question, { otherText: e.target.value })}
              />
            )}
          </div>
        )
      })}
      <div className="card-foot">
        <button type="button" className="btn quiet" disabled={sent} onClick={() => submit(null)}>
          Skip
        </button>
        <span className="spacer" />
        <button
          type="button"
          className="btn amber"
          disabled={sent || !complete}
          onClick={() => submit(answers)}
        >
          Send answer
        </button>
      </div>
    </div>
  )
}
