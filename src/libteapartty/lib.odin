package libteapartty

import "core:log"

// -debug builds toggle `ODIN_DEBUG`.
log_level :: proc() -> log.Level {
    return .Debug if ODIN_DEBUG else .Info
}
