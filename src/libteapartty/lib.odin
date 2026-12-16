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

// Messages clients (and Azure Functions) send the daemon, on `in`. Values may range from 1-99 inclusive.
In_Message_Type :: enum u8 {
    Invalid          = 0,
    Input            = 1,
    Resize           = 2,
    Control_Request  = 3,
    Snapshot_Request = 4,
    // 5 was Hello (a name and color), retired: presence comes from the control plane. Don't reuse it.
    User_Left        = 6,
    Upload           = 7,
    Download         = 8,
}

// Messages the daemon sends clients, on `out`. Values may range from 100+ inclusive.
Out_Message_Type :: enum u8 {
    Invalid       = 0,
    Output        = 100,
    Snapshot      = 101,
    Control_State = 102,
    Presence      = 103,
    Reject        = 104,
    Upload_Result = 105,
    Session_Ended = 106,
    Download_Part = 107,
}

// Common to every message on `in`.
In_Header :: struct {
    version: int,
    type:    In_Message_Type,
}

// Common to every message on `out`.
Out_Header :: struct {
    version: int,
    type:    Out_Message_Type,
}

// --- clients -> daemon (`in`) ---

// Keystrokes, already encoded as terminal bytes. Only accepted from the controller, and only if
// `epoch` is the current one.
Input :: struct {
    using _: In_Header,
    epoch:   u64,
    seq:     u64,
    base64:  string,
}

// Host-only: the host's terminal size, which is the PTY size.
Resize :: struct {
    using _: In_Header,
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
    using _: In_Header,
    op:      Control_Op,
    user_id: string `json:"userId,omitempty"`,
}

// Any user: request the current screen (on join, or after missing output).
Snapshot_Request :: struct {
    using _: In_Header,
}

// Sent by Azure Functions when a user's connection closes.
User_Left :: struct {
    using _: In_Header,
    user_id: string `json:"userId"`,
}

// --- daemon -> clients (`out`) ---

// PTY output. `seq` increases by one per message, so a client can spot a gap and resync.
Output :: struct {
    using _: Out_Header,
    seq:     u64,
    base64:  string,
}

// A libghostty snapshot of the whole terminal.
// - `target` is a user id or "*" for everyone
// - `seq` is the last `Output.seq` it includes
Snapshot :: struct {
    using _: Out_Header,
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
    using _:    Out_Header,
    controller: string,
    epoch:      u64,
    reason:     Control_Reason,
}

// A member of the session, as Presence lists them.
User :: struct {
    user_id:     string `json:"userId"`, // session-scoped
    name:        string,
    online:      bool,
    hand_raised: bool `json:"handRaised"`,
}

// Everyone in the session. Sent by the control plane (as a server message, not from the daemon) whenever someone
// joins, connects, leaves, or raises or lowers their hand.
// - `host_away_ends_at` is set while the host is away: when the session ends unless they come back
Presence :: struct {
    using _:           Out_Header,
    users:             []User,
    host_away_ends_at: string `json:"hostAwayEndsAt,omitempty"`,
}

// Type of rejection in `Reject`.
Reject_Reason :: enum u8 {
    Invalid        = 0,
    Not_Controller = 1, // user doesn't have control lock
    Stale_Epoch    = 2, // `input.epoch` doesn't match current epoch
}

// Input that was dropped, sent back so the sender knows why.
Reject :: struct {
    using _: Out_Header,
    user_id: string `json:"userId"`, // user whose input was dropped
    seq:     u64, // the rejected Input's seq
    reason:  Reject_Reason,
}

// Largest file an Upload carries, so its message (base64 in JSON) stays under Web PubSub's 1 MB limit.
UPLOAD_MAX_BYTES :: 512 * 1024
// What a session takes in uploads, all told, so a host (or a page that ignores its own limits) can't fill the
// sandbox's disk or flood Web PubSub.
UPLOAD_SESSION_MAX_FILES :: 1000
UPLOAD_SESSION_MAX_BYTES :: 50 * 1024 * 1024
// Uploads a second, on average, with bursts of up to UPLOAD_BURST.
UPLOAD_RATE :: 20
UPLOAD_BURST :: 40

// Host-only: a file to put in the session (seeded files), at `path` relative to the directory the shell started in.
// Parent directories are created. It's written as the shell's user, so it can't go anywhere the shell couldn't write.
Upload :: struct {
    using _: In_Header,
    path:    string,
    base64:  string,
}

// Whether an Upload worked, for the user who sent it. `error` is empty if it did.
Upload_Result :: struct {
    using _: Out_Header,
    user_id: string `json:"userId"`,
    path:    string,
    error:   string `json:"error,omitempty"`,
}

// Largest file (or folder, archived) a Download takes out of the session, and how long reading it may take. The
// daemon does the reading itself, so the terminal pauses while it does.
DOWNLOAD_MAX_BYTES :: 10 * 1024 * 1024
DOWNLOAD_TIMEOUT_MS :: 10_000
// How much of it each Download_Part carries, so its message (base64 in JSON) stays under Web PubSub's 1 MB limit.
DOWNLOAD_PART_BYTES :: 512 * 1024
// Downloads a second, on average, with bursts of up to DOWNLOAD_BURST.
DOWNLOAD_RATE :: 1
DOWNLOAD_BURST :: 3

// Host-only: a file or folder to take out of the session, at `path` (absolute, or relative to the directory the shell
// started in). Read as the shell's user, so it can't read anything the shell couldn't. A folder comes as a .tar.gz.
Download :: struct {
    using _: In_Header,
    path:    string,
}

// One part of a Download, for the user who asked: `index` of `total`, in order. `name` is what to save it as (the
// file's name, or the folder's with .tar.gz). If it failed, there's one part with `error` set and no data.
Download_Part :: struct {
    using _: Out_Header,
    user_id: string `json:"userId"`,
    path:    string,
    name:    string,
    index:   int,
    total:   int,
    base64:  string,
    error:   string `json:"error,omitempty"`,
}

// Why a session ended.
Session_End_Reason :: enum u8 {
    Invalid       = 0,
    By_Host       = 1,
    Shell_Exited  = 2,
    Lifetime      = 3, // it ran for the longest a session may
    Host_Away     = 4, // the host was gone past the grace period
    Never_Started = 5,
    Other         = 6,
    Paused        = 7, // teapartty was paused, e.g. the month's budget ran out
}

// The session is over. Sent by the control plane (not the daemon) as soon as it ends, before its sandbox stops.
Session_Ended :: struct {
    using _: Out_Header,
    reason:  Session_End_Reason,
}

// Reads `version` and `type` (`Header` is In_Header or Out_Header) to pick the struct to decode the message into.
decode_header :: proc(
    $Header: typeid,
    data: []u8,
    allocator := context.allocator,
) -> (
    header: Header,
    err: json.Unmarshal_Error,
) where Header == In_Header ||
    Header == Out_Header {
    err = json.unmarshal(data, &header, allocator = allocator)
    return
}

// The `In_Message_Type` for a message struct sent on `in`. Resolved at comptime.
in_message_type :: proc($T: typeid) -> In_Message_Type {
    when T == Input {
        return .Input
    } else when T == Resize {
        return .Resize
    } else when T == Control_Request {
        return .Control_Request
    } else when T == Snapshot_Request {
        return .Snapshot_Request
    } else when T == User_Left {
        return .User_Left
    } else when T == Upload {
        return .Upload
    } else when T == Download {
        return .Download
    } else {
        #panic("not a message sent on `in`")
    }
}

// The `Out_Message_Type` for a message struct sent on `out`. Resolved at comptime.
out_message_type :: proc($T: typeid) -> Out_Message_Type {
    when T == Output {
        return .Output
    } else when T == Snapshot {
        return .Snapshot
    } else when T == Control_State {
        return .Control_State
    } else when T == Presence {
        return .Presence
    } else when T == Reject {
        return .Reject
    } else when T == Upload_Result {
        return .Upload_Result
    } else when T == Session_Ended {
        return .Session_Ended
    } else when T == Download_Part {
        return .Download_Part
    } else {
        #panic("not a message sent on `out`")
    }
}

// The message with `version` and `type` filled in from its struct, so they can't disagree with it.
with_header :: proc(message: $T) -> T {
    message := message
    message.version = PROTOCOL_VERSION
    when type_of(message.type) == In_Message_Type {
        message.type = in_message_type(T)
    } else {
        message.type = out_message_type(T)
    }
    return message
}

// Serializes a message.
encode :: proc(message: $T, allocator := context.allocator) -> ([]u8, json.Marshal_Error) {
    return json.marshal(with_header(message), allocator = allocator)
}
