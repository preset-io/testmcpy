import React, { useLayoutEffect, useRef } from 'react'

// Native modal stacking keeps the underlying selection inert and restores
// focus when returning from Debug to details, then to the tool list.
export default function ExplorerDialog({ label, onClose, dismissOutside, children }) {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const dialog = ref.current
    dialog.showModal()
    return () => dialog.close()
  }, [])

  return (
    <dialog
      ref={ref}
      aria-label={label}
      onCancel={event => {
        event.preventDefault()
        onClose()
      }}
      onClick={event => {
        if (dismissOutside && event.target === event.currentTarget) onClose()
      }}
      className="fixed inset-0 m-0 w-full max-w-none h-dvh max-h-none bg-black/50 text-text-primary flex items-center justify-center p-0 md:p-4 backdrop:bg-transparent"
    >
      {children}
    </dialog>
  )
}
