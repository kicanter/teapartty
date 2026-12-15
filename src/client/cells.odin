// The cells renderer: the page draws the terminal itself (with WebGL, see web/renderer.ts) from the viewport's cells,
// which this packs from libghostty's render state once per frame that something changed.

package client

import "core:c"
import "core:log"

import "bindings:ghostty"

// Each cell is CELL_WORDS u32s:
//   0: where the cell's text (UTF-8, its whole grapheme cluster) starts in the text bytes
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
    words:   [dynamic]u32,
    text:    [dynamic]u8,
    // Whether the page draws cells. Otherwise it shows the formatter's HTML.
    enabled: bool,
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

    clear(&cells.words)
    clear(&cells.text)
    reserve(&cells.words, int(cols) * int(rows) * CELL_WORDS)
    if ghostty.render_state_get(cells.state, .Row_Iterator, &cells.rows) != .Success {return}
    for ghostty.render_state_row_iterator_next(cells.rows) {
        if ghostty.render_state_row_get(cells.rows, .Cells, &cells.row) != .Success {continue}
        column := 0
        for ghostty.render_state_row_cells_next(cells.row) && column < int(cols) {
            pack_cell(cells)
            column += 1
        }
        // Rows are always full width for the page.
        for ; column < int(cols); column += 1 {
            append(&cells.words, u32(len(cells.text)), 0, 0, 0)
        }
    }

    scrollbar: ghostty.Scrollbar
    ghostty.terminal_get(client.term, .Scrollbar, &scrollbar)
    scrollback_rows: c.size_t
    ghostty.terminal_get(client.term, .Scrollback_Rows, &scrollback_rows)
    scrolled_up := int(scrollbar.total) - int(scrollbar.offset) - int(scrollbar.len)

    shell_draw(
        raw_data(cells.words),
        len(cells.words) / CELL_WORDS,
        string(cells.text[:]),
        int(cols),
        int(rows),
        int(cursor.viewport_x),
        int(cursor.viewport_y),
        cursor.viewport_has_value && cursor.visible,
        int(cursor.visual_style),
        max(scrolled_up, 0),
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
