import { useStore } from '../../store'

/** Shows the tab of a chat (links and event rows in the master chat). */
export function openChat(chatId: string): void {
  const s = useStore.getState()
  const chat = s.chats.find((c) => c.chatId === chatId)
  if (!chat) {
    s.showToast('This chat is closed')
    return
  }
  s.setActiveTab(chat.projectKey, chatId)
  s.setView({ kind: 'project', projectKey: chat.projectKey })
}
