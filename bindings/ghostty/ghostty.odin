// Odin bindings for libghostty-vt (v1.0.2).
//
// Links `system:ghostty-vt` by default. To link a specific static archive instead:
//   `-collection:libghostty=/path/to/lib "-define:GHOSTTY_VT_LIB='libghostty:libghostty-vt.a'"`
// For wasm, link the merged object instead (`libghostty-vt.o`, see scripts/build-libghostty.sh).
package ghostty

import "core:c"

GHOSTTY_VT_LIB :: #config(GHOSTTY_VT_LIB, "system:ghostty-vt")

when ODIN_ARCH == .wasm32 || ODIN_ARCH == .wasm64p32 {
    foreign import ghostty_vt {GHOSTTY_VT_LIB}
} else when ODIN_OS == .Darwin {
    // The static archive's SIMD paths (simdutf, highway) are C++.
    foreign import ghostty_vt {GHOSTTY_VT_LIB, "system:c++"}
} else {
    foreign import ghostty_vt {GHOSTTY_VT_LIB, "system:stdc++"}
}

Result :: enum c.int {
    Success        = 0,
    Out_Of_Memory  = -1,
    Invalid_Value  = -2,
    Out_Of_Space   = -3,
    No_Value       = -4,
    IO_Error       = -5,
    Limit_Exceeded = -6,
    Rejected       = -7,
    Unsupported    = -8,
}

Terminal :: distinct rawptr
Formatter :: distinct rawptr
Snapshot_Decoder :: distinct rawptr

Key_Encoder :: distinct rawptr
Key_Event :: distinct rawptr

// A physical key, numbered like libghostty's GhosttyKey (which follows the W3C KeyboardEvent.code names).
Key :: distinct c.int

Key_Action :: enum c.int {
    Release = 0,
    Press   = 1,
    Repeat  = 2,
}

Mod :: enum u16 {
    Shift     = 0,
    Ctrl      = 1,
    Alt       = 2,
    Super     = 3,
    Caps_Lock = 4,
    Num_Lock  = 5,
}
Mods :: bit_set[Mod;u16]

// Bytes that aren't null-terminated.
String :: struct {
    ptr: [^]u8,
    len: c.size_t,
}

// Opaque, we always pass nil to use the library's default allocator.
Allocator :: struct {}

Terminal_Option :: enum c.int {
    Userdata               = 1, // value: rawptr (passed as the pointer itself)
    Write_Pty              = 2, // value: Write_Pty_Fn (passed as the pointer itself)
    Scrollback_Max_Bytes   = 28, // value: ^c.size_t
    Continuation_Max_Bytes = 32, // value: ^c.size_t, needed for snapshots, set before any input
}

// What `ghostty_terminal_get()` reads.
Terminal_Data :: enum c.int {
    Cols            = 1, // out: ^u16
    Rows            = 2, // out: ^u16
    Cursor_X        = 3, // out: ^u16, 0-based column
    Cursor_Y        = 4, // out: ^u16, 0-based row within the active area
    Cursor_Visible  = 7, // out: ^bool (DEC mode 25)
    Scrollback_Rows = 15, // out: ^c.size_t, rows above the active area
}

Formatter_Option :: enum c.int {
    Emit   = 1, // value: ^Formatter_Format
    Unwrap = 2, // value: ^bool
    Trim   = 3, // value: ^bool
    Extras = 5, // value: ^Formatter_Extras
}

// Terminal state the formatter adds to its output. The default is {.Palette, .Style, .Hyperlink}.
Formatter_Extra :: enum u32 {
    Palette          = 0,
    Modes            = 1,
    Scrolling_Region = 2,
    Tabstops         = 3,
    Pwd              = 4,
    Keyboard         = 5,
    Cursor           = 6,
    Style            = 7,
    Hyperlink        = 8,
    Protection       = 9,
    Kitty_Keyboard   = 10,
    Charsets         = 11,
}
Formatter_Extras :: bit_set[Formatter_Extra;u32]

Formatter_Format :: enum c.int {
    Plain = 0,
    VT    = 1,
    HTML  = 2,
}

// Called during terminal_vt_write when the terminal has to answer the program (device status reports, DECRQM, etc.).
// Must not call terminal_vt_write itself.
Write_Pty_Fn :: #type proc "c" (terminal: Terminal, userdata: rawptr, data: [^]u8, len: c.size_t)

@(default_calling_convention = "c", link_prefix = "ghostty_")
foreign ghostty_vt {
    terminal_new :: proc(allocator: ^Allocator, out: ^Terminal, cols, rows: u16) -> Result ---
    terminal_free :: proc(terminal: Terminal) ---
    terminal_set :: proc(terminal: Terminal, option: Terminal_Option, value: rawptr) -> Result ---
    terminal_resize :: proc(terminal: Terminal, cols, rows: u16, cell_width_px, cell_height_px: u32) -> Result ---
    terminal_vt_write :: proc(terminal: Terminal, data: [^]u8, len: c.size_t) ---
    terminal_get :: proc(terminal: Terminal, data: Terminal_Data, out: rawptr) -> Result ---

    formatter_terminal_new :: proc(allocator: ^Allocator, out: ^Formatter, terminal: Terminal) -> Result ---
    formatter_set :: proc(formatter: Formatter, option: Formatter_Option, value: rawptr) -> Result ---
    formatter_format_alloc :: proc(formatter: Formatter, allocator: ^Allocator, out_ptr: ^[^]u8, out_len: ^c.size_t) -> Result ---
    formatter_free :: proc(formatter: Formatter) ---

    snapshot_encode_alloc :: proc(terminal: Terminal, allocator: ^Allocator, out_ptr: ^[^]u8, out_len: ^c.size_t) -> Result ---
    snapshot_decoder_new_buf :: proc(allocator: ^Allocator, out: ^Snapshot_Decoder, ptr: [^]u8, len: c.size_t) -> Result ---
    snapshot_decoder_decode :: proc(decoder: Snapshot_Decoder, out: ^Terminal) -> Result ---
    snapshot_decoder_free :: proc(decoder: Snapshot_Decoder) ---

    // Encodes key events the way the terminal's modes say (cursor key mode, keypad mode, Kitty keyboard flags, ...).
    key_encoder_new :: proc(allocator: ^Allocator, encoder: ^Key_Encoder) -> Result ---
    key_encoder_free :: proc(encoder: Key_Encoder) ---
    key_encoder_set_from_terminal :: proc(encoder: Key_Encoder, terminal: Terminal) -> Result ---
    key_encoder_encode :: proc(encoder: Key_Encoder, event: Key_Event, buf: [^]u8, buf_len: c.size_t, out_written: ^c.size_t) -> Result ---

    key_event_new :: proc(allocator: ^Allocator, event: ^Key_Event) -> Result ---
    key_event_free :: proc(event: Key_Event) ---
    key_event_set_action :: proc(event: Key_Event, action: Key_Action) -> Result ---
    key_event_set_key :: proc(event: Key_Event, key: Key) -> Result ---
    key_event_set_mods :: proc(event: Key_Event, mods: Mods) -> Result ---
    key_event_set_consumed_mods :: proc(event: Key_Event, consumed_mods: Mods) -> Result ---
    // The event borrows the text: it must stay valid until the event is encoded.
    key_event_set_utf8 :: proc(event: Key_Event, utf8: String) -> Result ---
    key_event_set_unshifted_codepoint :: proc(event: Key_Event, codepoint: u32) -> Result ---

    free :: proc(allocator: ^Allocator, ptr: [^]u8, len: c.size_t) ---
}
