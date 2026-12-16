// The client's view of a session i.e. a libghostty terminal rebuilt from the daemon's snapshots and kept up to date
// with its Outputs, plus who has control. Daemon is SSoT, client just updates according to the daemon.

package client

import "core:c"
import "core:encoding/base64"
import "core:encoding/json"
import "core:log"
import "core:reflect"
import "core:strings"

import "bindings:ghostty"
import lib "src:libteapartty"

// Outputs kept while waiting for a snapshot. Older ones are dropped, the snapshot covers them.
HELD_OUTPUTS_MAX :: 1024

Held_Output :: struct {
    seq:   u64,
    bytes: []u8,
}

// Client-side state
Client :: struct {
    user_id:    string,
    is_host:    bool,
    term:       ghostty.Terminal, // nil until the first snapshot
    formatter:  ghostty.Formatter,
    output_seq: u64, // seq of the last Output applied to `term`
    waiting:    bool, // a Snapshot_Request is outstanding
    held:       [dynamic]Held_Output, // Outputs that arrived while waiting, in order
    controller: string,
    epoch:      u64,
    input_seq:  u64,
    dirty:      bool, // `term` changed since the last render
    keys:       ghostty.Key_Encoder,
    key_event:  ghostty.Key_Event, // reused for every key press
    cells:      Cells,
}

// Send message to daemon.
send :: proc(message: $T) {
    data, err := lib.encode(message, context.temp_allocator)
    if err != nil {
        log.errorf("encoding %v failed: %v", typeid_of(T), err)
        return
    }
    shell_send(string(data))
}

// Request a full snapshot from the daemon.
// Asks again while a snapshot hasn't come: the first request is lost if the daemon wasn't connected yet (a session
// that's still starting).
retry_snapshot :: proc(client: ^Client) {
    if client.waiting {send(lib.Snapshot_Request{})}
}

// After reconnecting: Outputs may have been missed, so ask for a snapshot even if one was already requested.
resync :: proc(client: ^Client) {
    client.waiting = false
    request_snapshot(client)
}

request_snapshot :: proc(client: ^Client) {
    if client.waiting {return}
    client.waiting = true
    send(lib.Snapshot_Request{})
}

// Handles one message from the session's `out` group.
handle_message :: proc(client: ^Client, data: []u8) {
    header, err := lib.decode_header(lib.Out_Header, data, context.temp_allocator)
    if err != nil {return}
    if header.version != lib.PROTOCOL_VERSION {
        log.warnf("ignoring a version %d message", header.version)
        return
    }
    // A number that isn't an Out_Message_Type (e.g. an `in` type) would match no case below.
    if !reflect.enum_value_has_name(header.type) {
        log.warnf("ignoring a message of type %d, which isn't sent on `out`", u8(header.type))
        return
    }

    switch header.type {
    case .Output:
        output: lib.Output
        if json.unmarshal(data, &output, allocator = context.temp_allocator) != nil {return}
        bytes, err := base64.decode(output.base64, allocator = context.temp_allocator)
        if err != nil {return}
        handle_output(client, output.seq, bytes)
    case .Snapshot:
        snapshot: lib.Snapshot
        if json.unmarshal(data, &snapshot, allocator = context.temp_allocator) != nil {return}
        if snapshot.target != client.user_id && snapshot.target != "*" {return}
        bytes, err := base64.decode(snapshot.base64, allocator = context.temp_allocator)
        if err != nil {return}
        apply_snapshot(client, snapshot.seq, bytes)
    case .Control_State:
        state: lib.Control_State
        if json.unmarshal(data, &state, allocator = context.temp_allocator) != nil {return}
        delete(client.controller)
        client.controller = strings.clone(state.controller)
        client.epoch = state.epoch
        shell_control(client.controller, int(client.epoch), int(state.reason))
    case .Reject:
        reject: lib.Reject
        if json.unmarshal(data, &reject, allocator = context.temp_allocator) != nil {return}
        if reject.user_id == client.user_id {shell_rejected(int(reject.seq), int(reject.reason))}
    case .Upload_Result, .Session_Ended, .Download_Part:
    // The page shows these.
    case .Presence:
    // TODO: Not sent by the daemon yet.
    case .Invalid:
        log.warn("ignoring a message with no type")
    }
}

// Applies Outputs in seq order. Before the first snapshot, or after a gap, they're held until a snapshot.
handle_output :: proc(client: ^Client, seq: u64, bytes: []u8) {
    if client.term != nil && !client.waiting {
        if seq <= client.output_seq {return}     // already in the snapshot
        if seq == client.output_seq + 1 {
            ghostty.terminal_vt_write(client.term, raw_data(bytes), c.size_t(len(bytes)))
            client.output_seq = seq
            client.dirty = true
            return
        }
        log.warnf("missed Outputs %d to %d, resyncing", client.output_seq + 1, seq - 1)
        request_snapshot(client)
    }
    if len(client.held) >= HELD_OUTPUTS_MAX {
        delete(client.held[0].bytes)
        ordered_remove(&client.held, 0)
    }
    append(&client.held, Held_Output{seq = seq, bytes = make_copy(bytes)})
}

make_copy :: proc(bytes: []u8) -> []u8 {
    copied := make([]u8, len(bytes))
    copy(copied, bytes)
    return copied
}

// Replaces the terminal with a snapshot, then applies the held Outputs that came after it. A snapshot older
// than what we've applied is ignored, but one at the same seq still applies, since a resize sends one.
apply_snapshot :: proc(client: ^Client, seq: u64, bytes: []u8) {
    if client.term != nil && seq < client.output_seq {return}

    decoder: ghostty.Snapshot_Decoder
    if res := ghostty.snapshot_decoder_new_buf(nil, &decoder, raw_data(bytes), c.size_t(len(bytes))); res != .Success {
        log.errorf("reading a snapshot failed: %v", res)
        return
    }
    defer ghostty.snapshot_decoder_free(decoder)
    term: ghostty.Terminal
    if res := ghostty.snapshot_decoder_decode(decoder, &term); res != .Success {
        log.errorf("restoring a snapshot failed: %v", res)
        return
    }
    formatter: ghostty.Formatter
    if res := ghostty.formatter_terminal_new(nil, &formatter, term); res != .Success {
        log.errorf("creating a formatter failed: %v", res)
        ghostty.terminal_free(term)
        return
    }
    format := ghostty.Formatter_Format.HTML
    ghostty.formatter_set(formatter, .Emit, &format)
    // No hyperlinks: the page inserts this HTML as is, and links come from whatever the program prints.
    extras := ghostty.Formatter_Extras{.Palette, .Style}
    ghostty.formatter_set(formatter, .Extras, &extras)

    if client.term != nil {
        ghostty.formatter_free(client.formatter)
        ghostty.terminal_free(client.term)
    }
    client.term, client.formatter = term, formatter
    client.output_seq = seq
    client.waiting = false
    client.dirty = true

    held := client.held[:]
    client.held = {}
    for output in held {
        handle_output(client, output.seq, output.bytes)
        delete(output.bytes)
    }
    delete(held)
}

// Sends keystrokes (already terminal bytes). The daemon decides whether they reach the shell.
send_input :: proc(client: ^Client, bytes: []u8) {
    scroll_to_bottom(client)
    client.input_seq += 1
    encoded := base64.encode(bytes, allocator = context.temp_allocator)
    send(lib.Input{epoch = client.epoch, seq = client.input_seq, base64 = encoded})
}

// Encodes a key press into terminal bytes with libghostty's key encoder, following the terminal's current modes
// (application cursor keys, keypad mode, Kitty keyboard protocol, ...), and sends them. Returns how many bytes it
// sent: 0 when the key produces nothing (e.g. a lone modifier), -1 before the first snapshot.
send_key :: proc(client: ^Client, key: ghostty.Key, mods: ghostty.Mods, text: []u8, unshifted: u32, action: ghostty.Key_Action) -> int {
    if client.term == nil {return -1}
    if client.keys == nil {
        if ghostty.key_encoder_new(nil, &client.keys) != .Success || ghostty.key_event_new(nil, &client.key_event) != .Success {
            log.error("creating the key encoder failed")
            return -1
        }
    }
    ghostty.key_encoder_set_from_terminal(client.keys, client.term)
    event := client.key_event
    ghostty.key_event_set_action(event, action)
    ghostty.key_event_set_key(event, key)
    ghostty.key_event_set_mods(event, mods)
    // Shift that produced the text (e.g. "A") is already in it.
    ghostty.key_event_set_consumed_mods(event, mods & {.Shift} if len(text) > 0 else {})
    ghostty.key_event_set_utf8(event, ghostty.String{ptr = raw_data(text), len = c.size_t(len(text))})
    ghostty.key_event_set_unshifted_codepoint(event, unshifted)

    buffer: [128]u8
    written: c.size_t
    result := ghostty.key_encoder_encode(client.keys, event, raw_data(buffer[:]), len(buffer), &written)
    if result != .Success || written == 0 {return 0}
    send_input(client, buffer[:written])
    return int(written)
}

// The PTY follows the host's window, so only the host sends its size.
send_resize :: proc(client: ^Client, cols, rows: u16) {
    if !client.is_host {return}
    send(lib.Resize{cols = cols, rows = rows})
}

render :: proc(client: ^Client) {
    if !client.dirty || client.term == nil {return}
    client.dirty = false
    if client.cells.enabled {
        render_cells(client)
        return
    }

    html: [^]u8
    length: c.size_t
    if res := ghostty.formatter_format_alloc(client.formatter, nil, &html, &length); res != .Success {
        log.errorf("formatting the terminal failed: %v", res)
        return
    }
    defer ghostty.free(nil, html, length)

    cursor_x, cursor_y: u16
    cursor_visible: bool
    scrollback_rows: c.size_t
    ghostty.terminal_get(client.term, .Cursor_X, &cursor_x)
    ghostty.terminal_get(client.term, .Cursor_Y, &cursor_y)
    ghostty.terminal_get(client.term, .Cursor_Visible, &cursor_visible)
    cols, rows: u16
    ghostty.terminal_get(client.term, .Scrollback_Rows, &scrollback_rows)
    ghostty.terminal_get(client.term, .Cols, &cols)
    ghostty.terminal_get(client.term, .Rows, &rows)
    shell_render(
        string(html[:length]),
        int(scrollback_rows) + int(cursor_y),
        int(cursor_x),
        cursor_text_offset(client, cursor_x, cursor_y),
        cursor_visible,
        int(cols),
        int(rows),
        int(scrollback_rows),
    )
}
