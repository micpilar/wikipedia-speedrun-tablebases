// probe.cpp -- query a generated ending tablebase.

#include "common.hpp"
#include "commands.hpp"

#include <chrono>
#include <random>
#include <sys/stat.h>

namespace wtb {
namespace {

struct Probe {
    Graph g;
    Titles titles;
    AllTitles all;
    PageIds pageids;
    WtdHeader h;
    std::vector<uint8_t> dist;

    void open_graph(const std::string& graph_dir) {
        g.open(graph_dir);
        titles.open(graph_dir + "/titles.bin");
        all.open(graph_dir + "/all_titles.bin");
        pageids.open(graph_dir + "/pageids.bin");
        check(titles.n == g.n && pageids.n == g.n, "graph/titles/pageids size mismatch");
    }

    void load_target(const std::string& endings_dir, uint32_t target) {
        std::string path = ending_path(endings_dir, target);
        if (!load_wtd(path, g.n, target, h, dist)) {
            die("no tablebase for target " + std::string(titles.get(target)) + " at " + path +
                " (run wtb gen)");
        }
    }

    uint32_t resolve(std::string_view name) const {
        std::string s = trim(name);
        auto valid = [&](uint32_t idx) { return idx != NONE && idx < titles.n; };
        uint32_t idx = all.find(s);
        if (valid(idx)) return idx;
        std::string n = s;
        normalize_title(n);
        idx = all.find(n);
        if (valid(idx)) return idx;
        idx = titles.find(s);
        if (valid(idx)) return idx;
        idx = titles.find(n);
        return valid(idx) ? idx : NONE;
    }

    void print_info() const {
        std::printf("target: %.*s\n", (int)titles.get(h.target_idx).size(),
                    titles.get(h.target_idx).data());
        std::printf("target_idx: %u\n", h.target_idx);
        std::printf("page_id: %u\n", h.target_page_id);
        std::printf("articles: %u\n", h.article_count);
        std::printf("max_distance: %u\n", (unsigned)h.max_distance);
        std::printf("reachable: %u\n", h.article_count - h.counts[UNREACHABLE]);
        std::printf("unreachable: %u\n", h.counts[UNREACHABLE]);
        std::printf("compressed: %llu bytes\n", (unsigned long long)h.compressed_size);
    }

    void print_counts() const {
        for (unsigned d = 0; d <= h.max_distance; ++d)
            std::printf("%3u %10u\n", d, h.counts[d]);
        std::printf("%3s %10u\n", "inf", h.counts[UNREACHABLE]);
    }

    void print_layer(unsigned layer, size_t limit, bool tsv, const std::string& out_path) const {
        std::FILE* f = stdout;
        if (!out_path.empty()) {
            f = std::fopen(out_path.c_str(), "wb");
            if (!f) die("cannot create " + out_path);
        }
        size_t shown = 0, total = 0;
        for (uint32_t u = 0; u < g.n; ++u) {
            if (dist[u] != layer) continue;
            ++total;
            if (limit && shown >= limit) continue;
            if (tsv)
                std::fprintf(f, "%u\t%u\t%.*s\n", u, pageids.ids[u], (int)titles.get(u).size(),
                             titles.get(u).data());
            else
                std::fprintf(f, "%.*s\n", (int)titles.get(u).size(), titles.get(u).data());
            ++shown;
        }
        if (f != stdout) {
            bool ok = !std::ferror(f);
            if (std::fclose(f) != 0) ok = false;
            if (!ok) die("write failed: " + out_path);
        } else if (std::fflush(f) != 0) {
            die("write failed: stdout");
        }
        std::fprintf(stderr, "layer %u: %zu articles%s\n", layer, total,
                     (limit && total > shown) ? " (output truncated)" : "");
    }

    void print_path(uint32_t start) const {
        uint8_t d = dist[start];
        if (d == UNREACHABLE) {
            std::printf("no path from %.*s to %.*s\n", (int)titles.get(start).size(),
                        titles.get(start).data(), (int)titles.get(h.target_idx).size(),
                        titles.get(h.target_idx).data());
            return;
        }
        std::vector<uint32_t> path;
        path.push_back(start);
        uint32_t cur = start;
        while (d > 0) {
            uint32_t best = NONE;
            for (uint32_t i = g.foff[cur]; i < g.foff[cur + 1]; ++i) {
                uint32_t v = g.fedge[i];
                if (dist[v] == (uint8_t)(d - 1) && (best == NONE || v < best)) best = v;
            }
            if (best == NONE) die("inconsistent tablebase: no decreasing edge");
            path.push_back(best);
            cur = best;
            --d;
        }
        if (cur != h.target_idx) die("inconsistent tablebase: path does not reach target");
        std::printf("path from %.*s to %.*s: %zu clicks\n", (int)titles.get(start).size(),
                    titles.get(start).data(), (int)titles.get(h.target_idx).size(),
                    titles.get(h.target_idx).data(), path.size() - 1);
        for (size_t i = 0; i < path.size(); ++i)
            std::printf("%3zu  %.*s\n", i, (int)titles.get(path[i]).size(),
                        titles.get(path[i]).data());
    }

    void print_random_start(uint64_t min_dist) const {
        std::random_device rd;
        std::mt19937_64 rng(((uint64_t)rd() << 32) ^ rd() ^
                            (uint64_t)std::chrono::steady_clock::now().time_since_epoch().count() ^
                            h.target_idx);
        uint64_t seen = 0;
        uint32_t chosen = NONE;
        for (uint32_t u = 0; u < g.n; ++u) {
            if (u == h.target_idx) continue;
            if (dist[u] == UNREACHABLE || (uint64_t)dist[u] < min_dist) continue;
            ++seen;
            if (rng() % seen == 0) chosen = u;
        }
        if (chosen == NONE) {
            std::printf("no article with distance >= %llu\n", (unsigned long long)min_dist);
            return;
        }
        std::printf("%.*s\tdistance=%u\n", (int)titles.get(chosen).size(),
                    titles.get(chosen).data(), (unsigned)dist[chosen]);
    }

    bool verify() const {
        bool ok = true;
        if (dist[h.target_idx] != 0) {
            std::printf("FAIL: target distance is %u, expected 0\n", dist[h.target_idx]);
            ok = false;
        }
        uint32_t counts[256] = {0};
        for (uint32_t u = 0; u < g.n; ++u) ++counts[dist[u]];
        for (unsigned d = 0; d < 256; ++d) {
            if (counts[d] != h.counts[d]) {
                std::printf("FAIL: count[%u] file=%u actual=%u\n", d, h.counts[d], counts[d]);
                ok = false;
            }
        }
        uint64_t bad = 0;
        for (uint32_t u = 0; u < g.n && bad < 10; ++u) {
            uint8_t du = dist[u];
            if (du == UNREACHABLE) {
                for (uint32_t i = g.foff[u]; i < g.foff[u + 1]; ++i) {
                    if (dist[g.fedge[i]] != UNREACHABLE) {
                        std::printf("FAIL: unreachable node %u links to reachable %u\n", u,
                                    g.fedge[i]);
                        ++bad;
                        break;
                    }
                }
                continue;
            }
            if (du == 0) {
                if (u != h.target_idx) {
                    std::printf("FAIL: non-target node %u has distance 0\n", u);
                    ++bad;
                }
                continue;
            }
            // A node at distance du must have an edge to distance du - 1 and
            // must not link to any reachable node closer than that.
            bool found = false;
            bool closer = false;
            for (uint32_t i = g.foff[u]; i < g.foff[u + 1]; ++i) {
                uint32_t v = g.fedge[i];
                uint8_t dv = dist[v];
                if (dv == UNREACHABLE) continue;
                if (dv < (uint8_t)(du - 1)) {
                    std::printf("FAIL: node %u dist %u links to closer node %u dist %u\n", u,
                                du, v, dv);
                    ++bad;
                    closer = true;
                    break;
                }
                if (dv == (uint8_t)(du - 1)) found = true;
            }
            if (!found && !closer && bad < 10) {
                std::printf("FAIL: node %u dist %u has no decreasing edge\n", u, du);
                ++bad;
            }
        }
        if (bad) ok = false;
        std::printf("%s\n", ok ? "OK" : "FAILED");
        return ok;
    }
};

}  // namespace

int cmd_links(int argc, char** argv) {
    std::string graph_dir = "graph";
    std::string endings_dir = "endings";
    std::string title_name, end_name;
    size_t limit = 0;
    bool tsv = false;
    for (int i = 1; i < argc; ++i) {
        std::string a = argv[i];
        if (a == "--graph" && i + 1 < argc) graph_dir = argv[++i];
        else if (a == "--endings" && i + 1 < argc) endings_dir = argv[++i];
        else if (a == "--title" && i + 1 < argc) title_name = argv[++i];
        else if (a == "--end" && i + 1 < argc) end_name = argv[++i];
        else if (a == "--limit" && i + 1 < argc) limit = parse_size_arg("--limit", argv[++i]);
        else if (a == "--tsv") tsv = true;
        else die("unknown links option: " + a);
    }
    if (title_name.empty()) die("links requires --title TITLE");

    Probe p;
    p.open_graph(graph_dir);
    uint32_t u = p.resolve(title_name);
    if (u == NONE) die("cannot resolve title: " + title_name);
    if (!end_name.empty()) {
        uint32_t e = p.resolve(end_name);
        if (e == NONE) die("cannot resolve ending title: " + end_name);
        p.load_target(endings_dir, e);
    }
    uint32_t deg = p.g.out_degree(u);
    std::fprintf(stderr, "out-degree of %.*s: %u\n", (int)p.titles.get(u).size(),
                 p.titles.get(u).data(), deg);
    size_t shown = 0;
    for (uint32_t i = p.g.foff[u]; i < p.g.foff[u + 1]; ++i) {
        if (limit && shown >= limit) break;
        uint32_t v = p.g.fedge[i];
        if (tsv) {
            if (!end_name.empty())
                std::printf("%u\t%u\t%.*s\t%u\n", v, p.pageids.ids[v],
                            (int)p.titles.get(v).size(), p.titles.get(v).data(),
                            (unsigned)p.dist[v]);
            else
                std::printf("%u\t%u\t%.*s\n", v, p.pageids.ids[v], (int)p.titles.get(v).size(),
                            p.titles.get(v).data());
        } else {
            if (!end_name.empty())
                std::printf("%.*s\tdistance=%u\n", (int)p.titles.get(v).size(),
                            p.titles.get(v).data(), (unsigned)p.dist[v]);
            else
                std::printf("%.*s\n", (int)p.titles.get(v).size(), p.titles.get(v).data());
        }
        ++shown;
    }
    return 0;
}

int cmd_probe(int argc, char** argv) {
    std::string graph_dir = "graph";
    std::string endings_dir = "endings";
    std::string end_name, start_name, out_path;
    int layer = -1;
    size_t limit = 100;
    uint64_t min_dist = 2;
    bool counts = false, info = false, random_start = false, do_check = false, tsv = false;
    bool have_limit = false;

    for (int i = 1; i < argc; ++i) {
        std::string a = argv[i];
        if (a == "--graph" && i + 1 < argc) graph_dir = argv[++i];
        else if (a == "--endings" && i + 1 < argc) endings_dir = argv[++i];
        else if (a == "--end" && i + 1 < argc) end_name = argv[++i];
        else if (a == "--start" && i + 1 < argc) start_name = argv[++i];
        else if (a == "--out" && i + 1 < argc) out_path = argv[++i];
        else if (a == "--layer" && i + 1 < argc) {
            layer = parse_int_arg("--layer", argv[++i]);
            if (layer < 0) die("--layer must be non-negative");
        } else if (a == "--limit" && i + 1 < argc) {
            limit = parse_size_arg("--limit", argv[++i]);
            have_limit = true;
        } else if (a == "--min-dist" && i + 1 < argc) {
            min_dist = parse_u64_arg("--min-dist", argv[++i]);
        } else if (a == "--counts") counts = true;
        else if (a == "--info") info = true;
        else if (a == "--random-start") random_start = true;
        else if (a == "--check") do_check = true;
        else if (a == "--tsv") tsv = true;
        else die("unknown probe option: " + a);
    }
    (void)have_limit;
    if (end_name.empty()) die("probe requires --end TITLE");

    Probe p;
    p.open_graph(graph_dir);
    uint32_t target = p.resolve(end_name);
    if (target == NONE) die("cannot resolve ending title: " + end_name);
    p.load_target(endings_dir, target);

    if (!info && !counts && layer < 0 && start_name.empty() && !random_start && !do_check)
        info = true;
    if (info) p.print_info();
    if (counts) p.print_counts();
    if (layer >= 0) p.print_layer((unsigned)layer, limit, tsv, out_path);
    if (!start_name.empty()) {
        uint32_t start = p.resolve(start_name);
        if (start == NONE) die("cannot resolve start title: " + start_name);
        p.print_path(start);
    }
    if (random_start) p.print_random_start(min_dist);
    if (do_check) return p.verify() ? 0 : 1;
    return 0;
}

}  // namespace wtb
