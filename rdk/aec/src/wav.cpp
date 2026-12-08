#include "wav.h"

#include <algorithm>
#include <cstdio>
#include <cstring>

namespace {
struct Header {
  char riff[4];
  uint32_t size;
  char wave[4];
  char fmt[4];
  uint32_t fmt_size;
  uint16_t format;
  uint16_t channels;
  uint32_t rate;
  uint32_t byte_rate;
  uint16_t block_align;
  uint16_t bits;
  char data[4];
  uint32_t data_size;
};
}  // namespace

namespace {
uint16_t le16(const unsigned char* p) { return static_cast<uint16_t>(p[0] | (p[1] << 8)); }
uint32_t le32(const unsigned char* p) {
  return static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
         (static_cast<uint32_t>(p[2]) << 16) | (static_cast<uint32_t>(p[3]) << 24);
}

// WAVE_FORMAT_EXTENSIBLE carries the real format in the first two bytes of its
// sub-format GUID; the standard PCM GUID starts with the same 1 as plain PCM.
constexpr uint16_t kFormatPcm = 1;
constexpr uint16_t kFormatExtensible = 0xFFFE;
}  // namespace

namespace {
// Reads and throws away n bytes: the way past a chunk on a pipe, where fseek fails.
bool discard(FILE* f, uint64_t n) {
  unsigned char scratch[4096];
  while (n > 0) {
    const size_t want = static_cast<size_t>(std::min<uint64_t>(n, sizeof(scratch)));
    if (std::fread(scratch, 1, want, f) != want) return false;
    n -= want;
  }
  return true;
}

// Moves forward n bytes, by seeking when the stream allows it and by reading otherwise.
bool skip(FILE* f, uint64_t n) {
  const uint64_t step_max = 1u << 30;
  while (n > 0) {
    const uint64_t step = std::min(n, step_max);
    if (std::fseek(f, static_cast<long>(step), SEEK_CUR) != 0) return discard(f, n);
    n -= step;
  }
  return true;
}
}  // namespace

// Walks the RIFF chunks instead of assuming a 44-byte header: ffmpeg and sox add
// LIST chunks and extensible fmt chunks. It works on a pipe as well as a file: the
// data is read until the declared length or the end of the stream, whichever comes
// first, because a streamed WAV carries 0xFFFFFFFF there and the length is never
// used to reserve memory.
bool wav_read_mono16(const std::string& path, int& rate, std::vector<int16_t>& out) {
  out.clear();
  FILE* f = std::fopen(path.c_str(), "rb");
  if (!f) return false;
  unsigned char head[12];
  if (std::fread(head, 1, sizeof(head), f) != sizeof(head) ||
      std::memcmp(head, "RIFF", 4) != 0 || std::memcmp(head + 8, "WAVE", 4) != 0) {
    std::fclose(f);
    return false;
  }
  bool have_fmt = false;
  int file_rate = 0;
  unsigned char ck[8];
  while (std::fread(ck, 1, sizeof(ck), f) == sizeof(ck)) {
    const uint32_t size = le32(ck + 4);
    if (std::memcmp(ck, "fmt ", 4) == 0) {
      unsigned char fmt[40] = {0};
      const size_t want = size < sizeof(fmt) ? size : sizeof(fmt);
      if (want < 16 || std::fread(fmt, 1, want, f) != want) break;
      uint16_t format = le16(fmt);
      if (format == kFormatExtensible) {
        if (want < 26) break;
        format = le16(fmt + 24);
      }
      if (format != kFormatPcm || le16(fmt + 2) != 1 || le16(fmt + 14) != 16) break;
      file_rate = static_cast<int>(le32(fmt + 4));
      have_fmt = true;
      // Chunks are word aligned: an odd size is followed by one pad byte.
      if (!skip(f, static_cast<uint64_t>(size - want) + (size & 1))) break;
    } else if (std::memcmp(ck, "data", 4) == 0) {
      if (!have_fmt) break;
      uint64_t remaining = size;
      int16_t block[4096];
      while (remaining >= 2) {
        const size_t want = static_cast<size_t>(std::min<uint64_t>(remaining / 2, 4096));
        const size_t got = std::fread(block, 2, want, f);
        out.insert(out.end(), block, block + got);
        remaining -= got * 2;
        if (got < want) break;
      }
      std::fclose(f);
      out.shrink_to_fit();
      if (out.empty()) return false;
      rate = file_rate;
      return true;
    } else {
      if (!skip(f, static_cast<uint64_t>(size) + (size & 1))) break;
    }
  }
  std::fclose(f);
  return false;
}

bool wav_write_mono16(const std::string& path, int rate, const std::vector<int16_t>& in) {
  FILE* f = std::fopen(path.c_str(), "wb");
  if (!f) return false;
  Header h{};
  std::memcpy(h.riff, "RIFF", 4);
  std::memcpy(h.wave, "WAVE", 4);
  std::memcpy(h.fmt, "fmt ", 4);
  std::memcpy(h.data, "data", 4);
  h.fmt_size = 16;
  h.format = 1;
  h.channels = 1;
  h.rate = static_cast<uint32_t>(rate);
  h.bits = 16;
  h.block_align = 2;
  h.byte_rate = h.rate * h.block_align;
  h.data_size = static_cast<uint32_t>(in.size() * 2);
  h.size = 36 + h.data_size;
  std::fwrite(&h, sizeof(h), 1, f);
  std::fwrite(in.data(), 2, in.size(), f);
  std::fclose(f);
  return true;
}
