# LushView

LushView brings smooth browser-driven animation to Phoenix LiveView.
Describe how values should animate, and LushView handles synchronization
with the backend according to the reconciliation mode you choose. Animations
can respond immediately to an action while LiveView continues to update the
underlying state.

## Keyboard vectors

`createLushKeyboardVectorsHook()` adds held-key directional input to a LiveView
that also uses the `LushActions` hook. Arrow keys are the default; set
`data-key-up`, `data-key-down`, `data-key-left`, and `data-key-right` to browser
`KeyboardEvent.code` values to customize the bindings. Set `data-key-target` and
`data-key-speed` on the hook element to choose the allowed action target and
speed. The hook sends immediate linear or stop requests through the reserved
`lush:action` event, normalizes diagonals, and releases held keys on blur or
page hide.
