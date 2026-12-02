#+build !js
// Excluded from the wasm client: Odin compiles _test.odin files into every build of a package, and
// core:testing (via core:os) is unsupported on js.
package libteapartty

import "core:encoding/json"
import "core:fmt"
import "core:reflect"
import "core:testing"

// encode fills in version and type. Messages encode with enums as their pinned numbers and the expected field names, and decode back.
@(test)
test_protocol_round_trip :: proc(t: ^testing.T) {
    out := Control_State {
        controller = "harry",
        epoch      = 7,
        reason     = .Given,
    }
    data, merr := encode(out, context.temp_allocator)
    testing.expect_value(t, merr, nil)
    testing.expect_value(t, string(data), `{"version":1,"type":102,"controller":"harry","epoch":7,"reason":2}`)

    header, herr := decode_header(Out_Header, data, context.temp_allocator)
    testing.expect_value(t, herr, nil)
    testing.expect_value(t, header, Out_Header{version = 1, type = .Control_State})

    back: Control_State
    testing.expect_value(t, json.unmarshal(data, &back, allocator = context.temp_allocator), nil)
    testing.expect_value(t, back.controller, out.controller)
    testing.expect_value(t, back.epoch, out.epoch)
    testing.expect_value(t, back.type, Out_Message_Type.Control_State)
}

// JSON names that differ from the Odin field names, fields left out when empty, and decoding text the
// way it arrives from a browser.
@(test)
test_protocol_fields :: proc(t: ^testing.T) {
    left, _ := json.marshal(
        User_Left{version = 1, type = .User_Left, user_id = "u1"},
        allocator = context.temp_allocator,
    )
    testing.expect_value(t, string(left), `{"version":1,"type":6,"userId":"u1"}`)

    take, _ := json.marshal(
        Control_Request{version = 1, type = .Control_Request, op = .Reclaim},
        allocator = context.temp_allocator,
    )
    testing.expect_value(t, string(take), `{"version":1,"type":3,"op":2}`)

    in_msg := `{"type":1,"epoch":3,"base64":"bHMK","version":1,"seq":42}`
    input: Input
    testing.expect_value(
        t,
        json.unmarshal(transmute([]u8)string(in_msg), &input, allocator = context.temp_allocator),
        nil,
    )
    testing.expect_value(t, input.type, In_Message_Type.Input)
    testing.expect_value(t, input.epoch, 3)
    testing.expect_value(t, input.base64, "bHMK")

    // A missing `type` decodes to Invalid rather than a real type.
    header, _ := decode_header(In_Header, transmute([]u8)string(`{"version":1}`), context.temp_allocator)
    testing.expect_value(t, header.type, In_Message_Type.Invalid)

    // Each direction's types have their own numbers: an `out` type decoded as an `in` header isn't any In_Message_Type.
    wrong_way, _ := decode_header(In_Header, transmute([]u8)string(`{"version":1,"type":100}`), context.temp_allocator)
    testing.expect(t, !reflect.enum_value_has_name(wrong_way.type))
    testing.expect(t, reflect.enum_value_has_name(In_Message_Type.User_Left))

    // Logs show names, not numbers.
    testing.expect_value(t, fmt.tprintf("%v", input.type), "Input")
}

// encode overrides a wrong version or type rather than sending it.
@(test)
test_encode_sets_header :: proc(t: ^testing.T) {
    data, _ := encode(Output{version = 99, type = .Reject, seq = 1, base64 = "aGk="}, context.temp_allocator)
    testing.expect_value(t, string(data), `{"version":1,"type":100,"seq":1,"base64":"aGk="}`)
}
