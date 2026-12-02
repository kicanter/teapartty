#   make            # optimized build (both packages)
#   make dev        # unoptimized build (-vet -warnings-as-errors)
#   make debug      # debug build (-debug, and on Linux the daemon also gets -sanitize:address)
#   make release    # same as `make`
#   make test       # run tests
#   make web        # build the client and its page into build/ (needs Node)
#   make demo       # run a local session: emulator, daemon, and the page on 127.0.0.1:8081 (Linux)
#   make libghostty # build libghostty-vt into build/libghostty (needs Zig 0.17.x, TARGET=wasm32 for the client's)
#   make clean      # remove our build outputs
#   make distclean  # also remove downloaded deps and the libghostty-vt build
#
# Build a single package with PKG=daemon or PKG=client, e.g. `make dev PKG=daemon`.
# Append extra odin flags with FLAGS, e.g. `make dev FLAGS=-show-timings`.

COMMON := -collection:src=src -collection:bindings=bindings
# libghostty-vt, built from its pinned release source with Zig 0.17.x (ZIG=/path/to/zig to pick one).
export ZIG
LIBGHOSTTY := build/libghostty/native/lib/libghostty-vt.a
LIBGHOSTTY_FLAGS := -collection:libghostty=$(dir $(LIBGHOSTTY)) "-define:GHOSTTY_VT_LIB='libghostty:libghostty-vt.a'"
# The client's wasm libghostty lib.
LIBGHOSTTY_WASM := build/libghostty/wasm32/lib/libghostty-vt.o
LIBGHOSTTY_WASM_FLAGS := -collection:libghostty=$(dir $(LIBGHOSTTY_WASM)) "-define:GHOSTTY_VT_LIB='libghostty:libghostty-vt.o'"
PKGS   := $(or $(PKG),daemon client)

# Per-mode flags
MODE_FLAGS := -vet -warnings-as-errors
release: MODE_FLAGS := -vet -warnings-as-errors -o:speed
debug:   MODE_FLAGS := -debug
# ASan doesn't link on macOS because Odin's LLVM emits an ASan version check Apple clang's runtime lacks.
ifneq ($(shell uname -s),Darwin)
debug:   DAEMON_FLAGS := -sanitize:address
endif

all: release

dev debug release: $(PKGS)

daemon: $(LIBGHOSTTY)
	mkdir -p build
	odin build src/daemon -out:build/teaparttyd $(MODE_FLAGS) $(DAEMON_FLAGS) $(COMMON) $(LIBGHOSTTY_FLAGS) $(FLAGS)

client: $(LIBGHOSTTY_WASM)
	mkdir -p build
	odin build src/client -target:js_wasm32 -out:build/teapartty.wasm $(MODE_FLAGS) $(COMMON) $(LIBGHOSTTY_WASM_FLAGS) $(FLAGS)

test: $(LIBGHOSTTY)
	odin test src/libteapartty -vet -warnings-as-errors $(COMMON) $(FLAGS)
	odin test src/daemon -vet -warnings-as-errors $(COMMON) $(LIBGHOSTTY_FLAGS) $(FLAGS)

web: client web/node_modules
	cd web && npx tsc -p tsconfig.json

web/node_modules: web/package-lock.json
	cd web && npm ci --silent
	touch $@

demo: daemon web
	scripts/demo.sh

libghostty:
	scripts/build-libghostty.sh $(or $(TARGET),native)

$(LIBGHOSTTY):
	scripts/build-libghostty.sh native

$(LIBGHOSTTY_WASM):
	scripts/build-libghostty.sh wasm32

clean:
	rm -rf build/teaparttyd build/teapartty.wasm build/*.o build/web

# Also removes the libghostty-vt download and build.
distclean:
	rm -rf build

.PHONY: all dev debug release daemon client web demo test libghostty clean distclean
