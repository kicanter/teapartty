#   make            # optimized build (both packages)
#   make dev        # unoptimized build (-vet -warnings-as-errors)
#   make debug      # debug build (-debug; daemon also gets -sanitize:address)
#   make release    # same as `make`
#   make test       # run tests
#   make clean      # remove build artifacts
#
# Build a single package with PKG=daemon or PKG=client, e.g. `make dev PKG=daemon`.
# Append extra odin flags with FLAGS, e.g. `make dev FLAGS=-show-timings`.

COMMON := -collection:src=src
PKGS   := $(or $(PKG),daemon client)

# Per-mode flags
MODE_FLAGS := -vet -warnings-as-errors
release: MODE_FLAGS := -vet -warnings-as-errors -o:speed
debug:   MODE_FLAGS := -debug
debug:   DAEMON_FLAGS := -sanitize:address

all: release

dev debug release: $(PKGS)

daemon:
	mkdir -p build
	odin build src/daemon -out:build/teaparttyd $(MODE_FLAGS) $(DAEMON_FLAGS) $(COMMON) $(FLAGS)

client:
	mkdir -p build
	odin build src/client -target:js_wasm32 -out:build/teapartty.wasm $(MODE_FLAGS) $(COMMON) $(FLAGS)

test:
	odin test src/libteapartty -vet -warnings-as-errors $(COMMON) $(FLAGS)
	odin test src/daemon -vet -warnings-as-errors $(COMMON) $(FLAGS)

clean:
	rm -rf build

.PHONY: all dev debug release daemon client test clean
