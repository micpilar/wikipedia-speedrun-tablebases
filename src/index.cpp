// index.cpp -- aggregate generated .wtd headers into a manifest.

#include "common.hpp"
#include "commands.hpp"

#include <dirent.h>
#include <filesystem>
#include <sys/stat.h>

namespace wtb {
namespace {

struct Row {
    uint32_t idx;
    WtdHeader h;
    uint64_t file_bytes;
    std::string path;
};

}  // namespace

int cmd_index(int argc, char** argv) {
    std::string graph_dir = "graph";
    std::string endings_dir = "endings";
    std::string out_path = "index/endings.tsv";
    for (int i = 1; i < argc; ++i) {
        std::string a = argv[i];
        if (a == "--graph" && i + 1 < argc) graph_dir = argv[++i];
        else if (a == "--endings" && i + 1 < argc) endings_dir = argv[++i];
        else if (a == "--out" && i + 1 < argc) out_path = argv[++i];
        else die("unknown index option: " + a);
    }

    Titles titles;
    titles.open(graph_dir + "/titles.bin");
    PageIds pageids;
    pageids.open(graph_dir + "/pageids.bin");
    check(titles.n == pageids.n, "graph titles/pageids size mismatch");

    std::vector<Row> rows;
    for (int sh = 0; sh < 256; ++sh) {
        char shard[8];
        std::snprintf(shard, sizeof(shard), "%02x", sh);
        std::string dirpath = endings_dir + "/" + shard;
        DIR* d = opendir(dirpath.c_str());
        if (!d) continue;
        struct dirent* ent;
        while ((ent = readdir(d)) != nullptr) {
            std::string name = ent->d_name;
            if (name.size() < 4 || name.substr(name.size() - 4) != ".wtd") continue;
            std::string path = dirpath + "/" + name;
            WtdHeader h;
            if (!read_wtd_header(path, h)) continue;
            if (h.article_count != titles.n || h.target_idx >= titles.n) continue;
            if (pageids.ids[h.target_idx] != h.target_page_id) continue;
            struct stat st;
            if (stat(path.c_str(), &st) != 0) continue;
            rows.push_back({h.target_idx, h, (uint64_t)st.st_size, path});
        }
        closedir(d);
    }
    std::sort(rows.begin(), rows.end(), [](const Row& a, const Row& b) { return a.idx < b.idx; });

    std::FILE* f = stdout;
    if (out_path != "-") {
        std::filesystem::path parent = std::filesystem::path(out_path).parent_path();
        if (!parent.empty()) std::filesystem::create_directories(parent);
        f = std::fopen(out_path.c_str(), "wb");
        if (!f) die("cannot create " + out_path);
    }
    std::fprintf(f,
                 "target_idx\tpage_id\ttitle\tmax_distance\treachable\tunreachable\t"
                 "compressed_bytes\n");
    uint64_t total_bytes = 0;
    uint64_t dist_hist[256] = {0};
    for (const Row& r : rows) {
        std::string title(titles.get(r.idx));
        for (char& c : title)
            if (c == '\t' || c == '\n' || c == '\r') c = ' ';
        std::fprintf(f, "%u\t%u\t%s\t%u\t%u\t%u\t%llu\n", r.idx, r.h.target_page_id,
                     title.c_str(), (unsigned)r.h.max_distance,
                     r.h.article_count - r.h.counts[UNREACHABLE], r.h.counts[UNREACHABLE],
                     (unsigned long long)r.file_bytes);
        total_bytes += r.file_bytes;
        ++dist_hist[r.h.max_distance];
    }
    if (f != stdout) {
        bool ok = !std::ferror(f);
        if (std::fclose(f) != 0) ok = false;
        if (!ok) die("write failed: " + out_path);
    } else if (std::fflush(f) != 0) {
        die("write failed: stdout");
    }

    // Aggregated per-ending metadata used by make_site_data.py.  It is
    // regenerated from the .wtd headers so a fresh build needs no extra step.
    if (out_path != "-") {
        std::filesystem::path meta_path =
            std::filesystem::path(out_path).parent_path() / "metadata.jsonl";
        std::string meta_tmp = meta_path.string() + ".tmp";
        std::FILE* mf = std::fopen(meta_tmp.c_str(), "wb");
        if (!mf) die("cannot create " + meta_path.string());
        for (const Row& r : rows) {
            std::string title(titles.get(r.idx));
            for (char& c : title)
                if (c == '\t' || c == '\n' || c == '\r') c = ' ';
            std::fprintf(mf,
                         "{\"target_idx\":%u,\"page_id\":%u,\"title\":\"%s\","
                         "\"max_distance\":%u,\"reachable\":%u,\"unreachable\":%u,"
                         "\"counts\":[",
                         r.idx, r.h.target_page_id, json_escape(title).c_str(),
                         (unsigned)r.h.max_distance,
                         (unsigned)(r.h.article_count - r.h.counts[UNREACHABLE]),
                         (unsigned)r.h.counts[UNREACHABLE]);
            for (unsigned d = 0; d <= r.h.max_distance; ++d)
                std::fprintf(mf, "%s%u", d ? "," : "", (unsigned)r.h.counts[d]);
            std::fprintf(mf,
                         "],\"dump_date\":%llu,\"bfs_ms\":%llu,\"file_bytes\":%llu}\n",
                         (unsigned long long)r.h.dump_date,
                         (unsigned long long)r.h.build_time_ms,
                         (unsigned long long)r.file_bytes);
        }
        bool mok = !std::ferror(mf);
        if (std::fclose(mf) != 0) mok = false;
        if (!mok || std::rename(meta_tmp.c_str(), meta_path.string().c_str()) != 0) {
            std::remove(meta_tmp.c_str());
            die("write failed: " + meta_path.string() + ": " + std::strerror(errno));
        }
    }

    if (out_path != "-") {
        std::string sum_path = out_path;
        size_t slash = sum_path.find_last_of('/');
        if (slash != std::string::npos) sum_path.resize(slash + 1);
        else sum_path.clear();
        sum_path += "summary.json";
        std::string sum_tmp = sum_path + ".tmp";
        std::FILE* sf = std::fopen(sum_tmp.c_str(), "wb");
        if (!sf) die("cannot create " + sum_path + ": " + std::strerror(errno));
        std::fprintf(sf, "{\"endings\":%zu,\"bytes\":%llu,\"max_distance_histogram\":{",
                     rows.size(), (unsigned long long)total_bytes);
        bool first = true;
        for (int d = 0; d < 256; ++d) {
            if (!dist_hist[d]) continue;
            std::fprintf(sf, "%s\"%d\":%llu", first ? "" : ",", d,
                         (unsigned long long)dist_hist[d]);
            first = false;
        }
        std::fprintf(sf, "}}\n");
        bool sok = !std::ferror(sf);
        if (std::fclose(sf) != 0) sok = false;
        if (!sok || std::rename(sum_tmp.c_str(), sum_path.c_str()) != 0) {
            std::remove(sum_tmp.c_str());
            die("write failed: " + sum_path + ": " + std::strerror(errno));
        }
    }
    std::fprintf(stderr, "indexed %zu endings, %.2f GB total\n", rows.size(), total_bytes / 1e9);
    return 0;
}

}  // namespace wtb
