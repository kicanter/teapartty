// Client for the `json.webpubsub.azure.v1` subprotocol over libcurl's WebSocket API.

package daemon

import "core:c"
import "core:encoding/json"
import "core:log"
import "core:os"
import "core:strings"
import "core:sys/linux"
import "vendor:curl"

import lib "src:libteapartty"

SUBPROTOCOL :: "json.webpubsub.azure.v1"

// How long to wait for the service to acknowledge joining a group.
JOIN_TIMEOUT_MS :: 5000 // 5s

Web_PubSub :: struct {
    handle:      ^curl.CURL,
    headers:     ^curl.slist,
    fd:          linux.Fd, // the connection's socket, for poll
    next_ack_id: u64,
    fragments:   [dynamic]u8, // a message arriving in more than one frame
}

Web_PubSub_Error :: enum {
    None,
    Init,
    Connect,
    Socket,
    Send,
    Receive,
    Closed,
    Join_Rejected,
    Join_Timeout,
}

// A frame from the service. Only the fields we use, `data` is decoded separately (see `decode_data()`).
Frame :: struct {
    type:         string, // "message", "ack", or "system"
    from:         string, // for messages: "group" (including the REST API's sends to a group, in Azure) or "server"
    group:        string,
    from_user_id: string `json:"fromUserId"`,
    event:        string, // for system frames: "connected" or "disconnected"
    ack_id:       u64 `json:"ackId"`,
    success:      bool,
    error:        struct {
        name:    string,
        message: string,
    },
}

// For decoding a frame's `data` into a protocol message once its type is known.
Frame_Data :: struct($T: typeid) {
    data: T,
}

// Connect to the Web PubSub endpoint.
// WebSockets start with a normal http(s) connection and upgrade to ws(s).
webpubsub_connect :: proc(url: string) -> (ws: Web_PubSub, err: Web_PubSub_Error) {
    ws.handle = curl.easy_init()
    if ws.handle == nil {return {}, .Init}
    defer if err != .None {webpubsub_close(&ws)}

    curl.easy_setopt(ws.handle, .URL, strings.clone_to_cstring(url, context.temp_allocator))
    // 2 = connect and do the WebSocket upgrade, then hand the connection to ws_send/ws_recv.
    curl.easy_setopt(ws.handle, .CONNECT_ONLY, c.long(2))
    // An image without CA certificates of its own (bring your own) gets ours with the daemon.
    if bundle := os.get_env("TEAPARTTY_CA_BUNDLE", context.temp_allocator); bundle != "" {
        curl.easy_setopt(ws.handle, .CAINFO, strings.clone_to_cstring(bundle, context.temp_allocator))
    }
    ws.headers = curl.slist_append(nil, "Sec-WebSocket-Protocol: " + SUBPROTOCOL)
    curl.easy_setopt(ws.handle, .HTTPHEADER, ws.headers)

    if code := curl.easy_perform(ws.handle); code != .E_OK {
        log.errorf("connecting to Web PubSub failed: %s", curl.easy_strerror(code))
        return ws, .Connect
    }
    socket: curl.socket_t
    if curl.easy_getinfo(ws.handle, .ACTIVESOCKET, &socket) != .E_OK {return ws, .Socket}
    ws.fd = linux.Fd(socket)
    return ws, .None
}

// Close the Web PubSub connection and delete any existing data fragments.
webpubsub_close :: proc(ws: ^Web_PubSub) {
    if ws.handle != nil {curl.easy_cleanup(ws.handle)}
    if ws.headers != nil {curl.slist_free_all(ws.headers)}
    delete(ws.fragments)
    ws^ = {}
}

// Joins a group and waits for the service to confirm it. Frames that arrive meanwhile are dropped, which is fine at
// startup, before anyone can be waiting on us.
webpubsub_join :: proc(ws: ^Web_PubSub, group: string) -> Web_PubSub_Error {
    ws.next_ack_id += 1
    ack_id := ws.next_ack_id
    request := struct {
        type:   string,
        group:  string,
        ack_id: u64 `json:"ackId"`,
    }{"joinGroup", group, ack_id}
    webpubsub_send_json(ws, request) or_return

    for {
        // Poll Web PubSub fd for join data
        fds := [1]linux.Poll_Fd{{fd = ws.fd, events = {.IN}}}
        ready, perr := linux.poll(fds[:], JOIN_TIMEOUT_MS)
        if perr == .EINTR {continue}
        if perr != nil || ready == 0 {return .Join_Timeout}
        for {
            raw, frame, err := webpubsub_receive(ws, context.temp_allocator)
            if err != .None {return err}
            if raw == nil {break}
            if frame.type != "ack" || frame.ack_id != ack_id {continue}
            if !frame.success {
                log.errorf("joining %s rejected: %s %s", group, frame.error.name, frame.error.message)
                return .Join_Rejected
            }
            return .None
        }
    }
}

// Publishes a protocol message to a group, filling in its header. No ack is requested.
webpubsub_publish :: proc(ws: ^Web_PubSub, group: string, message: $T) -> Web_PubSub_Error {
    request := struct {
        type:      string,
        group:     string,
        data_type: string `json:"dataType"`,
        no_echo:   bool `json:"noEcho"`,
        data:      T,
    }{"sendToGroup", group, "json", true, lib.with_header(message)}
    return webpubsub_send_json(ws, request)
}

// Send json data across Web PubSub handle.
webpubsub_send_json :: proc(ws: ^Web_PubSub, value: $T) -> Web_PubSub_Error {
    text, merr := json.marshal(value, allocator = context.temp_allocator)
    if merr != nil {return .Send}
    return webpubsub_send_text(ws, text)
}

// Send raw text data across Web PubSub handle.
webpubsub_send_text :: proc(ws: ^Web_PubSub, text: []u8) -> Web_PubSub_Error {
    remaining := text
    // send data until all bytes in `text` have been sent.
    for len(remaining) > 0 {
        sent: c.size_t
        code := curl.ws_send(ws.handle, raw_data(remaining), c.size_t(len(remaining)), &sent, 0, curl.WS_TEXT)
        #partial switch code {
        case .E_OK:
            // libcurl may take only part of the payload, the rest goes in the next call.
            remaining = remaining[sent:]
        case .E_AGAIN:
            // The socket buffer is full. libcurl requires retrying with the same data and length, so don't advance past
            // `sent`, instead wait until the socket can take more.
            fds := [1]linux.Poll_Fd{{fd = ws.fd, events = {.OUT}}}
            linux.poll(fds[:], -1)
        case:
            log.errorf("sending to Web PubSub failed: %s", curl.easy_strerror(code))
            return .Send
        }
    }
    return .None
}

// Returns the next complete text message and its decoded frame, or a nil `raw` if nothing is waiting. `raw` is the
// whole frame's JSON, for decode_data.
webpubsub_receive :: proc(
    ws: ^Web_PubSub,
    allocator := context.allocator,
) -> (
    raw: []u8,
    frame: Frame,
    err: Web_PubSub_Error,
) {
    buf: [READ_BUFFER_SIZE]u8
    // recv on Web PubSub handle until we've accumulated all the data.
    for {
        received: c.size_t
        meta: ^curl.ws_frame
        code := curl.ws_recv(ws.handle, raw_data(buf[:]), len(buf), &received, &meta)
        #partial switch code {
        case .E_OK:
        case .E_AGAIN:
            return nil, {}, .None
        case .E_GOT_NOTHING:
            return nil, {}, .Closed
        case:
            log.errorf("receiving from Web PubSub failed: %s", curl.easy_strerror(code))
            return nil, {}, .Receive
        }
        if .CLOSE in meta.flags {return nil, {}, .Closed}
        if .TEXT not_in meta.flags && .CONT not_in meta.flags {continue}     // pings are answered by libcurl

        append(&ws.fragments, ..buf[:received])
        // A message is complete when this frame has no bytes left and isn't followed by another.
        if meta.bytesleft > 0 || .CONT in meta.flags {continue}

        // Collect the data fragments into a single bytestream
        raw = make([]u8, len(ws.fragments), allocator)
        copy(raw, ws.fragments[:])
        clear(&ws.fragments)
        if json.unmarshal(raw, &frame, allocator = allocator) != nil {
            log.warn("dropping a frame that isn't valid JSON")
            continue
        }
        return raw, frame, .None
    }
}

// Decodes a frame's `data` as protocol message T.
decode_data :: proc($T: typeid, raw: []u8, allocator := context.allocator) -> (message: T, ok: bool) {
    wrapper: Frame_Data(T)
    if json.unmarshal(raw, &wrapper, allocator = allocator) != nil {return {}, false}
    return wrapper.data, true
}
