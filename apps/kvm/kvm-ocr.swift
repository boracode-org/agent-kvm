// kvm-ocr — offline OCR of a KVM screenshot using Apple's Vision framework.
//
// Built as a tiny CLI rather than driven through PyObjC because the Vision
// bridge is the slow part in Python and this repo must not add a pip install
// (fleet law: the operator is on a mobile data plan). Requires no network.
//
// Build:  make -C apps/kvm
// Usage:  kvm-ocr <image> [--fast] [--lang en-US] [--crop x,y,w,h]
//         kvm-ocr --stdio [--fast] [--lang en-US]
// Output: JSON on stdout — {width, height, ms, lines:[{text, confidence, bbox}]}
//         bbox is in PIXELS with a top-left origin, ready to hand to a click.

import Foundation
import Vision
import CoreGraphics
import ImageIO

struct Line: Encodable {
    let text: String
    let confidence: Float
    let bbox: [String: Int]
}

struct Output: Encodable {
    let width: Int
    let height: Int
    let ms: Int
    let engine: String
    let lines: [Line]
    let crop: Crop?
}

struct Crop: Codable {
    let x: Int
    let y: Int
    let w: Int
    let h: Int

    func isContained(width: Int, height: Int) -> Bool {
        // Subtract only after checking origins, avoiding overflow on hostile input.
        x >= 0 && y >= 0 && x < width && y < height
            && w > 0 && h > 0 && w <= width - x && h <= height - y
    }
}

private struct FrameRequest: Decodable {
    let path: String
    let crop: Crop?

    private enum CodingKeys: String, CodingKey { case path, crop }
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        path = try values.decode(String.self, forKey: .path)
        // An omitted crop means full frame; explicit null is malformed.
        crop = values.contains(.crop) ? try values.decode(Crop.self, forKey: .crop) : nil
    }
}

private struct FrameError: Encodable {
    let error: String
}

private enum OcrFailure: Error {
    case unreadableImage
    case invalidCrop
    case recognition(String)
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(("kvm-ocr: " + message + "\n").data(using: .utf8)!)
    exit(1)
}

let args = Array(CommandLine.arguments.dropFirst())
var fast = false
var stdio = false
var languages = ["en-US"]
var imagePath: String? = nil
var crop: Crop? = nil

var index = 0
while index < args.count {
    let arg = args[index]
    switch arg {
    case "--fast":
        fast = true
    case "--stdio":
        stdio = true
    case "--lang":
        index += 1
        guard index < args.count else { fail("--lang needs a value") }
        languages = args[index].split(separator: ",").map(String.init)
    case "--crop":
        index += 1
        guard index < args.count, crop == nil else { fail("--crop needs one x,y,w,h value") }
        let parts = args[index].split(separator: ",", omittingEmptySubsequences: false)
        let values = parts.compactMap { Int($0) }
        guard parts.count == 4, values.count == 4 else { fail("--crop needs integer x,y,w,h") }
        crop = Crop(x: values[0], y: values[1], w: values[2], h: values[3])
    case "-h", "--help":
        print("usage: kvm-ocr <image> [--fast] [--lang en-US] [--crop x,y,w,h]")
        print("       kvm-ocr --stdio [--fast] [--lang en-US]")
        exit(0)
    default:
        imagePath = arg
    }
    index += 1
}

private func recognize(path: String, fast: Bool, languages: [String], crop: Crop? = nil) throws -> Output {
    let url = URL(fileURLWithPath: path)
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
          let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        throw OcrFailure.unreadableImage
    }

    let width = cgImage.width
    let height = cgImage.height
    let started = DispatchTime.now().uptimeNanoseconds
    let raster: CGImage
    if let crop {
        // At most 16 Mi pixels / 64 MiB for the 2x RGBA recognition raster.
        // Reject rather than silently changing scale or clipping a large request.
        guard crop.isContained(width: width, height: height),
              crop.w <= 4_194_304 / crop.h,
              let cropped = cgImage.cropping(to: CGRect(x: crop.x, y: crop.y, width: crop.w, height: crop.h)) else {
            throw OcrFailure.invalidCrop
        }
        guard let context = CGContext(data: nil, width: crop.w * 2, height: crop.h * 2,
                                      bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
            throw OcrFailure.invalidCrop
        }
        context.interpolationQuality = .high
        context.draw(cropped, in: CGRect(x: 0, y: 0, width: crop.w * 2, height: crop.h * 2))
        guard let scaled = context.makeImage() else { throw OcrFailure.invalidCrop }
        raster = scaled
    } else {
        raster = cgImage
    }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = fast ? .fast : .accurate
    request.usesLanguageCorrection = false  // Preserve literal console text.
    request.recognitionLanguages = languages
    let handler = VNImageRequestHandler(cgImage: raster, options: [:])
    do {
        try handler.perform([request])
    } catch {
        throw OcrFailure.recognition(error.localizedDescription)
    }

    var lines: [Line] = []
    for observation in request.results ?? [] {
        guard let candidate = observation.topCandidates(1).first else { continue }
        // Convert normalized bottom-left coordinates to top-left pixels.
        // Vision saw the 2x raster; report only the original raster's coordinates.
        let box = observation.boundingBox
        let boxWidth = CGFloat(crop?.w ?? width)
        let boxHeight = CGFloat(crop?.h ?? height)
        let x = Int((box.minX * boxWidth).rounded())
        let w = Int((box.width * boxWidth).rounded())
        let h = Int((box.height * boxHeight).rounded())
        let y = Int(((1.0 - box.maxY) * boxHeight).rounded())
        lines.append(Line(text: candidate.string, confidence: candidate.confidence,
                          bbox: ["x": x + (crop?.x ?? 0), "y": y + (crop?.y ?? 0), "w": w, "h": h]))
    }
    lines.sort { a, b in
        let ay = a.bbox["y"]!, by = b.bbox["y"]!
        if abs(ay - by) > 8 { return ay < by }
        return a.bbox["x"]! < b.bbox["x"]!
    }
    return Output(width: width, height: height,
                  ms: Int((DispatchTime.now().uptimeNanoseconds - started) / 1_000_000),
                  engine: fast ? "vision-fast" : "vision-accurate", lines: lines, crop: crop)
}

let encoder = JSONEncoder()
encoder.outputFormatting = [.withoutEscapingSlashes]
private func emit<T: Encodable>(_ output: T, encoder: JSONEncoder) {
    guard var data = try? encoder.encode(output) else { fail("could not encode JSON") }
    data.append(0x0A)
    FileHandle.standardOutput.write(data)
}

if stdio {
    guard imagePath == nil else { fail("--stdio cannot be combined with an image path") }
    guard crop == nil else { fail("--stdio crops belong in each request") }
    let decoder = JSONDecoder()
    while let line = readLine() {
        autoreleasepool {
            guard line.utf8.count <= 8192,
                  let request = try? decoder.decode(FrameRequest.self, from: Data(line.utf8)),
                  !request.path.isEmpty, !request.path.utf8.contains(0) else {
                emit(FrameError(error: "invalid OCR request"), encoder: encoder)
                return
            }
            do {
                emit(try recognize(path: request.path, fast: fast, languages: languages, crop: request.crop), encoder: encoder)
            } catch {
                emit(FrameError(error: "could not recognize image"), encoder: encoder)
            }
        }
    }
} else {
    guard let imagePath else { fail("no image path given") }
    do {
        emit(try recognize(path: imagePath, fast: fast, languages: languages, crop: crop), encoder: encoder)
    } catch OcrFailure.unreadableImage {
        fail("could not read image: \(imagePath)")
    } catch OcrFailure.recognition(let message) {
        fail("recognition failed: \(message)")
    } catch OcrFailure.invalidCrop {
        fail("crop must have positive integer dimensions inside the full raster and at most 4194304 pixels")
    } catch {
        fail("recognition failed: \(error.localizedDescription)")
    }
}
