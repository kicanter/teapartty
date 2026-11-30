package daemon

import "core:c"
import "core:testing"

import "bindings:ghostty"

// Feed a VT stream, snapshot it, restore into a fresh terminal, and check both screens match. Covers styling, cursor
// movement, the alternate screen, and an unfinished sequence.
@(test)
test_snapshot_round_trip :: proc(t: ^testing.T) {
    term: ghostty.Terminal
    testing.expect_value(t, ghostty.terminal_new(nil, &term, 80, 24), ghostty.Result.Success)
    defer ghostty.terminal_free(term)
    limit := c.size_t(CONTINUATION_MAX_BYTES)
    ghostty.terminal_set(term, .Continuation_Max_Bytes, &limit)

    input :=
        "teapartty$ ls\r\n\x1b[1;31mred\x1b[0m \x1b[42mgreen bg\x1b[0m\r\n" +
        "\x1b[5;10Hplaced\x1b[?1049h\x1b[2J\x1b[Halt screen line" +
        "\x1b[3" // left unfinished on purpose
    ghostty.terminal_vt_write(term, raw_data(input), c.size_t(len(input)))

    snap: [^]u8
    snap_len: c.size_t
    testing.expect_value(t, ghostty.snapshot_encode_alloc(term, nil, &snap, &snap_len), ghostty.Result.Success)
    defer ghostty.free(nil, snap, snap_len)

    dec: ghostty.Snapshot_Decoder
    testing.expect_value(t, ghostty.snapshot_decoder_new_buf(nil, &dec, snap, snap_len), ghostty.Result.Success)
    defer ghostty.snapshot_decoder_free(dec)
    restored: ghostty.Terminal
    testing.expect_value(t, ghostty.snapshot_decoder_decode(dec, &restored), ghostty.Result.Success)
    defer ghostty.terminal_free(restored)

    for format in ([]ghostty.Formatter_Format{.Plain, .VT}) {
        want := format_screen(term, format)
        defer delete(want)
        got := format_screen(restored, format)
        defer delete(got)
        testing.expect_value(t, got, want)
    }
}
