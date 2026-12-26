import * as React from "react"
import type { MentionedPerson, PromptInputContextValue } from "./prompt-input-types"
import type { PageContext } from "@/lib/embed/embed-page-context"
import { encodeMemberMentionToken } from "@/lib/actor/member-mention-token"
import { encodePageLinkToken } from "@/lib/embed/page-link-token"
import {
  encodeSessionAttachmentToken,
  type SessionAttachmentPayload,
} from "@/lib/attachments/session-attachment-token"

function encodeSlashChip(type: 'role' | 'skill' | 'command', name: string) {
  return `/{${type}:${name}}`
}

/** Append a chip/token when the picker was opened without a typed trigger. */
export function appendComposerToken(text: string, token: string): string {
  // Contenteditable drafts can end with a placeholder newline. Treat that as
  // empty space so the chip stays on the same line after one separating space.
  const base = text.replace(/[\r\n]+$/g, "")
  if (!base) return token
  return /\s$/.test(base) ? `${base}${token}` : `${base} ${token}`
}

function focusComposerAt(textareaRef: PromptInputContextValue["textareaRef"], targetPos: number) {
  setTimeout(() => {
    const editable = textareaRef.current
    if (editable) {
      editable.focus()
      setCursorAtPosition(editable, targetPos)
    }
  }, 10)
}

// Shared cursor-positioning helper for contenteditable
// Walks through the DOM tree to find the target position, accounting for file/role/skill/command chips
function walkToPosition(
  editable: HTMLElement,
  targetPos: number,
): { node: Node; offset: number } | null {
  let currentPos = 0
  let targetNode: Node | null = null
  let targetOffset = 0

  const walk = (node: Node): boolean => {
    if (node.nodeType === Node.TEXT_NODE) {
      const len = node.textContent?.length || 0
      if (currentPos + len >= targetPos) {
        targetNode = node
        targetOffset = targetPos - currentPos
        return true
      }
      currentPos += len
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as HTMLElement

      // Member chip: count as @{member:id|name} length
      if (el.classList.contains("member-chip")) {
        const memberId = el.getAttribute("data-memberid") || ""
        const memberName = el.getAttribute("data-membername") || ""
        const chipLength = encodeMemberMentionToken({ id: memberId, name: memberName }).length
        if (currentPos + chipLength >= targetPos) {
          const nextSibling = node.nextSibling
          if (nextSibling && nextSibling.nodeType === Node.TEXT_NODE) {
            targetNode = nextSibling
            targetOffset = 0
          } else {
            targetNode = node.parentNode
            const children = Array.from(node.parentNode?.childNodes || [])
            targetOffset = children.indexOf(node as ChildNode) + 1
          }
          return true
        }
        currentPos += chipLength
        return false
      }

      // Page-link chip: count full wire token length
      if (el.classList.contains("page-link-chip")) {
        const token = el.getAttribute("data-pagelinktoken") || ""
        const chipLength = token.length
        if (currentPos + chipLength >= targetPos) {
          const nextSibling = node.nextSibling
          if (nextSibling && nextSibling.nodeType === Node.TEXT_NODE) {
            targetNode = nextSibling
            targetOffset = 0
          } else {
            targetNode = node.parentNode
            const children = Array.from(node.parentNode?.childNodes || [])
            targetOffset = children.indexOf(node as ChildNode) + 1
          }
          return true
        }
        currentPos += chipLength
        return false
      }

      // Session attachment chip: count full wire token length
      if (el.classList.contains("session-attachment-chip")) {
        const token = el.getAttribute("data-sessionattachmenttoken") || ""
        const chipLength = token.length
        if (currentPos + chipLength >= targetPos) {
          const nextSibling = node.nextSibling
          if (nextSibling && nextSibling.nodeType === Node.TEXT_NODE) {
            targetNode = nextSibling
            targetOffset = 0
          } else {
            targetNode = node.parentNode
            const children = Array.from(node.parentNode?.childNodes || [])
            targetOffset = children.indexOf(node as ChildNode) + 1
          }
          return true
        }
        currentPos += chipLength
        return false
      }

      // File chip: count as @{filepath} length
      if (el.classList.contains("file-chip")) {
        const filepath = el.getAttribute("data-filepath") || ""
        const chipLength = `@{${filepath}}`.length
        if (currentPos + chipLength >= targetPos) {
          const nextSibling = node.nextSibling
          if (nextSibling && nextSibling.nodeType === Node.TEXT_NODE) {
            targetNode = nextSibling
            targetOffset = 0
          } else {
            targetNode = node.parentNode
            const children = Array.from(node.parentNode?.childNodes || [])
            targetOffset = children.indexOf(node as ChildNode) + 1
          }
          return true
        }
        currentPos += chipLength
        return false
      }

      // Skill chip: count as /{skill:name} length
      if (el.classList.contains("skill-chip")) {
        const skillname = el.getAttribute("data-skillname") || ""
        const chipLength = encodeSlashChip('skill', skillname).length
        if (currentPos + chipLength >= targetPos) {
          const nextSibling = node.nextSibling
          if (nextSibling && nextSibling.nodeType === Node.TEXT_NODE) {
            targetNode = nextSibling
            targetOffset = 0
          } else {
            targetNode = node.parentNode
            const children = Array.from(node.parentNode?.childNodes || [])
            targetOffset = children.indexOf(node as ChildNode) + 1
          }
          return true
        }
        currentPos += chipLength
        return false
      }

      // Role chip: count as /{role:name} length
      if (el.classList.contains("role-chip")) {
        const rolename = el.getAttribute("data-rolename") || ""
        const chipLength = encodeSlashChip('role', rolename).length
        if (currentPos + chipLength >= targetPos) {
          const nextSibling = node.nextSibling
          if (nextSibling && nextSibling.nodeType === Node.TEXT_NODE) {
            targetNode = nextSibling
            targetOffset = 0
          } else {
            targetNode = node.parentNode
            const children = Array.from(node.parentNode?.childNodes || [])
            targetOffset = children.indexOf(node as ChildNode) + 1
          }
          return true
        }
        currentPos += chipLength
        return false
      }

      // Command chip: count as /{command:name} length
      if (el.classList.contains("command-chip")) {
        const commandname = el.getAttribute("data-commandname") || ""
        const chipLength = encodeSlashChip('command', commandname).length
        if (currentPos + chipLength >= targetPos) {
          const nextSibling = node.nextSibling
          if (nextSibling && nextSibling.nodeType === Node.TEXT_NODE) {
            targetNode = nextSibling
            targetOffset = 0
          } else {
            targetNode = node.parentNode
            const children = Array.from(node.parentNode?.childNodes || [])
            targetOffset = children.indexOf(node as ChildNode) + 1
          }
          return true
        }
        currentPos += chipLength
        return false
      }

      // Regular element: walk through children
      for (let i = 0; i < node.childNodes.length; i++) {
        if (walk(node.childNodes[i])) return true
      }
    }
    return false
  }

  walk(editable)
  return targetNode ? { node: targetNode, offset: targetOffset } : null
}

export function setCursorAtPosition(editable: HTMLElement, targetPos: number) {
  try {
    const result = walkToPosition(editable, targetPos)
    if (result) {
      const range = document.createRange()
      const sel = window.getSelection()
      range.setStart(result.node, result.offset)
      range.collapse(true)
      sel?.removeAllRanges()
      sel?.addRange(range)
    }
  } catch (err) {
    console.warn("Failed to set cursor position:", err)
  }
}

// Internal context access - must be used from the PromptInputContext module
// The context is passed as a parameter to avoid circular imports
export function createInsertMention(context: PromptInputContextValue) {
  const insert = createInsertAtToken(context)
  return (person: MentionedPerson) => insert(encodeMemberMentionToken(person))
}

/** `@知识库` as plain text; see `lib/knowledge/knowledge-request`. */
export function createInsertKnowledgeRequest(context: PromptInputContextValue) {
  const insert = createInsertAtToken(context)
  return (label: string) => insert(`@${label}`)
}

/** Replace the `@query` being typed with `token`, or append it. */
function createInsertAtToken(context: PromptInputContextValue) {
  const { text, setText, onMentionClose, textareaRef, mentionStartRef } = context

  return (token: string) => {
    // Find the last valid @ (not part of @{...})
    let lastValidAtIndex = -1
    for (let i = text.length - 1; i >= 0; i--) {
      if (text[i] === '@') {
        const afterAt = text.slice(i + 1)
        const isCompletedAtToken = afterAt.match(/^\{[^}]*\}/)
        if (!isCompletedAtToken) {
          lastValidAtIndex = i
          break
        }
      }
    }

    const mentionText = `${token} `
    if (mentionStartRef.current !== null && lastValidAtIndex !== -1) {
      const beforeAt = text.slice(0, lastValidAtIndex)
      const afterAt = text.slice(lastValidAtIndex)
      const queryEndMatch = afterAt.match(/^@[^\s]*/)
      const queryEnd = queryEndMatch ? queryEndMatch[0].length : 1
      const afterQuery = text.slice(lastValidAtIndex + queryEnd).trimStart()

      const newText = `${beforeAt}${mentionText}${afterQuery}`
      setText(newText)
      focusComposerAt(textareaRef, beforeAt.length + mentionText.length)
    } else {
      const newText = appendComposerToken(text, mentionText)
      setText(newText)
      focusComposerAt(textareaRef, newText.length)
    }

    mentionStartRef.current = null
    onMentionClose?.()
  }
}

export function createInsertFileMention(context: PromptInputContextValue) {
  const { text, setText, onMentionClose, textareaRef, mentionStartRef } = context

  return (filePath: string) => {
    let lastValidAtIndex = -1
    for (let i = text.length - 1; i >= 0; i--) {
      if (text[i] === '@') {
        const afterAt = text.slice(i + 1)
        const isFileMention = afterAt.match(/^\{[^}]*\}/)
        if (!isFileMention) {
          lastValidAtIndex = i
          break
        }
      }
    }

    const mentionText = `@{${filePath}} `
    if (mentionStartRef.current !== null && lastValidAtIndex !== -1) {
      const beforeAt = text.slice(0, lastValidAtIndex)
      const afterAt = text.slice(lastValidAtIndex)
      const queryEndMatch = afterAt.match(/^@[^\s]*/)
      const queryEnd = queryEndMatch ? queryEndMatch[0].length : 1
      const afterQuery = text.slice(lastValidAtIndex + queryEnd)

      const newText = `${beforeAt}${mentionText}${afterQuery}`
      setText(newText)
      focusComposerAt(textareaRef, beforeAt.length + mentionText.length)
    } else {
      const newText = appendComposerToken(text, mentionText)
      setText(newText)
      focusComposerAt(textareaRef, newText.length)
    }

    mentionStartRef.current = null
    onMentionClose?.()
  }
}

export function createInsertSkillMention(context: PromptInputContextValue) {
  const { text, setText, onCommandClose, textareaRef, commandStartRef } = context

  return (skillName: string, type: 'role' | 'skill' | 'command' = 'skill') => {
    let lastValidSlashIndex = -1
    for (let i = text.length - 1; i >= 0; i--) {
      if (text[i] === '/') {
        const afterSlash = text.slice(i + 1)
        const isSkillMention = afterSlash.match(/^\{[^}]*\}/)
        if (!isSkillMention) {
          lastValidSlashIndex = i
          break
        }
      }
    }

    const mentionText = `${encodeSlashChip(type, skillName)} `
    if (commandStartRef.current !== null && lastValidSlashIndex !== -1) {
      const beforeSlash = text.slice(0, lastValidSlashIndex)
      const afterSlash = text.slice(lastValidSlashIndex)
      const queryEndMatch = afterSlash.match(/^\/[^\s]*/)
      const queryEnd = queryEndMatch ? queryEndMatch[0].length : 1
      const afterQuery = text.slice(lastValidSlashIndex + queryEnd)

      const newText = `${beforeSlash}${mentionText}${afterQuery}`
      setText(newText)
      focusComposerAt(textareaRef, beforeSlash.length + mentionText.length)
    } else {
      const newText = appendComposerToken(text, mentionText)
      setText(newText)
      focusComposerAt(textareaRef, newText.length)
    }

    commandStartRef.current = null
    onCommandClose?.()
  }
}

function createInsertPageLink(context: PromptInputContextValue) {
  const { text, setText, textareaRef } = context

  return (page: PageContext) => {
    const mentionText = `${encodePageLinkToken(page)} `
    const trimmed = text.trimEnd()
    const newText = trimmed ? `${trimmed} ${mentionText}` : mentionText
    setText(newText)

    setTimeout(() => {
      const editable = textareaRef.current
      if (editable) {
        editable.focus()
        setCursorAtPosition(editable, newText.length)
      }
    }, 10)
  }
}

export function createInsertHashSessionAttachment(context: PromptInputContextValue) {
  const { text, setText, onHashClose, onMentionClose, textareaRef, hashStartRef, mentionStartRef } = context

  return (attachment: SessionAttachmentPayload) => {
    const mentionText = `${encodeSessionAttachmentToken(attachment)} `

    if (hashStartRef.current !== null) {
      let lastValidHashIndex = -1
      for (let i = text.length - 1; i >= 0; i--) {
        if (text[i] === "#") {
          lastValidHashIndex = i
          break
        }
      }
      if (lastValidHashIndex !== -1) {
        const beforeHash = text.slice(0, lastValidHashIndex)
        const afterHash = text.slice(lastValidHashIndex)
        const queryEndMatch = afterHash.match(/^#[^\s]*/)
        const queryEnd = queryEndMatch ? queryEndMatch[0].length : 1
        const afterQuery = text.slice(lastValidHashIndex + queryEnd)
        const newText = `${beforeHash}${mentionText}${afterQuery}`
        setText(newText)
        focusComposerAt(textareaRef, beforeHash.length + mentionText.length)
      } else {
        const newText = appendComposerToken(text, mentionText)
        setText(newText)
        focusComposerAt(textareaRef, newText.length)
      }
    } else if (mentionStartRef.current !== null) {
      let lastValidAtIndex = -1
      for (let i = text.length - 1; i >= 0; i--) {
        if (text[i] === "@") {
          const afterAt = text.slice(i + 1)
          if (!afterAt.match(/^\{[^}]*\}/)) {
            lastValidAtIndex = i
            break
          }
        }
      }
      if (lastValidAtIndex !== -1) {
        const beforeAt = text.slice(0, lastValidAtIndex)
        const afterAt = text.slice(lastValidAtIndex)
        const queryEndMatch = afterAt.match(/^@[^\s]*/)
        const queryEnd = queryEndMatch ? queryEndMatch[0].length : 1
        const afterQuery = text.slice(lastValidAtIndex + queryEnd)
        const newText = `${beforeAt}${mentionText}${afterQuery}`
        setText(newText)
        focusComposerAt(textareaRef, beforeAt.length + mentionText.length)
      } else {
        const newText = appendComposerToken(text, mentionText)
        setText(newText)
        focusComposerAt(textareaRef, newText.length)
      }
    } else {
      const newText = appendComposerToken(text, mentionText)
      setText(newText)
      focusComposerAt(textareaRef, newText.length)
    }

    hashStartRef.current = null
    mentionStartRef.current = null
    onHashClose?.()
    onMentionClose?.()
  }
}

export function createInsertHashFile(context: PromptInputContextValue) {
  const { text, setText, onHashClose, textareaRef, hashStartRef } = context

  return (filePath: string) => {
    let lastValidHashIndex = -1
    for (let i = text.length - 1; i >= 0; i--) {
      if (text[i] === '#') {
        lastValidHashIndex = i
        break
      }
    }

    // Wire format keeps the @{path} chip token (existing serializer in
    // ChatPanel/editable-with-file-chips already handles it).
    const mentionText = `@{${filePath}} `
    if (hashStartRef.current !== null && lastValidHashIndex !== -1) {
      const beforeHash = text.slice(0, lastValidHashIndex)
      const afterHash = text.slice(lastValidHashIndex)
      const queryEndMatch = afterHash.match(/^#[^\s]*/)
      const queryEnd = queryEndMatch ? queryEndMatch[0].length : 1
      const afterQuery = text.slice(lastValidHashIndex + queryEnd)

      const newText = `${beforeHash}${mentionText}${afterQuery}`
      setText(newText)
      focusComposerAt(textareaRef, beforeHash.length + mentionText.length)
    } else {
      const newText = appendComposerToken(text, mentionText)
      setText(newText)
      focusComposerAt(textareaRef, newText.length)
    }

    hashStartRef.current = null
    onHashClose?.()
  }
}

export type AttachedAgent = {
  id: string
  displayName: string
  /**
   * The pill was put there by the composer, not by the user.
   *
   * Solo sessions (one human, one agent) engage their agent automatically and
   * re-engage it the moment it is removed, so an auto pill carries no intent —
   * anything that reads the pill as a decision has to know the difference.
   */
  auto?: boolean
}

/** Caret rectangle of the `@query` still in the editor, for the fly-to-pill cue. */
function mentionQueryClientRect(editor: HTMLElement | null): DOMRect | null {
  if (!editor || typeof document === "undefined") return null
  const selection = window.getSelection()
  if (!selection?.rangeCount || !selection.isCollapsed) return null
  const node = selection.anchorNode
  if (!node || node.nodeType !== Node.TEXT_NODE || !editor.contains(node)) return null
  const textNode = node as Text
  const upto = textNode.data.slice(0, selection.anchorOffset)
  const match = upto.match(/@([^\s@]*)$/)
  if (!match) return null
  const range = document.createRange()
  range.setStart(textNode, selection.anchorOffset - match[0].length)
  range.setEnd(textNode, selection.anchorOffset)
  const rect = range.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) return null
  return rect
}

export function createInsertAgentMention(
  context: PromptInputContextValue,
  onAttachAgent: (agent: AttachedAgent) => void,
  onPlaced?: (agent: AttachedAgent, placement: { fromRect: DOMRect | null }) => void,
) {
  const { text, setText, onMentionClose, textareaRef, mentionStartRef } = context

  return (agent: AttachedAgent) => {
    const fromRect = mentionQueryClientRect(textareaRef.current)
    let lastValidAtIndex = -1
    for (let i = text.length - 1; i >= 0; i--) {
      if (text[i] === '@') {
        const afterAt = text.slice(i + 1)
        const isFileMention = afterAt.match(/^\{[^}]*\}/)
        if (!isFileMention) {
          lastValidAtIndex = i
          break
        }
      }
    }

    if (mentionStartRef.current !== null && lastValidAtIndex !== -1) {
      const beforeAt = text.slice(0, lastValidAtIndex)
      const afterAt = text.slice(lastValidAtIndex)
      const queryEndMatch = afterAt.match(/^@[^\s]*/)
      const queryEnd = queryEndMatch ? queryEndMatch[0].length : 1
      const afterQuery = text.slice(lastValidAtIndex + queryEnd).trimStart()
      setText(`${beforeAt}${afterQuery}`)
      focusComposerAt(textareaRef, beforeAt.length)
    } else {
      focusComposerAt(textareaRef, text.length)
    }

    try {
      onPlaced?.(agent, { fromRect })
    } catch (err) {
      console.warn("[agent-mention] placement cue failed", err)
    }
    onAttachAgent(agent)
    mentionStartRef.current = null
    onMentionClose?.()
  }
}

// React hooks that wrap the factory functions above
export function useInsertMentionHook(PromptInputContext: React.Context<PromptInputContextValue | null>) {
  const context = React.useContext(PromptInputContext)
  if (!context) {
    throw new Error("useInsertMention must be used within <PromptInput />")
  }

  return React.useCallback(
    (person: MentionedPerson) => createInsertMention(context)(person),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [context.text, context.setText, context.onMentionClose, context.textareaRef, context.mentionStartRef]
  )
}

export function useInsertFileMentionHook(PromptInputContext: React.Context<PromptInputContextValue | null>) {
  const context = React.useContext(PromptInputContext)
  if (!context) {
    throw new Error("useInsertFileMention must be used within <PromptInput />")
  }

  return React.useCallback(
    (filePath: string) => createInsertFileMention(context)(filePath),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [context.text, context.setText, context.onMentionClose, context.textareaRef, context.mentionStartRef]
  )
}

export function useInsertPageLinkHook(PromptInputContext: React.Context<PromptInputContextValue | null>) {
  const context = React.useContext(PromptInputContext)
  if (!context) {
    throw new Error("useInsertPageLink must be used within <PromptInput />")
  }

  return React.useCallback(
    (page: PageContext) => createInsertPageLink(context)(page),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [context.text, context.setText, context.textareaRef]
  )
}

export function useInsertSkillMentionHook(PromptInputContext: React.Context<PromptInputContextValue | null>) {
  const context = React.useContext(PromptInputContext)
  if (!context) {
    throw new Error("useInsertSkillMention must be used within <PromptInput />")
  }

  return React.useCallback(
    (skillName: string, type: 'role' | 'skill' | 'command' = 'skill') => createInsertSkillMention(context)(skillName, type),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [context.text, context.setText, context.onCommandClose, context.textareaRef, context.commandStartRef]
  )
}
