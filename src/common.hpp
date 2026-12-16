// common.hpp -- shared utilities for the Wikipedia speedrun tablebase tools.
//
// Format notes
// ------------
// The graph is the English Wikipedia namespace-0 "article" graph:
//   * nodes are namespace-0 pages that are not redirects
//   * an edge A -> B means clicking a link in article A can land on article B
//   * links whose target is a redirect are resolved to the redirect's final
//     article (clicking a redirect link lands on the target in one click)
//   * duplicate links, self links, red links, and non-namespace-0 links are
//     removed
//
// Nodes are numbered 0..N-1 in title order (bytewise), which makes layer
// listings come out alphabetically.
//
// Files in graph/:
//   titles.bin    article titles, indexed by node id
//   all_titles.bin all namespace-0 titles (articles + redirects) -> final node
//   pageids.bin   Wikipedia page id for each node
//   forward.bin   CSR out-links
//   reverse.bin   CSR in-links
//   meta.txt      human readable build statistics
//
// A tablebase for ending E is endings/<hex>/<node>.wtd, containing one uint8
// distance per node: the minimum number of clicks from that node to E, or 255
// if E cannot be reached.  The payload is zstd compressed.

#pragma once

#include <algorithm>
#include <atomic>
#include <cassert>
#include <cerrno>
#include <charconv>
#include <cstdarg>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <fcntl.h>
#include <fstream>
#include <functional>
#include <iostream>
#include <limits>
#include <mutex>
#include <string>
#include <string_view>
#include <system_error>
#include <sys/mman.h>
#include <sys/stat.h>
#include <thread>
#include <unistd.h>
#include <vector>
#include <zlib.h>
#include <zstd.h>

namespace wtb {

constexpr uint32_t NONE = 0xFFFFFFFFu;
constexpr uint8_t UNREACHABLE = 255;

[[noreturn]] inline void die(const std::string& msg) {
    std::fprintf(stderr, "wtb: %s\n", msg.c_str());
    std::exit(1);
}

inline void check(bool ok, const std::string& msg) {
    if (!ok) die(msg);
}

inline std::string fmt(const char* f, ...) {
    va_list ap;
    va_start(ap, f);
    char buf[4096];
    std::vsnprintf(buf, sizeof(buf), f, ap);
    va_end(ap);
    return std::string(buf);
}

inline uint64_t now_ms() {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

// ---------------------------------------------------------------------------
// mmap wrapper
// ---------------------------------------------------------------------------

class Mmap {
public:
    Mmap() = default;
    Mmap(const Mmap&) = delete;
    Mmap& operator=(const Mmap&) = delete;
    ~Mmap() { close(); }

    void open(const std::string& path, bool writable = false) {
        close();
        int flags = writable ? O_RDWR : O_RDONLY;
        fd_ = ::open(path.c_str(), flags);
        if (fd_ < 0) die("cannot open " + path + ": " + std::strerror(errno));
        struct stat st;
        if (fstat(fd_, &st) != 0) die("cannot stat " + path + ": " + std::strerror(errno));
        size_ = (size_t)st.st_size;
        if (size_ == 0) {
            // mmap of length 0 is invalid; keep a null mapping.
            return;
        }
        int prot = writable ? (PROT_READ | PROT_WRITE) : PROT_READ;
        void* p = ::mmap(nullptr, size_, prot, MAP_SHARED, fd_, 0);
        if (p == MAP_FAILED) die("cannot mmap " + path + ": " + std::strerror(errno));
        data_ = (const uint8_t*)p;
        writable_ = writable;
    }

    void close() {
        if (data_) {
            if (writable_) ::msync((void*)data_, size_, MS_SYNC);
            ::munmap((void*)data_, size_);
        }
        data_ = nullptr;
        size_ = 0;
        writable_ = false;
        if (fd_ >= 0) ::close(fd_);
        fd_ = -1;
    }

    const uint8_t* data() const { return data_; }
    uint8_t* mutable_data() const { return const_cast<uint8_t*>(data_); }
    size_t size() const { return size_; }
    bool valid() const { return data_ != nullptr; }

private:
    int fd_ = -1;
    const uint8_t* data_ = nullptr;
    size_t size_ = 0;
    bool writable_ = false;
};

// ---------------------------------------------------------------------------
// buffered gzip line reader (for mysqldump .sql.gz files)
// ---------------------------------------------------------------------------

class GzLineReader {
public:
    explicit GzLineReader(const std::string& path, size_t buf_size = 4u << 20) {
        f_ = gzopen(path.c_str(), "rb");
        if (!f_) die("cannot open gzip file " + path);
        gzbuffer(f_, 1u << 20);
        buf_.resize(buf_size);
    }
    ~GzLineReader() {
        if (f_) gzclose(f_);
    }
    GzLineReader(const GzLineReader&) = delete;
    GzLineReader& operator=(const GzLineReader&) = delete;

    // Returns false at EOF.  The view is valid until the next call.
    bool next(std::string_view& line) {
        for (;;) {
            if (pos_ < len_) {
                const char* base = buf_.data();
                const char* start = base + pos_;
                const char* nl = (const char*)std::memchr(start, '\n', len_ - pos_);
                if (nl) {
                    size_t n = (size_t)(nl - start);
                    pos_ += n + 1;
                    size_t out = n;
                    if (out > 0 && start[out - 1] == '\r') --out;
                    line = std::string_view(start, out);
                    return true;
                }
            }
            if (eof_) {
                if (pos_ < len_) {
                    size_t n = len_ - pos_;
                    size_t out = n;
                    if (out > 0 && buf_[pos_ + out - 1] == '\r') --out;
                    line = std::string_view(buf_.data() + pos_, out);
                    pos_ = len_;
                    return true;
                }
                return false;
            }
            // Move the partial line to the front, then refill.
            if (pos_ > 0) {
                size_t rem = len_ - pos_;
                if (rem) std::memmove(buf_.data(), buf_.data() + pos_, rem);
                pos_ = 0;
                len_ = rem;
            }
            if (len_ == buf_.size()) {
                // Extremely long line; grow the buffer.
                buf_.resize(buf_.size() * 2);
            }
            int got = gzread(f_, buf_.data() + len_, (unsigned)(buf_.size() - len_));
            if (got < 0) die("gzip read error");
            if (got == 0) {
                eof_ = true;
            } else {
                len_ += (size_t)got;
            }
        }
    }

private:
    gzFile f_ = nullptr;
    std::vector<char> buf_;
    size_t pos_ = 0;
    size_t len_ = 0;
    bool eof_ = false;
};

// ---------------------------------------------------------------------------
// mysqldump tuple field parser
// ---------------------------------------------------------------------------

struct Field {
    const char* p = nullptr;
    uint32_t len = 0;
    bool quoted = false;
    bool null = false;
};

// Parses a line such as: (10,0,'AccessibleComputing',1,...)
// Returns the number of fields parsed.  Quoted fields are returned without the
// surrounding quotes but with backslash escapes still present; call unescape().
inline int parse_fields(std::string_view line, Field* out, int max_fields) {
    size_t i = 0, n = line.size();
    while (i < n && line[i] != '(') ++i;
    if (i == n) return 0;
    ++i;
    int nf = 0;
    while (i < n && nf < max_fields) {
        while (i < n && (line[i] == ' ' || line[i] == '\t')) ++i;
        if (i >= n || line[i] == ')') break;
        Field f;
        if (line[i] == '\'') {
            f.quoted = true;
            ++i;
            size_t start = i;
            while (i < n) {
                if (line[i] == '\\') {
                    i += (i + 1 < n) ? 2 : 1;
                    continue;
                }
                if (line[i] == '\'') break;
                ++i;
            }
            f.p = line.data() + start;
            f.len = (uint32_t)(i - start);
            if (i < n) ++i;  // closing quote
        } else {
            size_t start = i;
            while (i < n && line[i] != ',' && line[i] != ')') ++i;
            size_t end = i;
            while (end > start && (line[end - 1] == ' ' || line[end - 1] == '\t')) --end;
            f.p = line.data() + start;
            f.len = (uint32_t)(end - start);
            f.null = (f.len == 4 && std::memcmp(f.p, "NULL", 4) == 0);
        }
        out[nf++] = f;
        while (i < n && (line[i] == ' ' || line[i] == '\t')) ++i;
        if (i < n && line[i] == ',') {
            ++i;
            continue;
        }
        break;
    }
    return nf;
}

inline int64_t field_i64(const Field& f) {
    if (f.null) return 0;
    bool neg = false;
    size_t i = 0;
    if (i < f.len && (f.p[i] == '-' || f.p[i] == '+')) {
        neg = f.p[i] == '-';
        ++i;
    }
    uint64_t v = 0;
    bool overflow = false;
    for (; i < f.len; ++i) {
        char c = f.p[i];
        if (c < '0' || c > '9') break;
        unsigned d = (unsigned)(c - '0');
        if (v > (UINT64_MAX - d) / 10) {
            overflow = true;
            break;
        }
        v = v * 10 + d;
    }
    const uint64_t max_mag = neg ? (uint64_t)INT64_MAX + 1 : (uint64_t)INT64_MAX;
    if (overflow || v > max_mag) return neg ? INT64_MIN : INT64_MAX;
    if (neg && v == (uint64_t)INT64_MAX + 1) return INT64_MIN;
    return neg ? -(int64_t)v : (int64_t)v;
}

inline std::string unescape(std::string_view s) {
    std::string out;
    out.reserve(s.size());
    for (size_t i = 0; i < s.size(); ++i) {
        char c = s[i];
        if (c == '\\' && i + 1 < s.size()) {
            char e = s[++i];
            switch (e) {
                case '0': out.push_back('\0'); break;
                case 'n': out.push_back('\n'); break;
                case 'r': out.push_back('\r'); break;
                case 't': out.push_back('\t'); break;
                case 'b': out.push_back('\b'); break;
                case 'Z': out.push_back(26); break;
                default: out.push_back(e); break;
            }
        } else {
            out.push_back(c);
        }
    }
    return out;
}

// MediaWiki title normalization: underscores become spaces and the first
// character is uppercased (for the namespaces we care about).
inline void normalize_title(std::string& s) {
    for (char& c : s)
        if (c == '_') c = ' ';
    if (!s.empty() && s[0] >= 'a' && s[0] <= 'z') s[0] = (char)(s[0] - 'a' + 'A');
}

// ---------------------------------------------------------------------------
// small binary file helpers
// ---------------------------------------------------------------------------

template <typename T>
inline void write_pod(std::FILE* f, const T& v) {
    if (std::fwrite(&v, sizeof(T), 1, f) != 1) die("write failed");
}

inline void write_checked(std::FILE* f, const void* p, size_t n, const std::string& what) {
    if (n && std::fwrite(p, 1, n, f) != n) die("write failed: " + what);
}

inline void close_checked(std::FILE* f, const std::string& what) {
    bool ok = !std::ferror(f);
    if (std::fclose(f) != 0) ok = false;
    if (!ok) die("write failed: " + what);
}

inline std::FILE* create_file(const std::string& path) {
    std::FILE* f = std::fopen(path.c_str(), "wb");
    if (!f) die("cannot create " + path + ": " + std::strerror(errno));
    return f;
}

inline std::vector<uint8_t> read_file(const std::string& path) {
    std::FILE* f = std::fopen(path.c_str(), "rb");
    if (!f) die("cannot open " + path + ": " + std::strerror(errno));
    std::fseek(f, 0, SEEK_END);
    long sz = std::ftell(f);
    std::fseek(f, 0, SEEK_SET);
    std::vector<uint8_t> out((size_t)sz);
    if (sz && std::fread(out.data(), 1, (size_t)sz, f) != (size_t)sz) die("read failed: " + path);
    std::fclose(f);
    return out;
}

// ---------------------------------------------------------------------------
// zstd helpers
// ---------------------------------------------------------------------------

class Compressor {
public:
    explicit Compressor(int level = 3) {
        ctx_ = ZSTD_createCCtx();
        if (!ctx_) die("ZSTD_createCCtx failed");
        ZSTD_CCtx_setParameter(ctx_, ZSTD_c_compressionLevel, level);
        ZSTD_CCtx_setParameter(ctx_, ZSTD_c_checksumFlag, 1);
    }
    ~Compressor() { ZSTD_freeCCtx(ctx_); }
    Compressor(const Compressor&) = delete;
    Compressor& operator=(const Compressor&) = delete;

    size_t compress(const void* src, size_t n, void* dst, size_t cap) {
        size_t r = ZSTD_compress2(ctx_, dst, cap, src, n);
        if (ZSTD_isError(r)) die(std::string("zstd compress: ") + ZSTD_getErrorName(r));
        return r;
    }

private:
    ZSTD_CCtx* ctx_ = nullptr;
};

inline bool zstd_decompress(const void* src, size_t n, void* dst, size_t cap) {
    size_t r = ZSTD_decompress(dst, cap, src, n);
    return !ZSTD_isError(r) && r == cap;
}

// ---------------------------------------------------------------------------
// graph file headers
// ---------------------------------------------------------------------------

#pragma pack(push, 1)
struct GraphHeader {
    char magic[4];      // "WTF1" or "WTR1"
    uint32_t n;
    uint64_t m;
};
struct TitlesHeader {
    char magic[4];      // "WTT1"
    uint32_t n;
};
struct AllTitlesHeader {
    char magic[4];      // "WTA1"
    uint32_t n;
};
struct PageIdsHeader {
    char magic[4];      // "WTP1"
    uint32_t n;
};
struct WtdHeader {
    char magic[4];          // "WTD1"
    uint32_t version;       // 1
    uint32_t article_count; // N
    uint32_t target_idx;
    uint32_t target_page_id;
    uint8_t max_distance;
    uint8_t flags;          // bit 0: zstd compressed
    uint16_t reserved;
    uint64_t uncompressed_size;
    uint64_t compressed_size;
    uint32_t counts[256];   // counts[d] = #nodes at distance d; 255 = unreachable
    uint64_t build_time_ms;
    uint64_t dump_date;     // YYYYMMDD
};
#pragma pack(pop)

static_assert(sizeof(GraphHeader) == 16, "GraphHeader layout");
static_assert(sizeof(WtdHeader) == 4 + 4 + 4 + 4 + 4 + 1 + 1 + 2 + 8 + 8 + 1024 + 8 + 8,
              "WtdHeader layout");

// ---------------------------------------------------------------------------
// graph reader
// ---------------------------------------------------------------------------

struct Graph {
    Mmap fwd_file;
    Mmap rev_file;
    uint32_t n = 0;
    uint64_t m = 0;
    const uint32_t* foff = nullptr;
    const uint32_t* fedge = nullptr;
    const uint32_t* roff = nullptr;
    const uint32_t* redge = nullptr;

    // Generation only walks reverse edges; pass need_forward=false to open a
    // graph directory that omits forward.bin (smaller CI caches).
    void open(const std::string& dir, bool need_forward = true) {
        rev_file.open(dir + "/reverse.bin");
        if (need_forward) fwd_file.open(dir + "/forward.bin");
        auto load = [&](const Mmap& mm, const char* magic, const uint32_t** off,
                        const uint32_t** edge) {
            check(mm.size() >= sizeof(GraphHeader), "graph file too small");
            const GraphHeader* h = (const GraphHeader*)mm.data();
            check(std::memcmp(h->magic, magic, 4) == 0, "bad graph magic");
            uint32_t nn = h->n;
            uint64_t mm_edges = h->m;
            check(nn != NONE, "graph node count too large");
            const uint64_t off_count = (uint64_t)nn + 1;
            check(off_count <= (UINT64_MAX - sizeof(GraphHeader)) / 4 &&
                      mm_edges <= (UINT64_MAX - sizeof(GraphHeader) - off_count * 4) / 4,
                  "graph size overflow");
            check(mm.size() == sizeof(GraphHeader) + off_count * 4 + mm_edges * 4,
                  "graph file size mismatch");
            if (n == 0) {
                n = nn;
                m = mm_edges;
            } else {
                check(n == nn && m == mm_edges, "forward/reverse graph mismatch");
            }
            *off = (const uint32_t*)(mm.data() + sizeof(GraphHeader));
            *edge = *off + off_count;
            check((*off)[0] == 0 && (*off)[nn] == mm_edges, "bad graph offsets");
            for (uint64_t i = 0; i < nn; ++i)
                check((*off)[i] <= (*off)[i + 1], "bad graph offsets");
        };
        if (need_forward) load(fwd_file, "WTF1", &foff, &fedge);
        load(rev_file, "WTR1", &roff, &redge);
    }

    uint32_t out_degree(uint32_t u) const { return foff[u + 1] - foff[u]; }
    uint32_t in_degree(uint32_t u) const { return roff[u + 1] - roff[u]; }
};

// ---------------------------------------------------------------------------
// title readers
// ---------------------------------------------------------------------------

struct Titles {
    Mmap mm;
    uint32_t n = 0;
    const uint64_t* off = nullptr;
    const char* blob = nullptr;

    void open(const std::string& path) {
        mm.open(path);
        check(mm.size() >= sizeof(TitlesHeader), "titles file too small");
        const TitlesHeader* h = (const TitlesHeader*)mm.data();
        check(std::memcmp(h->magic, "WTT1", 4) == 0, "bad titles magic");
        n = h->n;
        check(n != NONE, "titles node count too large");
        const uint64_t off_bytes = ((uint64_t)n + 1) * sizeof(uint64_t);
        check(mm.size() >= sizeof(TitlesHeader) + off_bytes, "titles file too small");
        off = (const uint64_t*)(mm.data() + sizeof(TitlesHeader));
        blob = (const char*)(mm.data() + sizeof(TitlesHeader) + off_bytes);
        const uint64_t blob_size = mm.size() - sizeof(TitlesHeader) - off_bytes;
        check(off[0] == 0, "bad titles offsets");
        for (uint32_t i = 0; i < n; ++i)
            check(off[i] <= off[i + 1] && off[i + 1] <= blob_size, "bad titles offsets");
    }

    std::string_view get(uint32_t i) const {
        check(i < n, "title index out of range");
        uint64_t a = off[i], b = off[i + 1];
        return std::string_view(blob + a, (size_t)(b - a));
    }

    uint32_t find(std::string_view title) const {
        uint32_t lo = 0, hi = n;
        while (lo < hi) {
            uint32_t mid = lo + (hi - lo) / 2;
            if (get(mid) < title)
                lo = mid + 1;
            else
                hi = mid;
        }
        if (lo < n && get(lo) == title) return lo;
        return NONE;
    }
};

struct AllTitles {
    Mmap mm;
    uint32_t n = 0;
    const uint64_t* off = nullptr;
    const uint32_t* idx = nullptr;
    const char* blob = nullptr;

    void open(const std::string& path) {
        mm.open(path);
        check(mm.size() >= sizeof(AllTitlesHeader), "all_titles file too small");
        const AllTitlesHeader* h = (const AllTitlesHeader*)mm.data();
        check(std::memcmp(h->magic, "WTA1", 4) == 0, "bad all_titles magic");
        n = h->n;
        check(n != NONE, "all_titles node count too large");
        const uint64_t off_bytes = ((uint64_t)n + 1) * sizeof(uint64_t);
        const uint64_t idx_bytes = (uint64_t)n * sizeof(uint32_t);
        check(mm.size() >= sizeof(AllTitlesHeader) + off_bytes + idx_bytes,
              "all_titles file too small");
        off = (const uint64_t*)(mm.data() + sizeof(AllTitlesHeader));
        idx = (const uint32_t*)(mm.data() + sizeof(AllTitlesHeader) + off_bytes);
        blob = (const char*)(mm.data() + sizeof(AllTitlesHeader) + off_bytes + idx_bytes);
        const uint64_t blob_size = mm.size() - sizeof(AllTitlesHeader) - off_bytes - idx_bytes;
        check(off[0] == 0, "bad all_titles offsets");
        for (uint32_t i = 0; i < n; ++i)
            check(off[i] <= off[i + 1] && off[i + 1] <= blob_size, "bad all_titles offsets");
    }

    std::string_view get(uint32_t i) const {
        check(i < n, "all_titles index out of range");
        uint64_t a = off[i], b = off[i + 1];
        return std::string_view(blob + a, (size_t)(b - a));
    }

    uint32_t find(std::string_view title) const {
        uint32_t lo = 0, hi = n;
        while (lo < hi) {
            uint32_t mid = lo + (hi - lo) / 2;
            if (get(mid) < title)
                lo = mid + 1;
            else
                hi = mid;
        }
        if (lo < n && get(lo) == title) return idx[lo];
        return NONE;
    }
};

struct PageIds {
    Mmap mm;
    uint32_t n = 0;
    const uint32_t* ids = nullptr;

    void open(const std::string& path) {
        mm.open(path);
        check(mm.size() >= sizeof(PageIdsHeader), "pageids file too small");
        const PageIdsHeader* h = (const PageIdsHeader*)mm.data();
        check(std::memcmp(h->magic, "WTP1", 4) == 0, "bad pageids magic");
        n = h->n;
        ids = (const uint32_t*)(mm.data() + sizeof(PageIdsHeader));
        check(mm.size() == sizeof(PageIdsHeader) + (uint64_t)n * 4, "pageids size mismatch");
    }
};

// ---------------------------------------------------------------------------
// tablebase path helpers
// ---------------------------------------------------------------------------

inline std::string ending_path(const std::string& dir, uint32_t idx) {
    char shard[8];
    std::snprintf(shard, sizeof(shard), "%02x", idx & 0xFF);
    return dir + "/" + shard + "/" + std::to_string(idx) + ".wtd";
}

inline bool read_wtd_header(const std::string& path, WtdHeader& h) {
    std::FILE* f = std::fopen(path.c_str(), "rb");
    if (!f) return false;
    bool ok = std::fread(&h, sizeof(h), 1, f) == 1;
    long file_size = -1;
    if (ok && std::fseek(f, 0, SEEK_END) == 0) file_size = std::ftell(f);
    std::fclose(f);
    if (!ok || file_size < 0) return false;
    if (std::memcmp(h.magic, "WTD1", 4) != 0 || h.version != 1) return false;
    if (h.flags & ~1u) return false;
    if (h.article_count == 0 || h.article_count == NONE) return false;
    if (h.uncompressed_size != h.article_count) return false;
    const uint64_t payload_size = (h.flags & 1) ? h.compressed_size : h.uncompressed_size;
    if ((uint64_t)file_size != sizeof(WtdHeader) + payload_size) return false;
    if (h.target_idx >= h.article_count) return false;
    if (h.max_distance >= UNREACHABLE) return false;
    uint64_t total = 0;
    for (int d = 0; d < 256; ++d) total += h.counts[d];
    if (total != h.article_count || h.counts[0] != 1) return false;
    for (unsigned d = (unsigned)h.max_distance + 1; d < UNREACHABLE; ++d)
        if (h.counts[d] != 0) return false;
    return true;
}

// Loads a tablebase distance array.  Returns false if the file is missing or
// inconsistent with the graph.
inline bool load_wtd(const std::string& path, uint32_t expected_n, uint32_t expected_target,
                     WtdHeader& h, std::vector<uint8_t>& dist) {
    if (!read_wtd_header(path, h)) return false;
    if (h.article_count != expected_n || h.article_count == 0) return false;
    if (expected_target != NONE && h.target_idx != expected_target) return false;
    std::FILE* f = std::fopen(path.c_str(), "rb");
    if (!f) return false;
    bool ok = false;
    if (std::fseek(f, (long)sizeof(WtdHeader), SEEK_SET) == 0) {
        dist.resize(expected_n);
        if (h.flags & 1) {
            std::vector<uint8_t> comp((size_t)h.compressed_size);
            ok = (comp.empty() || std::fread(comp.data(), 1, comp.size(), f) == comp.size()) &&
                 zstd_decompress(comp.data(), comp.size(), dist.data(), dist.size());
        } else {
            ok = std::fread(dist.data(), 1, dist.size(), f) == dist.size();
        }
    }
    std::fclose(f);
    return ok;
}

inline uint64_t parse_u64_arg(const char* opt, const char* value) {
    std::string_view v(value ? value : "");
    uint64_t out = 0;
    auto [p, ec] = std::from_chars(v.data(), v.data() + v.size(), out, 10);
    if (ec != std::errc() || p != v.data() + v.size())
        die(std::string("invalid value for ") + opt + ": " + (value ? value : ""));
    return out;
}

inline size_t parse_size_arg(const char* opt, const char* value) {
    uint64_t v = parse_u64_arg(opt, value);
    if (v > (uint64_t)SIZE_MAX) die(std::string("value too large for ") + opt);
    return (size_t)v;
}

inline int parse_int_arg(const char* opt, const char* value) {
    std::string_view v(value ? value : "");
    int out = 0;
    auto [p, ec] = std::from_chars(v.data(), v.data() + v.size(), out, 10);
    if (ec != std::errc() || p != v.data() + v.size())
        die(std::string("invalid value for ") + opt + ": " + (value ? value : ""));
    return out;
}

inline std::string json_escape(std::string_view s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (char c : s) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if ((unsigned char)c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", (unsigned char)c);
                    out += buf;
                } else {
                    out.push_back(c);
                }
        }
    }
    return out;
}

inline std::string trim(std::string_view s) {
    size_t a = 0, b = s.size();
    while (a < b && (s[a] == ' ' || s[a] == '\t' || s[a] == '\r' || s[a] == '\n')) ++a;
    while (b > a && (s[b - 1] == ' ' || s[b - 1] == '\t' || s[b - 1] == '\r' || s[b - 1] == '\n')) --b;
    return std::string(s.substr(a, b - a));
}

}  // namespace wtb
