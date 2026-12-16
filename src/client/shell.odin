// What the client calls in the web page's JS layer (web/shell.ts), which owns the WebSocket and the DOM.

package client

foreign import shell "teapartty"

@(default_calling_convention = "contextless")
foreign shell {
    // Sends a protocol message (JSON) to the session's `in` group.
    shell_send :: proc(json: string) ---
    // Replaces the terminal's HTML. The cursor is at `cursor_row` (counting scrollback, 0-based) and `cursor_col`, which
    // is `cursor_offset` UTF-16 units into its line's text. The terminal is `cols` by `rows`, below `scrollback_rows` of
    // history.
    shell_render :: proc(html: string, cursor_row, cursor_col, cursor_offset: int, cursor_visible: bool, cols, rows, scrollback_rows: int) ---
    // Draws the viewport, `cols` by `rows`, all of it if `full`, else only the rows sent until shell_draw_end.
    shell_draw_begin :: proc(cols, rows: int, full: bool) ---
    // One row of the viewport, `count` cells packed as described in cells.odin, whose text is in `text`.
    shell_draw_row :: proc(row: int, cells: [^]u32, count: int, text: string) ---
    // The cursor is at `cursor_col`, `cursor_row` in the viewport, shaped like a `ghostty.Cursor_Style`. The viewport
    // is `scrolled_up` rows above the bottom of `scrollback_rows` of history.
    shell_draw_end :: proc(cursor_col, cursor_row: int, cursor_shown: bool, cursor_style: int, scrolled_up, scrollback_rows: int) ---
    // Control changed: `controller` may now type, under `epoch`.
    shell_control :: proc(controller: string, epoch: int, reason: int) ---
    // The daemon dropped our input with `seq` for `reason` (a `lib.Reject_Reason`).
    shell_rejected :: proc(seq: int, reason: int) ---
}
