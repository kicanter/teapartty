// The cells renderer: the page draws the terminal itself (with WebGL, see web/renderer.ts) from the viewport's cells,
// which this packs from libghostty's render state once per frame that something changed. Only the rows that changed
// are sent (the page keeps the rest), unless the whole viewport did: another terminal (a snapshot), size, or scroll
// position.

package client

import "core:c"
import "core:log"

import "bindings:ghostty"

// Each cell is CELL_WORDS u32s:
//   0: where the cell's text (UTF-8, its whole grapheme cluster) starts in its row's text bytes
//   1: the text's length in bytes (low 16 bits) and the style flags (high 16 bits, ghostty.Style flags)
//   2: the foreground 0xRRGGBB, bit 24 set if the cell has its own (else the default), bits 25-26 the Cell_Wide
//   3: the background 0xRRGGBB, bit 24 set if the cell has its own (else the default)
CELL_WORDS :: 4
CELL_OWN_COLOR :: 1 << 24
CELL_WIDE_SHIFT :: 25

// The renderer's reusable state, made on first use.
Cells :: struct {
    state:   ghostty.Render_State,
    rows:    ghostty.Row_Iterator,
    row:     ghostty.Row_Cells,
    words:   [dynamic]u32, // one row's
    text:    [dynamic]u8, // one row's
    // Whether the page draws cells. Otherwise it shows the formatter's HTML.
    enabled: bool,
    // What the page has, to tell when it needs every row again.
    sent:    struct {
        term:        ghostty.Terminal,
        cols, rows:  u16,
        scrolled_up: int,
    },
}

cells_init :: proc(cells: ^Cells) -> bool {
    if cells.state != nil {return true}
    if ghostty.render_state_new(nil, &cells.state) != .Success ||
       ghostty.render_state_row_iterator_new(nil, &cells.rows) != .Success ||
       ghostty.render_state_row_cells_new(nil, &cells.row) != .Success {
        log.error("creating the render state failed")
        return false
    }
    return true
}

render_cells :: proc(client: ^Client) {
    cells := &client.cells
    if !cells_init(cells) {return}
    if res := ghostty.render_state_update(cells.state, client.term); res != .Success {
        log.errorf("updating the render state failed: %v", res)
        return
    }
    cols, rows: u16
    ghostty.render_state_get(cells.state, .Cols, &cols)
    ghostty.render_state_get(cells.state, .Rows, &rows)
    cursor := ghostty.Render_State_Cursor {
        size = size_of(ghostty.Render_State_Cursor),
    }
    ghostty.render_state_get(cells.state, .Cursor, &cursor)

    scrollbar: ghostty.Scrollbar
    ghostty.terminal_get(client.term, .Scrollbar, &scrollbar)
    scrollback_rows: c.size_t
    ghostty.terminal_get(client.term, .Scrollback_Rows, &scrollback_rows)
    scrolled_up := max(int(scrollbar.total) - int(scrollbar.offset) - int(scrollbar.len), 0)

    dirty: ghostty.Render_State_Dirty
    ghostty.render_state_get(cells.state, .Dirty, &dirty)
    sent := &cells.sent
    full :=
        dirty == .Full ||
        sent.term != client.term ||
        sent.cols != cols ||
        sent.rows != rows ||
        sent.scrolled_up != scrolled_up
    sent.term, sent.cols, sent.rows, sent.scrolled_up = client.term, cols, rows, scrolled_up

    shell_draw_begin(int(cols), int(rows), full)
    if (full || dirty != .False) && ghostty.render_state_get(cells.state, .Row_Iterator, &cells.rows) == .Success {
        not_dirty := false
        for row := 0; ghostty.render_state_row_iterator_next(cells.rows); row += 1 {
            row_dirty: bool
            ghostty.render_state_row_get(cells.rows, .Dirty, &row_dirty)
            if !full && !row_dirty {continue}
            ghostty.render_state_row_set(cells.rows, .Dirty, &not_dirty)
            if ghostty.render_state_row_get(cells.rows, .Cells, &cells.row) != .Success {continue}
            clear(&cells.words)
            clear(&cells.text)
            column := 0
            for ghostty.render_state_row_cells_next(cells.row) && column < int(cols) {
                pack_cell(cells)
                column += 1
            }
            // Rows are always full width for the page.
            for ; column < int(cols); column += 1 {
                append(&cells.words, u32(len(cells.text)), 0, 0, 0)
            }
            shell_draw_row(row, raw_data(cells.words), len(cells.words) / CELL_WORDS, string(cells.text[:]))
        }
    }
    clean := ghostty.Render_State_Dirty.False
    ghostty.render_state_set(cells.state, .Dirty, &clean)

    shell_draw_end(
        int(cursor.viewport_x),
        int(cursor.viewport_y),
        cursor.viewport_has_value && cursor.visible,
        int(cursor.visual_style),
        scrolled_up,
        int(scrollback_rows),
    )
}

pack_cell :: proc(cells: ^Cells) {
    row := cells.row
    start := len(cells.text)

    grapheme: [64]u8
    buffer := ghostty.Buffer {
        ptr = raw_data(grapheme[:]),
        cap = len(grapheme),
    }
    switch ghostty.render_state_row_cells_get(row, .Graphemes_Utf8, &buffer) {
    case .Success:
        append(&cells.text, ..grapheme[:buffer.len])
    case .Out_Of_Space:
        // A cluster too long to be anything but abuse.
        append(&cells.text, "\ufffd")
    case .Out_Of_Memory, .Invalid_Value, .IO_Error, .Limit_Exceeded, .Rejected, .Unsupported, .No_Value:
    }

    flags: u16
    has_styling: bool
    ghostty.render_state_row_cells_get(row, .Has_Styling, &has_styling)
    if has_styling {
        style: ghostty.Style
        if ghostty.render_state_row_cells_get(row, .Style, &style) == .Success {flags = style.flags}
    }

    raw: ghostty.Cell
    wide: ghostty.Cell_Wide
    if ghostty.render_state_row_cells_get(row, .Raw, &raw) == .Success {
        ghostty.cell_get(raw, .Wide, &wide)
    }

    fg, bg: ghostty.Color_Rgb
    fg_word, bg_word: u32
    if ghostty.render_state_row_cells_get(row, .Fg_Color, &fg) == .Success {
        fg_word = rgb_word(fg) | CELL_OWN_COLOR
    }
    if ghostty.render_state_row_cells_get(row, .Bg_Color, &bg) == .Success {
        bg_word = rgb_word(bg) | CELL_OWN_COLOR
    }
    append(
        &cells.words,
        u32(start),
        u32(len(cells.text) - start) | u32(flags) << 16,
        fg_word | u32(wide) << CELL_WIDE_SHIFT,
        bg_word,
    )
}

rgb_word :: proc(color: ghostty.Color_Rgb) -> u32 {
    return u32(color.r) << 16 | u32(color.g) << 8 | u32(color.b)
}

// For the HTML renderer's cursor: how far into its line the cursor is in the formatter's text, in UTF-16 code units
// (what the page's DOM counts), since a wide character is two cells but one character.
cursor_text_offset :: proc(client: ^Client, cursor_x, cursor_y: u16) -> int {
    cells := &client.cells
    if !cells_init(cells) || ghostty.render_state_update(cells.state, client.term) != .Success {return int(cursor_x)}
    if ghostty.render_state_get(cells.state, .Row_Iterator, &cells.rows) != .Success {return int(cursor_x)}
    for row := 0; ghostty.render_state_row_iterator_next(cells.rows); row += 1 {
        if row != int(cursor_y) {continue}
        if ghostty.render_state_row_get(cells.rows, .Cells, &cells.row) != .Success {break}
        offset := 0
        for column := 0; column < int(cursor_x) && ghostty.render_state_row_cells_next(cells.row); column += 1 {
            raw: ghostty.Cell
            wide: ghostty.Cell_Wide
            if ghostty.render_state_row_cells_get(cells.row, .Raw, &raw) == .Success {
                ghostty.cell_get(raw, .Wide, &wide)
            }
            if wide == .Spacer_Tail || wide == .Spacer_Head {continue}
            grapheme: [64]u8
            buffer := ghostty.Buffer {
                ptr = raw_data(grapheme[:]),
                cap = len(grapheme),
            }
            if ghostty.render_state_row_cells_get(cells.row, .Graphemes_Utf8, &buffer) != .Success || buffer.len == 0 {
                offset += 1 // a blank cell is a space
                continue
            }
            for byte in grapheme[:buffer.len] {
                if byte & 0xc0 != 0x80 {offset += 1} // a code point starts
                if byte >= 0xf0 {offset += 1} // past the BMP: two UTF-16 units
            }
        }
        return offset
    }
    return int(cursor_x)
}

// Scrolls this viewer's view of the history: `rows` up if negative, down if positive.
scroll :: proc(client: ^Client, rows: int) {
    if client.term == nil {return}
    behavior := ghostty.Scroll_Viewport {
        tag = .Delta,
    }
    behavior.value.delta = rows
    ghostty.terminal_scroll_viewport(client.term, behavior)
    client.dirty = true
}

// Typing brings the view back to the bottom, where the typing shows.
scroll_to_bottom :: proc(client: ^Client) {
    if client.term == nil {return}
    scrollbar: ghostty.Scrollbar
    ghostty.terminal_get(client.term, .Scrollbar, &scrollbar)
    if scrollbar.offset + scrollbar.len >= scrollbar.total {return}
    ghostty.terminal_scroll_viewport(client.term, ghostty.Scroll_Viewport{tag = .Bottom})
    client.dirty = true
}
