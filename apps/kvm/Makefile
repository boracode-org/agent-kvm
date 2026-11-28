# Build the Apple Vision OCR helper, and run the tests. This is the public tree's Makefile.
#
# The helper is a small Swift program, `kvm-ocr.swift`, that reads text from an image with Apple's Vision framework.
# The compiled binary is machine-specific and is never committed. Building needs the Xcode command line tools
# (`xcode-select --install`) and nothing from the network.
#
#   make            build apps/kvm/bin/kvm-ocr
#   make check      build it, then run the whole Node suite and prove the helper runs
#   make clean      remove the build output

BIN := bin/kvm-ocr
SRC := kvm-ocr.swift

.PHONY: all check clean

all: $(BIN)

$(BIN): $(SRC)
	@mkdir -p bin
	swiftc -O -framework Vision -framework CoreGraphics -framework ImageIO \
		-o $(BIN) $(SRC)

# `npm test` is the one definition of the test command (it sets the flag Node needs for module mocks and the
# dependency path for the server tests). `check` calls it instead of repeating it, so the two can never drift.
check: $(BIN)
	@./$(BIN) --help >/dev/null && echo "kvm-ocr builds and runs"
	@npm test

clean:
	rm -rf bin
