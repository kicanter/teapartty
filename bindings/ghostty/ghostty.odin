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

// What a renderer reads: a copy of the terminal's viewport, updated from the terminal once per frame.
Render_State :: distinct rawptr
Row_Iterator :: distinct rawptr
Row_Cells :: distinct rawptr
// A cell, packed; read with cell_get.
Cell :: distinct u64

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
    Scrollbar       = 9, // out: ^Scrollbar
    Scrollback_Rows = 15, // out: ^c.size_t, rows above the active area
}

// Where the viewport is in the scrollable area (the scrollback and the active area), in rows.
Scrollbar :: struct {
    total:  u64,
    offset: u64, // of the viewport's top row
    len:    u64, // rows in the viewport
}

Scroll_Viewport_Tag :: enum c.int {
    Top    = 0,
    Bottom = 1, // the active area
    Delta  = 2, // up is negative
}

Scroll_Viewport :: struct {
    tag:   Scroll_Viewport_Tag,
    value: struct #raw_union {
        delta:    int,
        _padding: [2]u64,
    },
}

Color_Rgb :: struct {
    r, g, b: u8,
}

Render_State_Data :: enum c.int {
    Cols         = 1, // out: ^u16
    Rows         = 2, // out: ^u16
    Dirty        = 3, // out: ^Render_State_Dirty
    Row_Iterator = 4, // out: ^Row_Iterator, populates one made with row_iterator_new
    Cursor       = 18, // out: ^Render_State_Cursor
}

// What changed since the dirty state was last set (cleared): nothing, some rows (each row says), or everything.
Render_State_Dirty :: enum c.int {
    False   = 0,
    Partial = 1,
    Full    = 2,
}

// What render_state_set sets.
Render_State_Option :: enum c.int {
    Dirty = 1, // value: ^Render_State_Dirty
}

Row_Option :: enum c.int {
    Dirty = 1, // value: ^bool
}

Cursor_Style :: enum c.int {
    Bar          = 0,
    Block        = 1,
    Underline    = 2,
    Block_Hollow = 3,
}

// A sized struct: set `size` to size_of(Render_State_Cursor) before reading it.
Render_State_Cursor :: struct {
    size:               c.size_t,
    viewport_has_value: bool, // false when the cursor is outside the viewport (scrolled away)
    viewport_x:         u16,
    viewport_y:         u16,
    wide_tail:          bool,
    visible:            bool,
    blinking:           bool,
    password_input:     bool,
    visual_style:       Cursor_Style,
}

Row_Data :: enum c.int {
    Dirty = 1, // out: ^bool
    Cells = 3, // out: ^Row_Cells, populates one made with row_cells_new
}

Row_Cells_Data :: enum c.int {
    Raw            = 1, // out: ^Cell
    Style          = 2, // out: ^Style
    Bg_Color       = 5, // out: ^Color_Rgb, No_Value when the cell has the default background
    Fg_Color       = 6, // out: ^Color_Rgb, No_Value when the cell has the default foreground
    Has_Styling    = 8, // out: ^bool
    Graphemes_Utf8 = 9, // out: ^Buffer
}

// Bytes written into a buffer the caller owns.
Buffer :: struct {
    ptr: [^]u8,
    cap: c.size_t,
    len: c.size_t,
}

Style_Color :: struct {
    tag:   u8,
    value: struct #raw_union {
        palette: u8,
        rgb:     Color_Rgb,
    },
}

Style_Flag :: enum u16 {
    Bold          = 0,
    Italic        = 1,
    Faint         = 2,
    Blink         = 3,
    Inverse       = 4,
    Invisible     = 5,
    Strikethrough = 6,
    Overline      = 7,
    // Bits 8 to 10 hold the underline style (0 is none).
}
Style_Flags :: bit_set[Style_Flag;u16]
STYLE_UNDERLINE_SHIFT :: 8
STYLE_UNDERLINE_MASK :: u16(0x7) << STYLE_UNDERLINE_SHIFT

Style :: struct {
    fg_color:        Style_Color,
    bg_color:        Style_Color,
    underline_color: Style_Color,
    flags:           u16, // Style_Flags plus the underline style
    reserved:        u16,
}

Cell_Data :: enum c.int {
    Wide = 3, // out: ^Cell_Wide
}

Cell_Wide :: enum c.int {
    Narrow      = 0,
    Wide        = 1, // the first of a two-cell character
    Spacer_Tail = 2, // the second cell of a wide character
    Spacer_Head = 3, // the end of a row whose wide character wrapped to the next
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

    terminal_scroll_viewport :: proc(terminal: Terminal, behavior: Scroll_Viewport) -> Result ---

    render_state_new :: proc(allocator: ^Allocator, state: ^Render_State) -> Result ---
    render_state_free :: proc(state: Render_State) ---
    render_state_update :: proc(state: Render_State, terminal: Terminal) -> Result ---
    render_state_get :: proc(state: Render_State, data: Render_State_Data, out: rawptr) -> Result ---
    render_state_set :: proc(state: Render_State, option: Render_State_Option, value: rawptr) -> Result ---
    render_state_row_iterator_new :: proc(allocator: ^Allocator, iterator: ^Row_Iterator) -> Result ---
    render_state_row_iterator_free :: proc(iterator: Row_Iterator) ---
    render_state_row_iterator_next :: proc(iterator: Row_Iterator) -> bool ---
    render_state_row_get :: proc(iterator: Row_Iterator, data: Row_Data, out: rawptr) -> Result ---
    render_state_row_set :: proc(iterator: Row_Iterator, option: Row_Option, value: rawptr) -> Result ---
    render_state_row_cells_new :: proc(allocator: ^Allocator, cells: ^Row_Cells) -> Result ---
    render_state_row_cells_next :: proc(cells: Row_Cells) -> bool ---
    render_state_row_cells_get :: proc(cells: Row_Cells, data: Row_Cells_Data, out: rawptr) -> Result ---
    render_state_row_cells_free :: proc(cells: Row_Cells) ---
    cell_get :: proc(cell: Cell, data: Cell_Data, out: rawptr) -> Result ---

    free :: proc(allocator: ^Allocator, ptr: [^]u8, len: c.size_t) ---
}
