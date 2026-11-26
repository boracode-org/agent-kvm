# Build the Apple Vision OCR helper used by kvm-read.py.
#
# The binary is machine-specific and is NOT committed; `kvm-read.py` builds it
# on first use if it is missing. Requires the macOS command line tools only —
# no network access and no downloads.

BIN := bin/kvm-ocr
SRC := kvm-ocr.swift

.PHONY: all clean check

all: $(BIN)

$(BIN): $(SRC)
	@mkdir -p bin
	swiftc -O -framework Vision -framework CoreGraphics -framework ImageIO \
		-o $(BIN) $(SRC)

check: $(BIN)
	@node --test tests/*.test.mjs
	@python3 tests/read-no-text.test.py
	@./$(BIN) --help >/dev/null && echo "kvm-ocr builds and runs"

.PHONY: native-ux native-ux-check
native-ux:
	xcrun swift build -c release --package-path native-ux --scratch-path bin/native-ux-build

native-ux-check:
	xcrun swift test --package-path native-ux --scratch-path bin/native-ux-build

clean:
	rm -rf bin
