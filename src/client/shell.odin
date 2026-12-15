// What the client calls in the web page's JS layer (web/shell.ts), which owns the WebSocket and the DOM.

package client

foreign import shell "teapartty"

@(default_calling_convention = "contextless")
foreign shell {
    // Sends a protocol message (JSON) to the session's `in` group.
    shell_send :: proc(json: string) ---
    // Replaces the terminal's HTML. The cursor is at `cursor_row` (counting scrollback, 0-based) and `cursor_col`. The
    // terminal is `cols` by `rows`, below `scrollback_rows` of history.
    shell_render :: proc(html: string, cursor_row, cursor_col: int, cursor_visible: bool, cols, rows, scrollback_rows: int) ---
    // Draws the viewport, `cols` by `rows` cells packed as described in cells.odin, whose text is in `text`. The cursor
    // is at `cursor_col`, `cursor_row` in the viewport, shaped like a `ghostty.Cursor_Style`. The viewport is
    // `scrolled_up` rows above the bottom of `scrollback_rows` of history.
    shell_draw :: proc(cells: [^]u32, count: int, text: string, cols, rows: int, cursor_col, cursor_row: int, cursor_shown: bool, cursor_style: int, scrolled_up, scrollback_rows: int) ---
    // Control changed: `controller` may now type, under `epoch`.
    shell_control :: proc(controller: string, epoch: int, reason: int) ---
    // The daemon dropped our input with `seq` for `reason` (a `lib.Reject_Reason`).
    shell_rejected :: proc(seq: int, reason: int) ---
}
