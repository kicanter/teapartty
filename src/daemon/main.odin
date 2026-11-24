package daemon

import "core:log"

import lib "src:libteapartty"

main :: proc() {
    context.logger = log.create_console_logger(lib.log_level())
    defer log.destroy_console_logger(context.logger)

    log.info("hello teaparttyd")
    log.debug("debug logging enabled")
}

