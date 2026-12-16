// gen.cpp -- generate one reverse-BFS tablebase per ending article.

#include "common.hpp"
#include "commands.hpp"

#include <sys/stat.h>
#include <sys/types.h>
#include <unordered_set>

namespace wtb {
namespace {

struct Target {
    uint32_t idx;
    std::string input_title;
};

std::string utc_now() {
    std::time_t t = std::time(nullptr);
    struct tm tmv;
    gmtime_r(&t, &tmv);
    char buf[64];
    std::strftime(buf, sizeof(buf), "%Y-%m-%dT%H:%M:%SZ", &tmv);
    return buf;
}

uint32_t resolve_title(const std::string& raw, const AllTitles& at, const Titles& titles) {
    std::string s = trim(raw);
    if (s.empty()) return NONE;
    auto valid = [&](uint32_t idx) { return idx != NONE && idx < titles.n; };
    uint32_t idx = at.find(s);
    if (valid(idx)) return idx;
    std::string n = s;
    normalize_title(n);
    idx = at.find(n);
    if (valid(idx)) return idx;
    idx = titles.find(s);
    if (valid(idx)) return idx;
    idx = titles.find(n);
    return valid(idx) ? idx : NONE;
}

bool valid_existing(const std::string& path, uint32_t n, uint32_t target,
                    uint32_t target_page_id, uint64_t dump_date) {
    WtdHeader h;
    if (!read_wtd_header(path, h)) return false;
    if (h.version != 1 || h.article_count != n || h.target_idx != target) return false;
    if (h.target_page_id != target_page_id) return false;
    if (dump_date != 0 && h.dump_date != dump_date) return false;
    return true;
}

void write_target(const std::string& out_dir, const Graph& g, const Titles& titles,
                  const PageIds& pageids, uint32_t target, int level, uint64_t dump_date,
                  bool force, std::mutex& log_mutex, size_t done, size_t total) {
    std::string path = ending_path(out_dir, target);
    if (!force && valid_existing(path, g.n, target, pageids.ids[target], dump_date)) {
        std::lock_guard<std::mutex> lk(log_mutex);
        std::fprintf(stderr, "[skip %zu/%zu] %.*s\n", done, total, (int)titles.get(target).size(),
                     titles.get(target).data());
        return;
    }

    uint64_t t0 = now_ms();
    std::vector<uint8_t> dist(g.n);
    std::memset(dist.data(), UNREACHABLE, dist.size());
    // A bitset visited test is ~8x smaller than the distance array and fits in
    // L2, while dist[] is written only when a node is first discovered.
    std::vector<uint64_t> visited(((size_t)g.n + 63) / 64, 0);
    std::vector<uint32_t> queue(g.n);
    dist[target] = 0;
    visited[target >> 6] |= 1ULL << (target & 63);
    queue[0] = target;
    uint32_t head = 0, tail = 1, level_end = 1;
    uint32_t counts[256] = {0};
    counts[0] = 1;
    uint8_t maxd = 0;
    uint8_t depth = 0;

    while (head < tail) {
        uint32_t u = queue[head++];
        uint32_t begin = g.roff[u], end = g.roff[u + 1];
        if (depth < 254) {
            uint8_t nd = (uint8_t)(depth + 1);
            for (uint32_t i = begin; i < end; ++i) {
                uint32_t v = g.redge[i];
                uint64_t bit = 1ULL << (v & 63);
                uint64_t& word = visited[v >> 6];
                if (!(word & bit)) {
                    word |= bit;
                    dist[v] = nd;
                    ++counts[nd];
                    if (nd > maxd) maxd = nd;
                    queue[tail++] = v;
                }
            }
        }
        if (head == level_end) {
            level_end = tail;
            ++depth;
        }
    }
    counts[UNREACHABLE] = g.n - tail;

    std::vector<uint8_t> comp(ZSTD_compressBound(g.n));
    Compressor compressor(level);
    size_t csize = compressor.compress(dist.data(), dist.size(), comp.data(), comp.size());
    uint64_t bfs_ms = now_ms() - t0;

    WtdHeader h;
    std::memset(&h, 0, sizeof(h));
    std::memcpy(h.magic, "WTD1", 4);
    h.version = 1;
    h.article_count = g.n;
    h.target_idx = target;
    h.target_page_id = pageids.ids[target];
    h.max_distance = maxd;
    h.flags = 1;  // zstd
    h.uncompressed_size = g.n;
    h.compressed_size = csize;
    std::memcpy(h.counts, counts, sizeof(counts));
    h.build_time_ms = bfs_ms;
    h.dump_date = dump_date;

    static thread_local uint64_t tmp_seq = 0;
    std::string tmp = path + ".tmp." + std::to_string((long)getpid()) + "." +
                      std::to_string((unsigned long long)++tmp_seq);
    std::FILE* f = std::fopen(tmp.c_str(), "wb");
    if (!f) die("cannot create " + tmp + ": " + std::strerror(errno));
    if (std::fwrite(&h, sizeof(h), 1, f) != 1 ||
        std::fwrite(comp.data(), 1, csize, f) != csize) {
        std::fclose(f);
        std::remove(tmp.c_str());
        die("write failed: " + tmp);
    }
    close_checked(f, path);
    if (std::rename(tmp.c_str(), path.c_str()) != 0) {
        std::remove(tmp.c_str());
        die("rename failed: " + path + ": " + std::strerror(errno));
    }

    // Per-ending metadata, also atomically replaced.
    std::string jpath = path.substr(0, path.size() - 4) + ".json";
    std::string jtmp = jpath + ".tmp." + std::to_string((long)getpid()) + "." +
                       std::to_string((unsigned long long)tmp_seq);
    std::FILE* jf = std::fopen(jtmp.c_str(), "wb");
    if (!jf) die("cannot create " + jtmp + ": " + std::strerror(errno));
    std::string title = std::string(titles.get(target));
    bool jok = std::fprintf(jf,
                            "{\"target_idx\":%u,\"page_id\":%u,\"title\":\"%s\","
                            "\"max_distance\":%u,\"reachable\":%u,\"unreachable\":%u,"
                            "\"counts\":[",
                            target, pageids.ids[target], json_escape(title).c_str(),
                            (unsigned)maxd, (unsigned)(g.n - counts[UNREACHABLE]),
                            (unsigned)counts[UNREACHABLE]) >= 0;
    for (unsigned d = 0; jok && d <= maxd; ++d)
        jok = std::fprintf(jf, "%s%u", d ? "," : "", counts[d]) >= 0;
    if (jok)
        jok = std::fprintf(jf,
                           "],\"dump_date\":%llu,\"bfs_ms\":%llu,\"file_bytes\":%llu,"
                           "\"generated_utc\":\"%s\"}\n",
                           (unsigned long long)dump_date, (unsigned long long)bfs_ms,
                           (unsigned long long)(sizeof(h) + csize), utc_now().c_str()) >= 0;
    if (std::fclose(jf) != 0) jok = false;
    if (!jok || std::rename(jtmp.c_str(), jpath.c_str()) != 0) {
        std::remove(jtmp.c_str());
        die("write failed: " + jpath + ": " + std::strerror(errno));
    }

    {
        std::lock_guard<std::mutex> lk(log_mutex);
        std::fprintf(stderr,
                     "[done %zu/%zu] %.*s  max=%u reach=%u  bfs=%.2fs  %.2f MB  %.1fs elapsed\n",
                     done, total, (int)titles.get(target).size(), titles.get(target).data(),
                     (unsigned)maxd, (unsigned)(g.n - counts[UNREACHABLE]), bfs_ms / 1000.0,
                     (sizeof(h) + csize) / 1e6, (now_ms() - t0) / 1000.0);
    }
}

}  // namespace

int cmd_gen(int argc, char** argv) {
    std::string graph_dir = "graph";
    std::string out_dir = "endings";
    std::string endings_file;
    int threads = (int)std::thread::hardware_concurrency();
    int level = 3;
    size_t limit = 0;
    size_t start = 0;
    bool force = false;
    bool dry_run = false;
    uint64_t dump_date = 0;

    for (int i = 1; i < argc; ++i) {
        std::string a = argv[i];
        if (a == "--graph" && i + 1 < argc) graph_dir = argv[++i];
        else if (a == "--out" && i + 1 < argc) out_dir = argv[++i];
        else if (a == "--endings" && i + 1 < argc) endings_file = argv[++i];
        else if (a == "--threads" && i + 1 < argc) threads = parse_int_arg("--threads", argv[++i]);
        else if (a == "--level" && i + 1 < argc) level = parse_int_arg("--level", argv[++i]);
        else if (a == "--limit" && i + 1 < argc) limit = parse_size_arg("--limit", argv[++i]);
        else if (a == "--start" && i + 1 < argc) start = parse_size_arg("--start", argv[++i]);
        else if (a == "--date" && i + 1 < argc) dump_date = parse_u64_arg("--date", argv[++i]);
        else if (a == "--force") force = true;
        else if (a == "--dry-run") dry_run = true;
        else die("unknown gen option: " + a);
    }
    if (endings_file.empty()) die("gen requires --endings FILE");
    if (threads < 1) threads = 1;
    if (level < 1 || level > 22) die("gen --level must be between 1 and 22");

    Graph g;
    g.open(graph_dir, /*need_forward=*/false);
    Titles titles;
    titles.open(graph_dir + "/titles.bin");
    AllTitles all;
    all.open(graph_dir + "/all_titles.bin");
    PageIds pageids;
    pageids.open(graph_dir + "/pageids.bin");
    check(titles.n == g.n && pageids.n == g.n, "graph/titles/pageids size mismatch");

    std::ifstream in(endings_file);
    if (!in) die("cannot open endings file " + endings_file);
    std::vector<Target> targets;
    std::string line;
    while (std::getline(in, line)) {
        std::string s = trim(line);
        if (s.empty() || s[0] == '#') continue;
        size_t tab = s.find('\t');
        if (tab != std::string::npos) s.resize(tab);
        uint32_t idx = resolve_title(s, all, titles);
        if (idx == NONE) {
            std::fprintf(stderr, "warning: cannot resolve ending '%s'\n", s.c_str());
            continue;
        }
        targets.push_back({idx, s});
    }
    std::sort(targets.begin(), targets.end(), [](const Target& a, const Target& b) {
        return a.idx < b.idx;
    });
    targets.erase(std::unique(targets.begin(), targets.end(),
                              [](const Target& a, const Target& b) { return a.idx == b.idx; }),
                  targets.end());
    std::fprintf(stderr, "resolved %zu unique endings\n", targets.size());
    if (start > targets.size()) start = targets.size();
    size_t end = targets.size();
    if (limit && limit < end - start) end = start + limit;

    if (dry_run) {
        for (size_t i = start; i < end; ++i)
            std::printf("%u\t%s\n", targets[i].idx, std::string(titles.get(targets[i].idx)).c_str());
        return 0;
    }

    if (::mkdir(out_dir.c_str(), 0755) != 0 && errno != EEXIST)
        die("cannot create " + out_dir + ": " + std::strerror(errno));
    for (int i = 0; i < 256; ++i) {
        char shard[8];
        std::snprintf(shard, sizeof(shard), "%02x", i);
        std::string p = out_dir + "/" + shard;
        if (::mkdir(p.c_str(), 0755) != 0 && errno != EEXIST)
            die("cannot create " + p + ": " + std::strerror(errno));
    }

    std::atomic<size_t> next{start};
    std::mutex log_mutex;
    size_t total = end;
    auto worker = [&]() {
        while (true) {
            size_t i = next.fetch_add(1);
            if (i >= end) break;
            write_target(out_dir, g, titles, pageids, targets[i].idx, level, dump_date, force,
                         log_mutex, i + 1, total);
        }
    };
    std::vector<std::thread> pool;
    int nt = std::min<int>(threads, (int)std::max<size_t>(1, end - start));
    for (int i = 0; i < nt; ++i) pool.emplace_back(worker);
    for (auto& t : pool) t.join();
    std::fprintf(stderr, "generation finished: %zu targets in range [%zu,%zu)\n", end - start, start,
                 end);
    return 0;
}

}  // namespace wtb
