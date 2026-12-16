// diff.cpp -- compare two tablebase snapshots and emit compact distance deltas.

#include "common.hpp"
#include "commands.hpp"

#include <dirent.h>
#include <unordered_map>

namespace wtb {
namespace {

// One byte per article, in the *new* snapshot's node order.
//
//   0        distance unchanged
//   1..99    old distance when it differs from the new distance
//   100+d    new distance is unreachable, old distance was d (1..99)
//   254      article did not exist in the old snapshot
//   255      old distance was unreachable, new distance is reachable
//
// Wikipedia article distances are tiny (max 6 in this build), so 1..99 is
// ample room for a literal old distance.
constexpr uint8_t DX_UNCHANGED = 0;
constexpr uint8_t DX_NEW_UNREACHABLE = 100;
constexpr uint8_t DX_OLD_ABSENT = 254;
constexpr uint8_t DX_OLD_UNREACHABLE = 255;

#pragma pack(push, 1)
struct WdxHeader {
    char magic[4];           // "WTDX"
    uint32_t version;         // 1
    uint32_t article_count;   // new graph node count
    uint32_t target_idx;      // new ending node
    uint32_t old_target_idx;  // old ending node, or NONE
    uint32_t target_page_id;
    uint8_t flags;            // bit 0: zstd compressed
    uint8_t reserved[3];
    uint64_t uncompressed_size;
    uint64_t compressed_size;
};
#pragma pack(pop)

static_assert(sizeof(WdxHeader) == 44, "WdxHeader layout");

struct TableRef {
    uint32_t idx = NONE;
    uint32_t page_id = 0;
    std::string path;
};

std::vector<TableRef> scan_wtd(const std::string& dir) {
    std::vector<TableRef> out;
    for (int shard = 0; shard < 256; ++shard) {
        char name[8];
        std::snprintf(name, sizeof(name), "%02x", shard);
        std::string sub = dir + "/" + name;
        DIR* dp = ::opendir(sub.c_str());
        if (!dp) continue;
        while (struct dirent* de = ::readdir(dp)) {
            std::string file = de->d_name;
            if (file.size() < 5 || file.compare(file.size() - 4, 4, ".wtd") != 0) continue;
            WtdHeader h;
            std::string path = sub + "/" + file;
            if (!read_wtd_header(path, h)) continue;
            if (h.article_count == 0) continue;
            out.push_back({h.target_idx, h.target_page_id, path});
        }
        ::closedir(dp);
    }
    std::sort(out.begin(), out.end(), [](const TableRef& a, const TableRef& b) {
        return a.idx < b.idx;
    });
    return out;
}

std::string utc_now() {
    std::time_t t = std::time(nullptr);
    struct tm tmv;
    gmtime_r(&t, &tmv);
    char buf[64];
    std::strftime(buf, sizeof(buf), "%Y-%m-%dT%H:%M:%SZ", &tmv);
    return buf;
}

void write_json_atomic(const std::string& path, const std::string& body) {
    std::string tmp = path + ".tmp." + std::to_string((long)getpid());
    std::FILE* f = std::fopen(tmp.c_str(), "wb");
    if (!f) die("cannot create " + tmp + ": " + std::strerror(errno));
    if (std::fwrite(body.data(), 1, body.size(), f) != body.size()) {
        std::fclose(f);
        std::remove(tmp.c_str());
        die("write failed: " + tmp);
    }
    close_checked(f, tmp);
    if (std::rename(tmp.c_str(), path.c_str()) != 0) {
        std::remove(tmp.c_str());
        die("rename failed: " + path + ": " + std::strerror(errno));
    }
}

void write_diff(const std::string& out_dir, const std::string& new_graph,
                const std::string& old_graph, const Titles& new_titles,
                const TableRef& new_ref, const TableRef* old_ref,
                const std::vector<uint32_t>& new_to_old, uint32_t old_n, uint32_t new_n,
                bool force) {
    char shard[8];
    std::snprintf(shard, sizeof(shard), "%02x", new_ref.idx & 0xFF);
    std::string dir = out_dir + "/" + shard;
    if (::mkdir(dir.c_str(), 0755) != 0 && errno != EEXIST)
        die("cannot create " + dir + ": " + std::strerror(errno));
    std::string path = dir + "/" + std::to_string(new_ref.idx) + ".wdx";
    std::string jpath = dir + "/" + std::to_string(new_ref.idx) + ".json";

    WtdHeader nh;
    std::vector<uint8_t> new_dist;
    check(load_wtd(new_ref.path, new_n, new_ref.idx, nh, new_dist),
          "cannot load new table " + new_ref.path);

    const uint32_t old_idx = old_ref ? old_ref->idx : NONE;

    if (!force) {
        std::FILE* f = std::fopen(path.c_str(), "rb");
        if (f) {
            WdxHeader h;
            bool ok = std::fread(&h, sizeof(h), 1, f) == 1;
            std::fclose(f);
            struct stat st;
            if (ok && std::memcmp(h.magic, "WTDX", 4) == 0 && h.version == 1 &&
                h.article_count == new_n && h.target_idx == new_ref.idx &&
                h.old_target_idx == old_idx && h.target_page_id == new_ref.page_id &&
                h.uncompressed_size == new_n &&
                ::stat(path.c_str(), &st) == 0 &&
                (uint64_t)st.st_size == sizeof(WdxHeader) + h.compressed_size) {
                return;
            }
        }
    }

    std::vector<uint8_t> old_dist;
    uint8_t old_max = 0;
    uint64_t old_reachable = 0;
    if (old_ref) {
        WtdHeader oh;
        check(load_wtd(old_ref->path, old_n, old_idx, oh, old_dist),
              "cannot load old table " + old_ref->path);
        old_max = oh.max_distance;
        old_reachable = (uint64_t)old_n - oh.counts[UNREACHABLE];
    }

    std::vector<uint8_t> diff(new_n);
    uint64_t unchanged = 0, faster = 0, slower = 0;
    uint64_t old_absent = 0, became_reachable = 0, became_unreachable = 0;
    uint64_t common_reachable = 0, sum_old = 0, sum_new = 0;
    int64_t delta_sum = 0;
    uint64_t common = 0;
    uint64_t delta_hist[21] = {0};

    for (uint32_t j = 0; j < new_n; ++j) {
        const uint32_t i = new_to_old[j];
        if (i == NONE) {
            diff[j] = DX_OLD_ABSENT;
            ++old_absent;
            continue;
        }
        ++common;
        const uint8_t nd = new_dist[j];
        const uint8_t od = old_ref ? old_dist[i] : UNREACHABLE;
        if (od == UNREACHABLE && nd == UNREACHABLE) {
            diff[j] = DX_UNCHANGED;
            ++unchanged;
            continue;
        }
        if (nd == UNREACHABLE) {
            if (od >= 100) die("old distance too large for diff encoding");
            diff[j] = (uint8_t)(DX_NEW_UNREACHABLE + od);
            ++became_unreachable;
            continue;
        }
        if (od == UNREACHABLE) {
            diff[j] = DX_OLD_UNREACHABLE;
            ++became_reachable;
            continue;
        }
        ++common_reachable;
        sum_old += od;
        sum_new += nd;
        if (od == nd) {
            diff[j] = DX_UNCHANGED;
            ++unchanged;
        } else if (nd < od) {
            if (od >= 100) die("old distance too large for diff encoding");
            diff[j] = od;
            ++faster;
            delta_sum += (int64_t)nd - (int64_t)od;
            if (od - nd <= 10) ++delta_hist[10 - (int)(od - nd)];
        } else {
            if (od >= 100) die("old distance too large for diff encoding");
            diff[j] = od;
            ++slower;
            delta_sum += (int64_t)nd - (int64_t)od;
            if (nd - od <= 10) ++delta_hist[10 + (int)(nd - od)];
        }
    }

    std::vector<uint8_t> comp(ZSTD_compressBound(new_n));
    Compressor compressor(3);
    size_t csize = compressor.compress(diff.data(), diff.size(), comp.data(), comp.size());

    WdxHeader h;
    std::memset(&h, 0, sizeof(h));
    std::memcpy(h.magic, "WTDX", 4);
    h.version = 1;
    h.article_count = new_n;
    h.target_idx = new_ref.idx;
    h.old_target_idx = old_idx;
    h.target_page_id = new_ref.page_id;
    h.flags = 1;
    h.uncompressed_size = new_n;
    h.compressed_size = csize;

    std::string tmp = path + ".tmp." + std::to_string((long)getpid());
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

    const double mean_old = common_reachable ? (double)sum_old / (double)common_reachable : 0.0;
    const double mean_new = common_reachable ? (double)sum_new / (double)common_reachable : 0.0;
    const int64_t net = delta_sum;
    std::string hist_json = "{";
    for (int k = 0; k < 21; ++k) {
        if (!delta_hist[k]) continue;
        if (hist_json.size() > 1) hist_json += ",";
        hist_json += "\"" + std::to_string(k - 10) + "\":" + std::to_string(delta_hist[k]);
    }
    hist_json += "}";
    std::string title = std::string(new_titles.get(new_ref.idx));
    std::string body = fmt(
        "{\"target_idx\":%u,\"old_target_idx\":%u,\"page_id\":%u,\"title\":\"%s\","
        "\"new_max\":%u,\"old_max\":%u,\"new_reachable\":%u,\"old_reachable\":%u,"
        "\"common\":%llu,\"unchanged\":%llu,\"faster\":%llu,\"slower\":%llu,"
        "\"changed\":%llu,\"old_absent\":%llu,"
        "\"became_reachable\":%llu,\"became_unreachable\":%llu,"
        "\"common_reachable\":%llu,\"delta_hist\":%s,"
        "\"mean_old\":%.6f,\"mean_new\":%.6f,\"mean_delta\":%.6f,\"net_jump\":%lld,"
        "\"file_bytes\":%llu,\"generated_utc\":\"%s\"}\n",
        new_ref.idx, old_idx, new_ref.page_id, json_escape(title).c_str(), (unsigned)nh.max_distance,
        (unsigned)old_max, (unsigned)((uint64_t)new_n - nh.counts[UNREACHABLE]),
        (unsigned)old_reachable, (unsigned long long)common, (unsigned long long)unchanged,
        (unsigned long long)faster, (unsigned long long)slower,
        (unsigned long long)(faster + slower), (unsigned long long)old_absent,
        (unsigned long long)became_reachable, (unsigned long long)became_unreachable,
        (unsigned long long)common_reachable, hist_json.c_str(), mean_old, mean_new,
        mean_new - mean_old, net,
        (unsigned long long)(sizeof(h) + csize), utc_now().c_str());
    write_json_atomic(jpath, body);

    std::fprintf(stderr,
                 "  %-48.48s common=%llu faster=%llu slower=%llu absent=%llu (%0.2f MB)\n",
                 title.c_str(), (unsigned long long)common, (unsigned long long)faster,
                 (unsigned long long)slower, (unsigned long long)old_absent,
                 (sizeof(h) + csize) / 1e6);
}

}  // namespace

int cmd_diff(int argc, char** argv) {
    std::string old_graph = "archive/2026-11-01/graph";
    std::string new_graph = "graph";
    std::string old_endings = "archive/2026-11-01/endings";
    std::string new_endings = "endings";
    std::string out_dir = "diffs";
    int threads = (int)std::thread::hardware_concurrency();
    size_t limit = 0;
    bool force = false;

    for (int i = 1; i < argc; ++i) {
        std::string a = argv[i];
        if (a == "--old-graph" && i + 1 < argc) old_graph = argv[++i];
        else if (a == "--new-graph" && i + 1 < argc) new_graph = argv[++i];
        else if (a == "--old-endings" && i + 1 < argc) old_endings = argv[++i];
        else if (a == "--new-endings" && i + 1 < argc) new_endings = argv[++i];
        else if (a == "--out" && i + 1 < argc) out_dir = argv[++i];
        else if (a == "--threads" && i + 1 < argc) threads = parse_int_arg("--threads", argv[++i]);
        else if (a == "--limit" && i + 1 < argc) limit = (size_t)parse_u64_arg("--limit", argv[++i]);
        else if (a == "--force") force = true;
        else die("unknown diff option: " + a);
    }
    if (threads < 1) threads = 1;

    PageIds old_ids, new_ids;
    old_ids.open(old_graph + "/pageids.bin");
    new_ids.open(new_graph + "/pageids.bin");
    Titles new_titles;
    new_titles.open(new_graph + "/titles.bin");
    const uint32_t old_n = old_ids.n;
    const uint32_t new_n = new_ids.n;
    check(new_titles.n == new_n, "new graph titles/pageids mismatch");

    std::unordered_map<uint32_t, TableRef> old_by_pid;
    for (const auto& ref : scan_wtd(old_endings)) old_by_pid.emplace(ref.page_id, ref);

    std::vector<TableRef> new_tables = scan_wtd(new_endings);
    check(!new_tables.empty(), "no .wtd tables in " + new_endings);
    if (limit && limit < new_tables.size()) new_tables.resize(limit);

    std::fprintf(stderr, "diff: old=%u nodes / %zu endings, new=%u nodes / %zu endings\n",
                 old_n, old_by_pid.size(), new_n, new_tables.size());

    // Map new node ids back to old node ids through the stable page id.
    uint32_t max_old_pid = 0;
    for (uint32_t i = 0; i < old_n; ++i)
        if (old_ids.ids[i] > max_old_pid) max_old_pid = old_ids.ids[i];
    std::vector<uint32_t> old_by_page((size_t)max_old_pid + 1, NONE);
    for (uint32_t i = 0; i < old_n; ++i) old_by_page[old_ids.ids[i]] = i;
    std::vector<uint32_t> new_to_old(new_n, NONE);
    uint64_t common = 0;
    for (uint32_t j = 0; j < new_n; ++j) {
        uint32_t pid = new_ids.ids[j];
        if (pid <= max_old_pid) {
            uint32_t i = old_by_page[pid];
            if (i != NONE) {
                new_to_old[j] = i;
                ++common;
            }
        }
    }
    const uint64_t added = new_n - common;
    const uint64_t removed = old_n - common;

    if (::mkdir(out_dir.c_str(), 0755) != 0 && errno != EEXIST)
        die("cannot create " + out_dir + ": " + std::strerror(errno));
    for (int shard = 0; shard < 256; ++shard) {
        char name[8];
        std::snprintf(name, sizeof(name), "%02x", shard);
        std::string sub = out_dir + "/" + name;
        if (::mkdir(sub.c_str(), 0755) != 0 && errno != EEXIST)
            die("cannot create " + sub + ": " + std::strerror(errno));
    }

    std::atomic<size_t> next{0};
    std::atomic<uint64_t> done{0};
    std::mutex log_mutex;
    size_t missing_old = 0;
    auto worker = [&]() {
        while (true) {
            size_t k = next.fetch_add(1);
            if (k >= new_tables.size()) break;
            const TableRef& nt = new_tables[k];
            auto it = old_by_pid.find(nt.page_id);
            const TableRef* ot = it == old_by_pid.end() ? nullptr : &it->second;
            try {
                write_diff(out_dir, new_graph, old_graph, new_titles, nt, ot, new_to_old,
                           old_n, new_n, force);
            } catch (const std::exception& e) {
                std::lock_guard<std::mutex> lk(log_mutex);
                std::fprintf(stderr, "diff failed for %s: %s\n", nt.path.c_str(), e.what());
                std::exit(1);
            }
            uint64_t d = done.fetch_add(1) + 1;
            if (d % 100 == 0 || d == new_tables.size()) {
                std::lock_guard<std::mutex> lk(log_mutex);
                std::fprintf(stderr, "diff: %llu/%zu tables\n", (unsigned long long)d,
                             new_tables.size());
            }
        }
    };
    std::vector<std::thread> pool;
    int nt = std::min<int>(threads, (int)new_tables.size());
    for (int i = 0; i < nt; ++i) pool.emplace_back(worker);
    for (auto& t : pool) t.join();

    for (const auto& t : new_tables)
        if (!old_by_pid.count(t.page_id)) ++missing_old;

    std::string summary = fmt(
        "{\"old_articles\":%u,\"new_articles\":%u,\"common\":%llu,\"added\":%llu,"
        "\"removed\":%llu,\"endings\":%zu,\"endings_without_old\":%zu,"
        "\"generated_utc\":\"%s\"}\n",
        old_n, new_n, (unsigned long long)common, (unsigned long long)added,
        (unsigned long long)removed, new_tables.size(), missing_old, utc_now().c_str());
    write_json_atomic(out_dir + "/summary.json", summary);
    std::fprintf(stderr, "diff summary: %s", summary.c_str());
    return 0;
}

}  // namespace wtb
