import { Bot, Check, GitBranch, UserRound } from 'lucide-react'
import { EFFORT_LEVELS, MODEL_OPTIONS } from '../../../../../shared/chat'
import type { AccountInfo, ChatAgent, ClaudeAccountId, EffortLevel } from '../../../../../shared/types'
import { Popover } from './Popover'
import { EFFORT_DESCRIPTIONS, modelColor } from './pickerData'

export function EffortTicks({
  effort,
  levels = EFFORT_LEVELS
}: {
  effort: EffortLevel
  levels?: EffortLevel[]
}): React.JSX.Element {
  const idx = levels.indexOf(effort)
  return (
    <span className="ticks" aria-hidden="true" style={{ color: `var(--e-${effort})` }}>
      {levels.map((level, i) => (
        <i key={level} className={i <= idx ? '' : 'off'} />
      ))}
    </span>
  )
}

interface PickerProps {
  anchor: HTMLElement | null
  started: boolean
  onClose: () => void
}

const foot = (started: boolean): string =>
  started ? 'Applies from your next message.' : 'Used when the chat starts.'

export function ModelPopover({
  anchor,
  started,
  current,
  onPick,
  onClose
}: PickerProps & { current: string; onPick: (id: string) => void }): React.JSX.Element {
  return (
    <Popover anchor={anchor} onClose={onClose}>
      {MODEL_OPTIONS.map((m) => (
        <button
          key={m.id}
          type="button"
          role="menuitem"
          className={`pop-item${current === m.id ? ' sel' : ''}`}
          onClick={() => onPick(m.id)}
        >
          <span className="mdot" style={{ background: modelColor(m.id) }} />
          <span className="pi-main">
            <div>{m.name}</div>
            <div className="pi-desc">{m.description}</div>
          </span>
          <span className="check">
            <Check className="i sm" strokeWidth={1.8} />
          </span>
        </button>
      ))}
      <div className="pop-foot">{foot(started)}</div>
    </Popover>
  )
}

export function EffortPopover({
  anchor,
  started,
  current,
  levels = EFFORT_LEVELS,
  onPick,
  onClose
}: PickerProps & {
  current: EffortLevel
  levels?: EffortLevel[]
  onPick: (e: EffortLevel) => void
}): React.JSX.Element {
  return (
    <Popover anchor={anchor} onClose={onClose}>
      {levels.map((level) => (
        <button
          key={level}
          type="button"
          role="menuitem"
          className={`pop-item${current === level ? ' sel' : ''}`}
          onClick={() => onPick(level)}
        >
          <EffortTicks effort={level} levels={levels} />
          <span className="pi-main">
            <div>{level}</div>
            <div className="pi-desc">{EFFORT_DESCRIPTIONS[level]}</div>
          </span>
          <span className="check">
            <Check className="i sm" strokeWidth={1.8} />
          </span>
        </button>
      ))}
      <div className="pop-foot">{foot(started)}</div>
    </Popover>
  )
}

/** What a new chat starts with: a Claude account, or Codex. */
export type StartChoice = { agent: 'claude'; account: ClaudeAccountId } | { agent: 'codex' }

export function AccountPopover({
  anchor,
  accounts,
  current,
  agent,
  codexAvailable,
  onPick,
  onClose
}: {
  anchor: HTMLElement | null
  accounts: AccountInfo[]
  current: ClaudeAccountId
  agent: ChatAgent
  codexAvailable: boolean
  onPick: (choice: StartChoice) => void
  onClose: () => void
}): React.JSX.Element {
  return (
    <Popover anchor={anchor} onClose={onClose}>
      {accounts.map((a) => (
        <button
          key={a.id}
          type="button"
          role="menuitem"
          disabled={!a.available}
          className={`pop-item${agent === 'claude' && current === a.id ? ' sel' : ''}`}
          onClick={() => onPick({ agent: 'claude', account: a.id })}
        >
          <UserRound className="i sm" strokeWidth={1.8} />
          <span className="pi-main">{a.label}</span>
          {!a.available && <span className="pi-desc">Not set up on this device</span>}
          <span className="check">
            <Check className="i sm" strokeWidth={1.8} />
          </span>
        </button>
      ))}
      <button
        type="button"
        role="menuitem"
        disabled={!codexAvailable}
        className={`pop-item${agent === 'codex' ? ' sel' : ''}`}
        onClick={() => onPick({ agent: 'codex' })}
      >
        <Bot className="i sm" strokeWidth={1.8} />
        <span className="pi-main">Codex</span>
        {!codexAvailable && <span className="pi-desc">Not set up on this device</span>}
        <span className="check">
          <Check className="i sm" strokeWidth={1.8} />
        </span>
      </button>
    </Popover>
  )
}

export function BasePopover({
  anchor,
  branches,
  current,
  onPick,
  onClose
}: {
  anchor: HTMLElement | null
  branches: string[]
  current: string
  onPick: (branch: string) => void
  onClose: () => void
}): React.JSX.Element {
  return (
    <Popover anchor={anchor} onClose={onClose}>
      {branches.map((b, i) => (
        <button
          key={b}
          type="button"
          role="menuitem"
          className={`pop-item${current === b ? ' sel' : ''}`}
          onClick={() => onPick(b)}
        >
          <GitBranch className="i sm" strokeWidth={1.8} />
          <span className="pi-main mono" style={{ fontSize: 12 }}>
            {b}
          </span>
          {i === 0 && <span className="pi-desc">current</span>}
          <span className="check">
            <Check className="i sm" strokeWidth={1.8} />
          </span>
        </button>
      ))}
    </Popover>
  )
}
