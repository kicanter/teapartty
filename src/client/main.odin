// teapartty.wasm, the browser client. The web page's JS layer (web/shell.ts) owns the WebSocket and the DOM and calls
// the procs exported here.

package client

import "base:runtime"
import "core:log"
import "core:strings"

import "bindings:ghostty"
import lib "src:libteapartty"

// Exports are called from JS without an Odin context, so they all use the one set up in main.
odin_context: runtime.Context
client: Client
buffer: [dynamic]u8

main :: proc() {
    context.logger = log.create_console_logger(lib.log_level())
    odin_context = context
}

// Resize the dynamic byte array buffer.
@(export)
client_buffer :: proc "c" (length: int) -> rawptr {
    context = odin_context
    resize(&buffer, length)
    return raw_data(buffer)
}

// Starts the client for the user whose id is in the buffer, and asks for the current screen.
@(export)
client_init :: proc "c" (length: int, is_host: bool) {
    context = odin_context
    defer free_all(context.temp_allocator)
    client.user_id = strings.clone(string(buffer[:length]))
    client.is_host = is_host
    request_snapshot(&client)
}

// A message (the JSON `data` of a group message) from the session's `out` group is in the buffer.
@(export)
client_message :: proc "c" (length: int) {
    context = odin_context
    defer free_all(context.temp_allocator)
    handle_message(&client, buffer[:length])
}

// A key press: `key` is libghostty's key number, `mods` its modifier bits, `unshifted` the key's codepoint without
// shift, and the text it typed (if any) is in the buffer. Returns the bytes sent (see send_key).
@(export)
client_key :: proc "c" (key: int, mods: int, length: int, unshifted: int, action: int) -> int {
    context = odin_context
    defer free_all(context.temp_allocator)
    return send_key(
        &client,
        ghostty.Key(key),
        transmute(ghostty.Mods)u16(mods),
        buffer[:length],
        u32(unshifted),
        ghostty.Key_Action(action),
    )
}

// Keystrokes, as terminal bytes, are in the buffer.
@(export)
client_input :: proc "c" (length: int) {
    context = odin_context
    defer free_all(context.temp_allocator)
    send_input(&client, buffer[:length])
}

// Resize terminal.
@(export)
client_resize :: proc "c" (cols, rows: int) {
    context = odin_context
    defer free_all(context.temp_allocator)
    send_resize(&client, u16(clamp(cols, 0, int(max(u16)))), u16(clamp(rows, 0, int(max(u16)))))
}

// Host-only: `op` is a `lib.Control_Op`. For `Give`, the user id is in the buffer.
@(export)
client_control :: proc "c" (op: int, length: int) {
    context = odin_context
    defer free_all(context.temp_allocator)
    send(lib.Control_Request{op = lib.Control_Op(op), user_id = string(buffer[:length])})
}

// The page draws the cells itself (see cells.odin) instead of showing HTML.
@(export)
client_use_cells :: proc "c" (enabled: bool) {
    context = odin_context
    client.cells.enabled = enabled
    client.dirty = true
}

// Draw again even though the terminal didn't change (the cursor's color or the focus did).
@(export)
client_redraw :: proc "c" () {
    context = odin_context
    client.dirty = true
}

// The wheel scrolled this viewer's history by `rows` (up if negative).
@(export)
client_scroll :: proc "c" (rows: int) {
    context = odin_context
    defer free_all(context.temp_allocator)
    scroll(&client, rows)
}

// The page reconnected (a new WebSocket), so the screen may be out of date.
@(export)
client_resync :: proc "c" () {
    context = odin_context
    defer free_all(context.temp_allocator)
    resync(&client)
}

// Called every few seconds until the screen first renders, in case the daemon wasn't connected yet.
@(export)
client_retry :: proc "c" () {
    context = odin_context
    defer free_all(context.temp_allocator)
    retry_snapshot(&client)
}

// Called once per animation frame and renders if anything changed.
@(export)
client_render :: proc "c" () {
    context = odin_context
    defer free_all(context.temp_allocator)
    render(&client)
}
