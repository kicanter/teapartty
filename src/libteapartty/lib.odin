package libteapartty

import "core:encoding/json"
import "core:log"

// -debug builds toggle `ODIN_DEBUG`.
log_level :: proc() -> log.Level {
    return .Debug if ODIN_DEBUG else .Info
}

// -----------------------------------------------------------------------------
// Protocol for Web Pubsub
// -----------------------------------------------------------------------------

// Messages between browser clients and session daemon. Message structs are the data passed as the `data` field in the
// Web PubSub group messages. Bytestream payloads like keystrokes, PTY output, snapshots, etc. are base64-encoded since
// json strings must be valid unicode. Clients send on the group `s:<id>:in` and the daemon sends messages on
// `s:<id>:out` where:
// - `s` is the prefix for "session"
// - `<id>` is the session ID
// - `out`/`in` indicates direction the message travels wrt the daemon

PROTOCOL_VERSION :: 1

Message_Type :: enum u8 {
    Invalid          = 0,
    // clients -> daemon (`in`)
    Input            = 1,
    Resize           = 2,
    Control_Request  = 3,
    Snapshot_Request = 4,
    Hello            = 5,
    User_Left        = 6,
    // daemon -> clients (`out`)
    Output           = 7,
    Snapshot         = 8,
    Control_State    = 9,
    Presence         = 10,
    Reject           = 11,
}

// Common to every message.
Header :: struct {
    version: int,
    type:    Message_Type,
}

// --- clients -> daemon (`in`) ---

// Keystrokes, already encoded as terminal bytes. Only accepted from the controller, and only if
// `epoch` is the current one.
Input :: struct {
    using _: Header,
    epoch:   u64,
    seq:     u64,
    base64:  string,
}

// Host-only: the host's terminal size, which is the PTY size.
Resize :: struct {
    using _: Header,
    cols:    u16,
    rows:    u16,
}

// Type of control operation the `Control_Request` is requesting.
Control_Op :: enum u8 {
    Invalid = 0,
    Give    = 1, // give control to `user_id` in `Control_Request`
    Reclaim = 2, // reclaim control for the host
}

// Host-only: change who has control.
Control_Request :: struct {
    using _: Header,
    op:      Control_Op,
    user_id: string `json:"userId,omitempty"`,
}

// Any user: request the current screen (on join, or after missing output).
Snapshot_Request :: struct {
    using _: Header,
}

// How a user wants to be shown.
Hello :: struct {
    using _: Header,
    name:    string,
    color:   string,
}

// Sent by Azure Functions when a user's connection closes.
User_Left :: struct {
    using _: Header,
    user_id: string `json:"userId"`,
}

// --- daemon -> clients (`out`) ---

// PTY output. `seq` increases by one per message, so a client can spot a gap and resync.
Output :: struct {
    using _: Header,
    seq:     u64,
    base64:  string,
}

// A libghostty snapshot of the whole terminal.
// - `target` is a user id or "*" for everyone
// - `seq` is the last `Output.seq` it includes
Snapshot :: struct {
    using _: Header,
    seq:     u64,
    target:  string,
    cols:    u16,
    rows:    u16,
    base64:  string,
}

// The cause of the last change in `Control_State`.
Control_Reason :: enum u8 {
    Invalid         = 0,
    Initial         = 1, // session start
    Given           = 2, // host gave control to `controller`
    Reclaimed       = 3, // host took back control
    Controller_Left = 4, // controller disconnected/left, control returned to host
}

// Who has control now. `epoch` increases on every change.
Control_State :: struct {
    using _:    Header,
    controller: string,
    epoch:      u64,
    reason:     Control_Reason,
}

// Represenation of any user.
User :: struct {
    user_id: string `json:"userId"`,
    name:    string,
    color:   string,
    online:  bool,
}

// List of users in session.
Presence :: struct {
    using _: Header,
    users:   []User,
}

// Type of rejection in `Reject`.
Reject_Reason :: enum u8 {
    Invalid        = 0,
    Not_Controller = 1, // user doesn't have control lock
    Stale_Epoch    = 2, // `input.epoch` doesn't match current epoch
}

// Input that was dropped, sent back so the sender knows why.
Reject :: struct {
    using _: Header,
    user_id: string `json:"userId"`, // user whose input was dropped
    seq:     u64, // the rejected Input's seq
    reason:  Reject_Reason,
}

// Reads `version` and `type` to establish the header and pick the struct to decode the message into.
decode_header :: proc(data: []u8, allocator := context.allocator) -> (header: Header, err: json.Unmarshal_Error) {
    err = json.unmarshal(data, &header, allocator = allocator)
    return
}

// The `Message_Type` for a message struct. Resolved at comptime.
message_type :: proc($T: typeid) -> Message_Type {
    when T == Input {
        return .Input
    } else when T == Resize {
        return .Resize
    } else when T == Control_Request {
        return .Control_Request
    } else when T == Snapshot_Request {
        return .Snapshot_Request
    } else when T == Hello {
        return .Hello
    } else when T == User_Left {
        return .User_Left
    } else when T == Output {
        return .Output
    } else when T == Snapshot {
        return .Snapshot
    } else when T == Control_State {
        return .Control_State
    } else when T == Presence {
        return .Presence
    } else when T == Reject {
        return .Reject
    } else {
        #panic("not a protocol message")
    }
}

// The message with `version` and `type` filled in from its struct, so they can't disagree with it.
with_header :: proc(message: $T) -> T {
    message := message
    message.version = PROTOCOL_VERSION
    message.type = message_type(T)
    return message
}

// Serializes a message.
encode :: proc(message: $T, allocator := context.allocator) -> ([]u8, json.Marshal_Error) {
    return json.marshal(with_header(message), allocator = allocator)
}
