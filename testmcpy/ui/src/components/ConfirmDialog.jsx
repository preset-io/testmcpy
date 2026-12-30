import React, { useState, useCallback, useEffect, useRef, useId } from 'react'
import { useFocusTrap } from '../hooks/useKeyboardShortcuts'

// Styled replacement for window.confirm(). Render directly with
// onConfirm/onCancel callbacks, or use the useConfirm() hook below for a
// promise-based `if (!(await confirmAction({...}))) return` flow.
// Keyboard behavior matches native confirm(): Escape cancels, and focus
// starts on Cancel (safe default for destructive actions).
export default function ConfirmDialog({ title, message, confirmLabel = 'Delete', onConfirm, onCancel }) {
  const titleId = useId()
  const dialogRef = useRef(null)
  const previousFocus = useRef(document.activeElement)
  useFocusTrap(dialogRef, true)
  useEffect(() => () => previousFocus.current?.focus(), [])

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        onCancel()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [onCancel])

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-0 md:p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="bg-surface-elevated border border-border rounded-none md:rounded-lg p-6 md:max-w-md w-full h-full md:h-auto max-h-full md:max-h-[90vh] overflow-auto [overflow-wrap:anywhere] mx-0 md:mx-4 shadow-xl"
      >
        <h3 id={titleId} className="text-lg font-bold mb-2">{title}</h3>
        <p className="text-text-secondary mb-6">{message}</p>
        <div className="flex flex-wrap justify-end gap-3">
          <button onClick={onCancel} className="btn min-h-[44px] btn-secondary">
            Cancel
          </button>
          <button onClick={onConfirm} className="btn min-h-[44px] btn-primary bg-error hover:bg-error/80">
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

export function useConfirm() {
  const [dialog, setDialog] = useState(null)

  const confirm = useCallback(
    ({ title, message, confirmLabel = 'Delete' }) =>
      new Promise(resolve => {
        setDialog({
          title,
          message,
          confirmLabel,
          onConfirm: () => { setDialog(null); resolve(true) },
          onCancel: () => { setDialog(null); resolve(false) },
        })
      }),
    []
  )

  const confirmElement = dialog ? <ConfirmDialog {...dialog} /> : null
  return [confirm, confirmElement]
}
